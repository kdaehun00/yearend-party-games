'use strict';

// 실제 Socket.IO 연결로 이벤트 계약을 확인한다(서버는 메모리 Store, intro 30ms).

const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connect } = require('socket.io-client');
const { startServer, sampleQuiz, stopItem, rpsItem, findKey } = require('./helpers');
const { STOP_MAX_SCORE, STOP_MIN_SCORE, RPS_MIN_STAKE, rpsStake } = require('../../server/scoring');

const SECRET_KEYS = ['correctChoiceId', 'counts', 'answerChoiceId', 'answerIndex', 'correct', 'gained'];

function client(t, server, { role = 'player', cookie } = {}) {
  const socket = connect(server.base, {
    auth: { role },
    transports: ['websocket'],
    reconnection: false,
    extraHeaders: cookie ? { Cookie: cookie } : undefined,
  });
  t.after(() => socket.close());
  const log = []; // 받은 모든 이벤트
  socket.onAny((event, payload) => log.push({ event, payload }));
  const states = [];
  const waiters = [];
  socket.on('state', (s) => {
    states.push(s);
    for (const w of [...waiters]) {
      if (w.test(s)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(s); }
    }
  });
  return {
    socket,
    log,
    states,
    last: () => states[states.length - 1],
    emit: (event, payload) => socket.timeout(2000).emitWithAck(event, payload),
    connected: () => new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    }),
    /** 조건에 맞는 state가 이미 왔거나 올 때까지 기다린다. */
    waitState: (testFn, ms = 2000) => {
      const found = states.find(testFn);
      if (found && testFn(states[states.length - 1])) return Promise.resolve(states[states.length - 1]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`state 대기 시간 초과 (마지막: ${JSON.stringify(states[states.length - 1])})`)), ms);
        waiters.push({ test: testFn, resolve: (s) => { clearTimeout(timer); resolve(s); } });
      });
    },
    waitEvent: (event, ms = 2000) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${event} 대기 시간 초과`)), ms);
      socket.once(event, (payload) => { clearTimeout(timer); resolve(payload); });
    }),
  };
}

const phase = (name, index) => (s) => s.phase === name && (index === undefined || s.questionIndex === index);

async function setup(t, { questions = 2 } = {}) {
  const server = await startServer(t, {});
  await server.store.saveQuiz(sampleQuiz(questions, 5));
  const { cookie } = await server.login();
  const host = client(t, server, { role: 'host', cookie });
  await host.connected();
  return { server, cookie, host };
}

test('host 소켓: 쿠키가 없거나 위조면 연결 거부, 모르는 역할도 거부', async (t) => {
  const server = await startServer(t, {});
  for (const cookie of [undefined, 'admin_session=1.2.3']) {
    const c = client(t, server, { role: 'host', cookie });
    await assert.rejects(c.connected(), /UNAUTHORIZED/);
  }
  const odd = client(t, server, { role: 'admin' });
  await assert.rejects(odd.connected(), /BAD_ROLE/);

  // 참가자 소켓으로는 진행자 명령을 보낼 수 없다(핸들러가 없어 ack가 오지 않는다).
  const player = client(t, server);
  await player.connected();
  await assert.rejects(player.socket.timeout(200).emitWithAck('host:create', {}));
  assert.equal(server.game.phase, 'idle');
});

test('전 단계 완주: 로비부터 최종 순위까지, reveal 전에는 정답이 내려가지 않는다', async (t) => {
  const { server, host } = await setup(t, { questions: 2 });
  assert.equal((await host.waitState(phase('idle'))).code, null);

  const p1 = client(t, server);
  const p2 = client(t, server);
  await Promise.all([p1.connected(), p2.connected()]);
  assert.deepEqual(await p1.emit('player:join', { code: '0000', nickname: 'a' }), { ok: false, error: 'NO_GAME' });

  const created = await host.emit('host:create', {});
  assert.equal(created.ok, true);
  const lobby = await host.waitState(phase('lobby'));
  assert.equal(lobby.code, created.code);
  assert.equal(lobby.joinUrl, `${server.base}/?code=${created.code}`);

  const j1 = await p1.emit('player:join', { code: created.code, nickname: '철수' });
  const j2 = await p2.emit('player:join', { code: created.code, nickname: '영희' });
  assert.deepEqual(Object.keys(j1).sort(), ['nickname', 'ok', 'playerId', 'playerToken']);
  assert.match(j1.playerToken, /^[A-Za-z0-9_-]{22}$/);
  assert.equal((await p2.emit('player:join', { code: created.code, nickname: ' 철수 ' })).error, 'NAME_TAKEN');
  assert.equal(server.game.players.size, 2);
  await host.waitState((s) => s.phase === 'lobby' && s.playerCount >= 2);
  await p1.waitState((s) => s.phase === 'lobby' && s.me && s.me.nickname === '철수');

  for (let qi = 0; qi < 2; qi++) {
    assert.equal((await host.emit('host:next', {})).phase, 'intro');
    const open = await p1.waitState(phase('open', qi));
    assert.equal(open.question.choices.length, 3);
    assert.equal(open.durationMs, 5000);
    assert.ok(open.remainingMs > 4000 && open.remainingMs <= 5000);
    await host.waitState(phase('open', qi));
    await p2.waitState(phase('open', qi));

    assert.deepEqual(await p1.emit('player:answer', { questionIndex: qi, choiceId: `q${qi}a` }), { ok: true });
    assert.deepEqual(await p1.emit('player:answer', { questionIndex: qi, choiceId: `q${qi}b` }), { ok: false, error: 'ALREADY_ANSWERED' });
    assert.deepEqual(await p2.emit('player:answer', { questionIndex: qi, choiceId: 'zzz' }), { ok: false, error: 'BAD_CHOICE' });
    assert.deepEqual(await p2.emit('player:answer', { questionIndex: qi + 5, choiceId: `q${qi}b` }), { ok: false, error: 'NOT_OPEN' });

    // 아직 reveal 전: 지금까지 어느 소켓이 받은 어떤 이벤트에도 이번 문제의 정답 정보가 없어야 한다.
    for (const c of [host, p1, p2]) {
      const sinceIntro = c.log.slice(c.log.findLastIndex((e) => e.event === 'state' && e.payload.phase === 'intro'));
      assert.equal(findKey(sinceIntro, SECRET_KEYS), null);
    }

    assert.deepEqual(await p2.emit('player:answer', { questionIndex: qi, choiceId: `q${qi}b` }), { ok: true });
    // 전원 답변 -> 즉시 reveal
    const reveal = await host.waitState(phase('reveal', qi));
    assert.equal(reveal.correctChoiceId, `q${qi}a`);
    assert.deepEqual(reveal.counts, { [`q${qi}a`]: 1, [`q${qi}b`]: 1, [`q${qi}c`]: 0 });
    const mine = (await p1.waitState(phase('reveal', qi))).me;
    assert.equal(mine.correct, true);
    assert.ok(mine.gained >= 500 && mine.gained <= 1000);
    assert.equal(mine.rank, 1);
    assert.deepEqual(await p1.emit('player:answer', { questionIndex: qi, choiceId: `q${qi}c` }), { ok: false, error: 'NOT_OPEN' });

    assert.equal((await host.emit('host:next', {})).phase, 'leaderboard');
    const board = await p2.waitState(phase('leaderboard', qi));
    assert.deepEqual(board.ranking.map((r) => [r.rank, r.nickname]), [[1, '철수'], [2, '영희']]);
    assert.equal(board.me.rank, 2);
  }

  assert.ok(host.log.some((e) => e.event === 'progress' && e.payload.answered === 1 && e.payload.total === 2));

  assert.equal((await host.emit('host:next', {})).phase, 'podium');
  for (const step of [1, 2, 3]) {
    await host.emit('host:next', {});
    const s = await p1.waitState((x) => x.phase === 'podium' && x.step === step);
    assert.ok(s.revealed.every((r) => r.rank >= 4 - step));
  }
  assert.deepEqual((await p1.waitState((x) => x.phase === 'podium' && x.step === 3)).revealed.map((r) => r.nickname), ['철수', '영희']);
  assert.equal((await host.emit('host:next', {})).phase, 'final');
  const final = await p1.waitState(phase('final'));
  assert.deepEqual(final.ranking.map((r) => [r.rank, r.nickname, r.correctCount]), [[1, '철수', 2], [2, '영희', 0]]);
  assert.ok(final.ranking[0].score >= 1000 && final.ranking[0].score <= 2000);

  assert.deepEqual(await host.emit('host:end', {}), { ok: true });
  await p1.waitState(phase('idle'));
  assert.equal((await p1.emit('player:answer', { questionIndex: 0, choiceId: 'q0a' })).error, 'NOT_JOINED');
});

test('재접속: 소켓을 끊고 토큰으로 다시 들어오면 점수·답변 상태가 복구되고 이전 소켓은 끊긴다', async (t) => {
  const { server, host } = await setup(t, { questions: 2 });
  const { code } = await host.emit('host:create', {});
  const p1 = client(t, server);
  const p2 = client(t, server);
  await Promise.all([p1.connected(), p2.connected()]);
  const j1 = await p1.emit('player:join', { code, nickname: '철수' });
  await p2.emit('player:join', { code, nickname: '영희' });
  await host.emit('host:next', {});
  await p1.waitState(phase('open', 0));
  await p1.emit('player:answer', { questionIndex: 0, choiceId: 'q0a' });

  // 문제 도중 끊김 -> host에 connected:false
  const dropped = host.waitEvent('players');
  p1.socket.close();
  assert.equal((await dropped).players.find((p) => p.playerId === j1.playerId).connected, false);

  const again = client(t, server);
  await again.connected();
  const back = await again.emit('player:join', { code, nickname: '아무이름', playerToken: j1.playerToken });
  assert.equal(back.ok, true);
  assert.equal(back.playerId, j1.playerId);
  assert.equal(back.nickname, '철수');
  const open = await again.waitState(phase('open', 0));
  assert.equal(open.me.answeredChoiceId, 'q0a');
  assert.equal((await again.emit('player:answer', { questionIndex: 0, choiceId: 'q0b' })).error, 'ALREADY_ANSWERED');

  // 같은 토큰으로 또 다른 소켓이 들어오면 이전 소켓은 서버가 끊는다.
  const third = client(t, server);
  await third.connected();
  const kickedOff = new Promise((resolve) => again.socket.once('disconnect', resolve));
  await third.emit('player:join', { code, nickname: '', playerToken: j1.playerToken });
  assert.equal(await kickedOff, 'io server disconnect');
  // 이전 소켓이 끊겨도 참가자는 접속 중으로 남는다.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(server.game.playerList().find((p) => p.playerId === j1.playerId).connected, true);

  await p2.emit('player:answer', { questionIndex: 0, choiceId: 'q0c' });
  const reveal = await third.waitState(phase('reveal', 0));
  assert.equal(reveal.me.correct, true);
  assert.equal(reveal.me.score, reveal.me.gained);
  assert.equal(server.game.players.size, 2);
});

test('강퇴: 해당 참가자에게 kicked가 가고 같은 토큰으로 다시 못 들어온다', async (t) => {
  const { server, host } = await setup(t, { questions: 1 });
  const { code } = await host.emit('host:create', {});
  const p1 = client(t, server);
  await p1.connected();
  const j1 = await p1.emit('player:join', { code, nickname: '<script>alert(1)</script>'.slice(0, 12) });
  assert.equal(j1.nickname, '<script>aler'); // 서버는 문자열로만 다룬다
  const kicked = p1.waitEvent('kicked');
  assert.deepEqual(await host.emit('host:kick', { playerId: j1.playerId }), { ok: true });
  assert.deepEqual(await kicked, {});
  assert.equal((await p1.emit('player:join', { code, nickname: 'x', playerToken: j1.playerToken })).error, 'KICKED');
  assert.equal((await host.waitState((s) => s.phase === 'lobby' && s.playerCount === 0)).playerCount, 0);
  assert.deepEqual(await host.emit('host:create', {}).then((r) => r.ok), true);
});

test('host:create: 문제가 없으면 EMPTY_QUIZ', async (t) => {
  const server = await startServer(t, {});
  const { cookie } = await server.login();
  const host = client(t, server, { role: 'host', cookie });
  await host.connected();
  assert.deepEqual(await host.emit('host:create', {}), { ok: false, error: 'EMPTY_QUIZ' });
  assert.deepEqual(await host.emit('host:next', {}), { ok: false, error: 'NO_GAME' });
});

test('재시작 복구: 같은 저장소로 서버를 다시 띄우면 게임과 참가자가 돌아온다', async (t) => {
  const { server, host } = await setup(t, { questions: 2 });
  const { code } = await host.emit('host:create', {});
  const p1 = client(t, server);
  await p1.connected();
  const j1 = await p1.emit('player:join', { code, nickname: '철수' });
  await host.emit('host:next', {});
  await p1.waitState(phase('open', 0));
  await p1.emit('player:answer', { questionIndex: 0, choiceId: 'q0a' });
  await host.waitState(phase('reveal', 0));
  await host.emit('host:next', {});
  await host.emit('host:next', {}); // 둘째 문제 intro/open 중에 죽는다
  await server.game.flush();
  host.socket.close();
  p1.socket.close();
  await server.close();

  const second = await startServer(t, { store: server.store });
  assert.equal(second.game.phase, 'leaderboard');
  assert.equal(second.game.code, code);
  const { cookie } = await second.login();
  const host2 = client(t, second, { role: 'host', cookie });
  await host2.connected();
  const board = await host2.waitState(phase('leaderboard', 0));
  assert.equal(board.ranking[0].nickname, '철수');
  const p1b = client(t, second);
  await p1b.connected();
  const back = await p1b.emit('player:join', { code, nickname: '', playerToken: j1.playerToken });
  assert.equal(back.playerId, j1.playerId);
  assert.ok((await p1b.waitState(phase('leaderboard', 0))).me.score >= 500);
});

test('강퇴 우회 방지: 강퇴된 닉네임은 토큰 없이 새 소켓으로도 못 들어온다(다른 닉네임은 가능)', async (t) => {
  const { server, host } = await setup(t, { questions: 1 });
  const { code } = await host.emit('host:create', {});
  const p1 = client(t, server);
  await p1.connected();
  const j1 = await p1.emit('player:join', { code, nickname: 'Troll' });
  assert.deepEqual(await host.emit('host:kick', { playerId: j1.playerId }), { ok: true });

  const fresh = client(t, server);
  await fresh.connected();
  for (const nickname of ['Troll', 'troll', ' TROLL ']) {
    assert.deepEqual(await fresh.emit('player:join', { code, nickname }), { ok: false, error: 'KICKED' });
    assert.deepEqual(await p1.emit('player:join', { code, nickname }), { ok: false, error: 'KICKED' });
  }
  assert.equal(server.game.players.size, 0);
  assert.equal((await fresh.emit('player:join', { code, nickname: 'Troll2' })).ok, true);
});

test('open 중 입장: 다른 소켓의 playerCount가 갱신되고 남은 시간·답 상태는 유지, 늦은 입장자의 reveal은 canAnswer=false', async (t) => {
  const server = await startServer(t, {});
  await server.store.saveQuiz(sampleQuiz(1, 0.6));
  const { cookie } = await server.login();
  const host = client(t, server, { role: 'host', cookie });
  const p1 = client(t, server);
  const p2 = client(t, server);
  const late = client(t, server);
  await Promise.all([host, p1, p2, late].map((c) => c.connected()));
  const { code } = await host.emit('host:create', {});
  await p1.emit('player:join', { code, nickname: '철수' });
  await p2.emit('player:join', { code, nickname: '영희' });
  await host.emit('host:next', {});
  const firstOpen = await p1.waitState(phase('open', 0));
  await Promise.all([host, p2].map((c) => c.waitState(phase('open', 0))));
  assert.equal(firstOpen.playerCount, 2);
  assert.deepEqual(await p1.emit('player:answer', { questionIndex: 0, choiceId: 'q0b' }), { ok: true });

  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await late.emit('player:join', { code, nickname: '지각생' })).ok, true);
  const again = await p1.waitState((s) => s.phase === 'open' && s.playerCount === 3);
  assert.equal(again.me.answeredChoiceId, 'q0b');
  assert.equal(again.me.canAnswer, true);
  assert.equal(again.durationMs, 600);
  assert.ok(again.remainingMs > 0 && again.remainingMs <= firstOpen.remainingMs - 90, `remainingMs ${again.remainingMs}`);
  const p2Again = await p2.waitState((s) => s.phase === 'open' && s.playerCount === 3);
  assert.equal(p2Again.me.answeredChoiceId, null);
  const hostAgain = await host.waitState((s) => s.phase === 'open' && s.playerCount === 3);
  assert.deepEqual(hostAgain.progress, { answered: 1, total: 2 });
  const lateOpen = await late.waitState((s) => s.phase === 'open' && s.me);
  assert.equal(lateOpen.me.canAnswer, false);
  for (const c of [host, p1, p2, late]) assert.equal(findKey(c.log, SECRET_KEYS), null);

  // 재전송 뒤에도 답할 수 있고, 시간 초과로 reveal이 온다.
  assert.deepEqual(await p1.emit('player:answer', { questionIndex: 0, choiceId: 'q0a' }), { ok: false, error: 'ALREADY_ANSWERED' });
  const reveal = await host.waitState(phase('reveal', 0));
  assert.deepEqual(reveal.counts, { q0a: 0, q0b: 1, q0c: 0 });
  assert.equal(reveal.playerCount, 3);
  assert.deepEqual([(await p1.waitState(phase('reveal', 0))).me.canAnswer, (await p1.waitState(phase('reveal', 0))).me.choiceId], [true, 'q0b']);
  assert.deepEqual([(await p2.waitState(phase('reveal', 0))).me.canAnswer, (await p2.waitState(phase('reveal', 0))).me.choiceId], [true, null]);
  assert.deepEqual([(await late.waitState(phase('reveal', 0))).me.canAnswer, (await late.waitState(phase('reveal', 0))).me.choiceId], [false, null]);

  // 로비 밖 강퇴도 다른 소켓의 playerCount를 갱신한다.
  const lateId = server.game.playerList().find((p) => p.nickname === '지각생').playerId;
  await host.emit('host:kick', { playerId: lateId });
  assert.equal((await p1.waitState((s) => s.phase === 'reveal' && s.playerCount === 2)).me.choiceId, 'q0b');
});

test('시간 초과 반복: 일부 답변·끊김·재접속·늦은 입장 조합에서 매번 진행자와 참가자 전원이 reveal을 받는다', async (t) => {
  const DURATION_MS = 200;
  const ROUNDS = 6;
  const scenarios = ['일부 답변', '답하고 끊김', '끊겼다가 재접속', '같은 토큰 새 소켓', '늦은 입장', '아무도 답하지 않음'];
  const server = await startServer(t, {});
  await server.store.saveQuiz(sampleQuiz(scenarios.length, DURATION_MS / 1000));
  const { cookie } = await server.login();
  const host = client(t, server, { role: 'host', cookie });
  await host.connected();
  let lateSeq = 0;

  for (let round = 0; round < ROUNDS; round++) {
    const { code } = await host.emit('host:create', {});
    const players = [];
    for (const nickname of ['철수', '영희', '민수']) {
      const c = client(t, server);
      await c.connected();
      const joined = await c.emit('player:join', { code, nickname });
      players.push({ c, token: joined.playerToken });
    }
    const rejoin = async (p) => {
      const c = client(t, server);
      await c.connected();
      assert.equal((await c.emit('player:join', { code, nickname: '', playerToken: p.token })).ok, true);
      p.c = c;
    };

    for (const [qi, name] of scenarios.entries()) {
      const label = `${round + 1}회차 문제 ${qi} (${name})`;
      // 직전 문제에서 끊긴 참가자를 다시 붙인다.
      for (const p of players) if (!p.c.socket.connected) await rejoin(p);
      const extras = [];
      assert.equal((await host.emit('host:next', {})).phase, 'intro', label);
      await host.waitState(phase('open', qi));
      const openedAt = Date.now();
      await Promise.all(players.map((p) => p.c.waitState(phase('open', qi))));
      const [a, b, c] = players;

      if (name !== '아무도 답하지 않음') {
        assert.deepEqual(await a.c.emit('player:answer', { questionIndex: qi, choiceId: `q${qi}a` }), { ok: true }, label);
      }
      if (name === '답하고 끊김') {
        a.c.socket.close();
      } else if (name === '끊겼다가 재접속') {
        b.c.socket.close();
        await new Promise((resolve) => setTimeout(resolve, 30));
        await rejoin(b);
      } else if (name === '같은 토큰 새 소켓') {
        await rejoin(c); // 이전 소켓은 서버가 끊는다
        await rejoin(a); // 이미 답한 사람도
      } else if (name === '늦은 입장') {
        const late = client(t, server);
        await late.connected();
        assert.equal((await late.emit('player:join', { code, nickname: `지각${++lateSeq}` })).ok, true, label);
        extras.push(late);
      }
      assert.equal(server.game.phase, 'open', `${label}: 마감 전에 넘어갔다`);

      const reveal = await host.waitState(phase('reveal', qi), 1000).catch((err) => assert.fail(`${label}: 진행자가 reveal을 받지 못했다 - ${err.message}`));
      const elapsed = Date.now() - openedAt;
      // 감시 타이머(마감 1초 뒤)가 아니라 원래 전환 타이머로 넘어갔는지 본다.
      assert.ok(elapsed >= DURATION_MS - 20 && elapsed < DURATION_MS + 500, `${label}: ${elapsed}ms 만에 reveal`);
      assert.equal(reveal.correctChoiceId, `q${qi}a`, label);
      assert.equal(reveal.counts[`q${qi}a`], name === '아무도 답하지 않음' ? 0 : 1, label);
      for (const p of [...players.map((x) => x.c), ...extras]) {
        if (!p.socket.connected) continue;
        const mine = await p.waitState(phase('reveal', qi), 1000).catch((err) => assert.fail(`${label}: 참가자가 reveal을 받지 못했다 - ${err.message}`));
        assert.equal(mine.me.canAnswer, !extras.includes(p), label);
      }
      assert.equal((await host.emit('host:next', {})).phase, 'leaderboard', label);
    }
    assert.deepEqual(await host.emit('host:end', {}), { ok: true });
    for (const p of players) p.c.socket.close();
  }
});

// ------------------------------------------------------------------ 미니게임

test('미니게임 소켓: player:stop·player:rps ack와 state, reveal 전에는 결과·서버 손·타인의 선택이 내려가지 않는다', async (t) => {
  const server = await startServer(t, {});
  // 목표 1초(진행 6초)짜리 멈추기와 가위바위보
  await server.store.saveQuiz({ title: '미니', questions: [stopItem('s', 1000), rpsItem('r', 5)] });
  const { cookie } = await server.login();
  const host = client(t, server, { role: 'host', cookie });
  await host.connected();
  const p1 = client(t, server);
  const p2 = client(t, server);
  const guest = client(t, server); // 입장하지 않은 소켓
  await Promise.all([p1.connected(), p2.connected(), guest.connected()]);

  // 입장 전에는 NOT_JOINED
  assert.deepEqual(await p1.emit('player:stop', { questionIndex: 0, elapsedMs: 1 }), { ok: false, error: 'NOT_JOINED' });
  assert.deepEqual(await p1.emit('player:rps', { questionIndex: 0, hand: 'rock', betPct: 0 }), { ok: false, error: 'NOT_JOINED' });

  const created = await host.emit('host:create', {});
  const j1 = await p1.emit('player:join', { code: created.code, nickname: '철수' });
  const j2 = await p2.emit('player:join', { code: created.code, nickname: '영희' });
  await host.waitState((s) => s.phase === 'lobby' && s.playerCount === 2);

  // ---- 7.77 멈추기
  await host.emit('host:next', {});
  const intro = await p1.waitState(phase('intro', 0));
  assert.equal(intro.kind, 'stop');
  assert.deepEqual(intro.mini, { kind: 'stop', targetMs: 1000 });
  const open = await p1.waitState(phase('open', 0));
  assert.equal(open.kind, 'stop');
  assert.deepEqual(open.mini, { kind: 'stop', targetMs: 1000, hideAfterMs: 2000 });
  assert.equal(open.durationMs, 6000);
  assert.deepEqual([open.me.stopped, open.me.canAnswer], [false, true]);
  assert.equal('question' in open, false);
  await host.waitState(phase('open', 0));

  assert.deepEqual(await p1.emit('player:answer', { questionIndex: 0, choiceId: 'x' }), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(await p1.emit('player:rps', { questionIndex: 0, hand: 'rock', betPct: 0 }), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(await p1.emit('player:stop', { questionIndex: 0, elapsedMs: 'soon' }), { ok: false, error: 'BAD_INPUT' });
  assert.deepEqual(await p1.emit('player:stop', 'not-an-object'), { ok: false, error: 'NOT_OPEN' });

  // 서버가 잰 시간에 가까운 값(허용 오차 안)은 그대로 쓰인다. 조작 필드는 무시된다.
  const elapsed1 = Date.now() - server.game.round.openedAt;
  assert.deepEqual(await p1.emit('player:stop', { questionIndex: 0, elapsedMs: elapsed1, gained: 5000, score: 5000, source: 'client' }), { ok: true });
  assert.deepEqual(await p1.emit('player:stop', { questionIndex: 0, elapsedMs: 1000 }), { ok: false, error: 'ALREADY_ANSWERED' });

  // 공개 전: 지금까지 받은 모든 state·이벤트에 결과가 없다.
  const secret = ['houseHand', 'records', 'movers', 'hands', 'outcomes', 'top', 'recordCount', 'noRecordCount',
    'elapsedMs', 'errorMs', 'stopRank', 'source', 'stake', 'outcome', 'delta', 'gained', 'hand', 'betPct'];
  for (const c of [host, p1, p2, guest]) {
    assert.equal(findKey(c.log, secret), null);
  }

  // 허용 오차 밖(터무니없이 이른 값)은 거절하지 않고 서버 측정으로 바뀐다. 전원 제출 -> 공개.
  await new Promise((resolve) => setTimeout(resolve, 30)); // 두 기록이 같은 ms에 찍혀 동률이 되지 않게
  assert.deepEqual(await p2.emit('player:stop', { questionIndex: 0, elapsedMs: 1000000 }), { ok: true });
  const hostReveal = await host.waitState(phase('reveal', 0));
  assert.equal(hostReveal.kind, 'stop');
  assert.equal(hostReveal.mini.records.length, 2);
  const rec = Object.fromEntries(hostReveal.mini.records.map((r) => [r.nickname, r]));
  assert.deepEqual([rec['철수'].elapsedMs, rec['철수'].source, rec['철수'].playerId], [elapsed1, 'client', j1.playerId]);
  assert.equal(rec['영희'].source, 'server');
  assert.ok(rec['영희'].elapsedMs >= elapsed1 && rec['영희'].elapsedMs <= 6000);
  assert.deepEqual(hostReveal.mini.records.map((r) => r.gained), [STOP_MAX_SCORE, STOP_MIN_SCORE]);
  const r1 = await p1.waitState(phase('reveal', 0));
  assert.deepEqual(Object.keys(r1.mini).sort(), ['kind', 'recordCount', 'targetMs', 'top']);
  assert.equal(r1.me.elapsedMs, elapsed1);
  assert.equal(r1.me.gained, rec['철수'].gained);
  assert.equal(r1.me.score, rec['철수'].gained);
  const guestReveal = await guest.waitState(phase('reveal', 0));
  assert.equal(findKey(guestReveal, ['mini', 'me', 'records']), null); // 입장하지 않은 소켓에는 공통 필드만

  // ---- 베팅 가위바위보
  await host.emit('host:next', {});
  await host.waitState(phase('leaderboard', 0));
  const before = { [j1.playerId]: server.game.players.get(j1.playerId).score, [j2.playerId]: server.game.players.get(j2.playerId).score };
  await host.emit('host:next', {});
  const rpsOpen = await p2.waitState(phase('open', 1));
  assert.equal(rpsOpen.kind, 'rps');
  assert.deepEqual(rpsOpen.mini, { kind: 'rps', betOptions: [0, 25, 50, 100], minStake: RPS_MIN_STAKE });
  assert.deepEqual([rpsOpen.me.hand, rpsOpen.me.betPct, rpsOpen.me.canAnswer], [null, null, true]);
  await p1.waitState(phase('open', 1));

  assert.deepEqual(await p1.emit('player:stop', { questionIndex: 1, elapsedMs: 10 }), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(await p1.emit('player:rps', { questionIndex: 1, hand: 'gun', betPct: 100 }), { ok: false, error: 'BAD_INPUT' });
  assert.deepEqual(await p1.emit('player:rps', { questionIndex: 1, hand: 'rock', betPct: 75 }), { ok: false, error: 'BAD_INPUT' });
  const forged = { questionIndex: 1, hand: 'rock', betPct: 100, stake: 999999, gained: 999999, score: 999999, houseHand: 'scissors' };
  assert.deepEqual(await p1.emit('player:rps', forged), { ok: true });
  assert.deepEqual(await p1.emit('player:rps', { questionIndex: 1, hand: 'paper', betPct: 0 }), { ok: false, error: 'ALREADY_ANSWERED' });

  // 새로고침(같은 토큰으로 새 소켓): 본인 선택이 복구된다.
  const p1b = client(t, server);
  await p1b.connected();
  assert.equal((await p1b.emit('player:join', { code: created.code, nickname: '철수', playerToken: j1.playerToken })).playerId, j1.playerId);
  const resumed = await p1b.waitState((s) => s.phase === 'open' && s.me && s.me.hand);
  assert.deepEqual([resumed.me.hand, resumed.me.betPct], ['rock', 100]);

  // 공개 전: 서버 손과 결과가 어디에도 없고, 철수의 손·판돈은 철수 본인 소켓에만 있다.
  // (가위바위보 항목의 intro·open state와 state가 아닌 모든 이벤트를 본다.)
  const resultKeys = secret.filter((k) => k !== 'hand' && k !== 'betPct');
  const duringRps = (c) => c.log.filter((e) => e.event !== 'state'
    || (e.payload.questionIndex === 1 && ['intro', 'open'].includes(e.payload.phase)));
  for (const c of [host, p2, guest]) {
    assert.ok(duringRps(c).some((e) => e.event === 'state' && e.payload.phase === 'open'));
    // 참가자 state의 me.hand·me.betPct는 본인 것이라 키는 있고, 아직 내지 않은 영희는 값이 null이다.
    assert.equal(findKey(duringRps(c), c === p2 ? resultKeys : secret), null);
    assert.doesNotMatch(JSON.stringify(duringRps(c)), /rock|paper|scissors/);
  }
  assert.equal(findKey([duringRps(p1), duringRps(p1b)], resultKeys), null);
  assert.equal(server.game.lastMini.kind, 'stop'); // 서버 손은 아직 뽑지도 않았다

  assert.deepEqual(await p2.emit('player:rps', { questionIndex: 1, hand: 'paper', betPct: 0 }), { ok: true });
  const hr = await host.waitState(phase('reveal', 1));
  assert.ok(['rock', 'paper', 'scissors'].includes(hr.mini.houseHand));
  assert.deepEqual(hr.mini.hands, { rock: 1, paper: 1, scissors: 0 });
  assert.equal(hr.mini.outcomes.none, 0);
  // 철수: 올인. 조작한 stake·gained가 아니라 서버가 계산한 값으로만 움직인다.
  const s1 = before[j1.playerId];
  const stake = rpsStake(s1, 100);
  const expected = { scissors: s1 + stake, paper: Math.max(0, s1 - stake), rock: s1 }[hr.mini.houseHand];
  assert.equal(server.game.players.get(j1.playerId).score, expected);
  assert.equal(server.game.players.get(j2.playerId).score, before[j2.playerId]); // 참가만(0%)
  const mine = await p1b.waitState(phase('reveal', 1));
  assert.deepEqual([mine.me.hand, mine.me.betPct, mine.me.stake, mine.me.score], ['rock', 100, stake, expected]);
  assert.equal(mine.mini.houseHand, hr.mini.houseHand);
  assert.equal(findKey(mine, ['movers', 'hands']), null);

  await host.emit('host:next', {});
  const board = await host.waitState(phase('leaderboard', 1));
  assert.equal(board.kind, 'rps');
  assert.equal(board.ranking.find((r) => r.playerId === j1.playerId).gained, expected - s1);
});
