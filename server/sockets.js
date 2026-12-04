'use strict';

// Socket.IO 배선. 게임 규칙은 game.js에 있고, 여기서는 인증·소켓과 참가자 연결·이벤트 전달만 한다.

function originFromHandshake(handshake) {
  const headers = handshake.headers || {};
  const host = String(headers.host || '');
  if (!/^[A-Za-z0-9.\-:[\]]+$/.test(host)) return null;
  const forwarded = String(headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const proto = forwarded === 'https' || forwarded === 'http' ? forwarded : (handshake.secure ? 'https' : 'http');
  return `${proto}://${host}`;
}

function attachSockets(io, { game, auth, store, publicOrigin }) {
  const socketByPlayer = new Map(); // playerId -> socket (참가자당 소켓 1개)

  const viewOf = (socket) => (socket.data.role === 'host'
    ? { role: 'host', origin: socket.data.origin }
    : { role: 'player', playerId: socket.data.playerId || null });

  const sendState = (socket) => socket.emit('state', game.stateFor(viewOf(socket)));
  const sendPlayers = (target) => target.emit('players', { players: game.playerList() });

  function release(socket) {
    const playerId = socket.data.playerId;
    if (!playerId) return;
    socket.data.playerId = null;
    if (socketByPlayer.get(playerId) === socket) {
      socketByPlayer.delete(playerId);
      game.setConnected(playerId, false);
    }
  }

  io.use((socket, next) => {
    const role = socket.handshake.auth && socket.handshake.auth.role;
    if (role === 'host') {
      if (!auth.verifyCookieHeader(socket.handshake.headers.cookie)) return next(new Error('UNAUTHORIZED'));
      socket.data.role = 'host';
      socket.data.origin = publicOrigin || originFromHandshake(socket.handshake);
      return next();
    }
    if (role === 'player') {
      socket.data.role = 'player';
      socket.data.playerId = null;
      return next();
    }
    return next(new Error('BAD_ROLE'));
  });

  game.on('broadcast', () => {
    // 소켓 하나에서 실패해도 나머지(특히 진행자 화면)에는 state가 가야 한다.
    for (const socket of io.of('/').sockets.values()) {
      try {
        sendState(socket);
      } catch (err) {
        console.error(`[socket] state 전송 실패 (역할: ${socket.data.role}, 단계: ${game.phase}):`, err);
      }
    }
  });
  game.on('players', () => sendPlayers(io.to('hosts')));
  game.on('progress', (progress) => io.to('hosts').emit('progress', progress));
  game.on('kicked', (playerId) => {
    const socket = socketByPlayer.get(playerId);
    if (!socket) return;
    socketByPlayer.delete(playerId);
    socket.data.playerId = null;
    socket.emit('kicked', {});
    sendState(socket);
  });
  game.on('reset', () => {
    for (const socket of socketByPlayer.values()) socket.data.playerId = null;
    socketByPlayer.clear();
  });

  io.on('connection', (socket) => {
    // 모든 요청은 ack로 응답한다. 페이로드가 객체가 아니면 빈 객체로 본다.
    const handle = (event, fn) => {
      socket.on(event, async (payload, ack) => {
        if (typeof payload === 'function') { ack = payload; payload = null; }
        let result;
        try {
          result = await fn(payload && typeof payload === 'object' ? payload : {});
        } catch (err) {
          console.error(`[socket] ${event} 처리 오류:`, err);
          result = { ok: false, error: 'INTERNAL' };
        }
        if (typeof ack === 'function') ack(result);
      });
    };

    if (socket.data.role === 'host') {
      socket.join('hosts');
      handle('host:create', async () => game.create(await store.loadQuiz()));
      // 진행자가 보고 누른 단계·문항(선택). 형식이 맞는 값만 넘기고 나머지 필드는 버린다.
      handle('host:next', (p) => {
        const expected = {};
        if (typeof p.from === 'string') expected.from = p.from;
        if (Number.isInteger(p.questionIndex)) expected.questionIndex = p.questionIndex;
        return game.next(expected);
      });
      handle('host:kick', (p) => game.kick(String(p.playerId)));
      handle('host:end', () => game.end());
      sendState(socket);
      sendPlayers(socket);
      if (game.phase === 'open') socket.emit('progress', game.progress());
      return;
    }

    handle('player:join', (p) => {
      const result = game.join({ code: p.code, nickname: p.nickname, playerToken: p.playerToken });
      if (!result.ok) return result;
      // 이 소켓이 다른 참가자로 붙어 있었다면 먼저 뗀다.
      if (socket.data.playerId && socket.data.playerId !== result.playerId) release(socket);
      // 같은 토큰의 이전 소켓은 끊는다.
      const previous = socketByPlayer.get(result.playerId);
      if (previous && previous !== socket) {
        previous.data.playerId = null;
        previous.disconnect(true);
      }
      socketByPlayer.set(result.playerId, socket);
      socket.data.playerId = result.playerId;
      sendState(socket);
      return {
        ok: true,
        playerId: result.playerId,
        playerToken: result.playerToken,
        nickname: result.nickname,
      };
    });

    handle('player:answer', (p) => {
      if (!socket.data.playerId) return { ok: false, error: 'NOT_JOINED' };
      return game.answer(socket.data.playerId, { questionIndex: p.questionIndex, choiceId: p.choiceId });
    });

    // 미니게임. 판돈·점수·서버 손은 서버가 정하므로 아래에 적은 필드만 넘긴다.
    handle('player:stop', (p) => {
      if (!socket.data.playerId) return { ok: false, error: 'NOT_JOINED' };
      return game.submitStop(socket.data.playerId, { questionIndex: p.questionIndex, elapsedMs: p.elapsedMs });
    });

    handle('player:rps', (p) => {
      if (!socket.data.playerId) return { ok: false, error: 'NOT_JOINED' };
      return game.submitRps(socket.data.playerId, { questionIndex: p.questionIndex, hand: p.hand, betPct: p.betPct });
    });

    socket.on('disconnect', () => release(socket));
    sendState(socket);
  });
}

module.exports = { attachSockets, originFromHandshake };
