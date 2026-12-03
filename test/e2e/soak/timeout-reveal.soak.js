'use strict';

// 항목 10: 시간 초과 자동 공개 반복(soak).
// 실제 서버 프로세스(node server/index.js, intro 3초·감시 타이머 1초 그대로)에 실소켓으로 붙어
// "일부만 답함 / 아무도 안 답함 / 답 직후 끊김 / 늦은 입장 / 전원 끊김 / 진행자 새로고침 / 강퇴 ..." 조합을 반복하고,
// 매번 제한 시간 + 여유 안에 진행자(웹소켓·롱폴링)와 접속 중인 참가자 전원이 reveal을 받는지 본다.
// 서버 로그에 `감시 타이머` / `전환 실패`가 나오면 기록하고 실패로 처리한다.
//
// 실행: npm run test:soak            (기본 6개 서버 × 12라운드 = 72라운드, 약 2분 30초)
//       SOAK_ROUNDS=24 npm run test:soak

const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const {
  startProcess, client, phase, seedQuiz, joinPlayer, mulberry32, sleep,
} = require('../helpers');

const ROUNDS = Number(process.env.SOAK_ROUNDS) || 12;
const LANES = [5, 5, 5, 5, 8, 8]; // 서버별 제한 시간(초). 8초는 통합 중 문제가 보였던 조건이다.
const BASE_PLAYERS = 6;
const REVEAL_SLACK_MS = 500; // 제한 시간이 지난 뒤 reveal이 도착하기까지 허용하는 여유
const INTRO_MS = 3000;

const SCENARIOS = {
  // 일부만 답한다(통합 중 문제가 보였던 형태).
  async partial(x) {
    for (const p of x.players.slice(0, 3)) { await x.until(300 + x.rand() * 1500); await x.answer(p); }
  },
  // 아무도 답하지 않는다.
  async none() {},
  // 한 명만 빼고 전원 답한다.
  async allButOne(x) {
    for (const p of x.players.slice(1)) { await x.until(200 + x.rand() * 1000); await x.answer(p, x.rand() < 0.5); }
  },
  // 답한 직후 소켓을 끊는다.
  async answerThenDrop(x) {
    await x.until(400);
    // 보내자마자 끊으면 답이 서버에 닿았는지 클라이언트는 알 수 없다(ack를 못 받는다). 닿았을 수도 아닐 수도 있다.
    for (const p of x.players.slice(0, 2)) {
      p.c.socket.emit('player:answer', { questionIndex: x.qi, choiceId: x.q.choices[0].id });
      x.uncertain += 1;
      x.drop(p);
    }
    await x.until(900);
    await x.answer(x.players[2]);
  },
  // 답하지 않은 사람이 끊긴다. 남은 접속자는 일부만 답한다.
  async dropUnanswered(x) {
    await x.until(500);
    x.drop(x.players[3]);
    x.drop(x.players[4]);
    await x.until(1200);
    await x.answer(x.players[0]);
  },
  // 접속자가 한 명도 남지 않는다.
  async everyoneDrops(x) {
    await x.until(600);
    await x.answer(x.players[0]);
    await x.until(1000);
    for (const p of x.players) x.drop(p);
  },
  // 문제 중 늦은 입장. 늦은 입장자의 답은 거부된다.
  async lateJoin(x) {
    await x.until(500);
    await x.answer(x.players[0]);
    await x.until(1500);
    const late = await x.joinNew();
    const ack = await late.c.emit('player:answer', { questionIndex: x.qi, choiceId: x.q.choices[0].id });
    assert.deepEqual(ack, { ok: false, error: 'NOT_OPEN' });
    await x.until(2500);
    await x.answer(x.players[1], false);
  },
  // 문제 중 끊었다가 토큰으로 다시 들어온다(답한 사람, 답 안 한 사람).
  async rejoinMid(x) {
    await x.until(400);
    await x.answer(x.players[0]);
    x.drop(x.players[0]);
    x.drop(x.players[1]);
    await x.until(1500);
    await x.rejoin(x.players[0]);
    await x.rejoin(x.players[1]);
    await x.until(2500);
    x.drop(x.players[2]);
    await x.until(3200);
    await x.rejoin(x.players[2]);
  },
  // 진행자 화면 새로고침(소켓을 끊고 새로 붙음).
  async hostRefresh(x) {
    await x.until(700);
    await x.answer(x.players[0]);
    await x.until(1500);
    await x.refreshHost();
    await x.until(2200);
    await x.answer(x.players[1]);
  },
  // 마감 직전에 답한다.
  async answerAtDeadline(x) {
    await x.until(1000);
    await x.answer(x.players[0]);
    await x.until(x.D - 60);
    const p = x.players[1];
    x.uncertain += 1; // 마감 전에 닿으면 받아들여지고 아니면 거부된다.
    p.c.emit('player:answer', { questionIndex: x.qi, choiceId: x.q.choices[0].id }).catch(() => {});
  },
  // 문제 중 답하지 않은 사람을 강퇴한다.
  async kickMid(x) {
    await x.until(500);
    await x.answer(x.players[0]);
    await x.answer(x.players[1]);
    await x.until(1300);
    await x.kick(x.players[x.players.length - 1]);
  },
  // 진행자가 "다음"을 연타한다(intro·open 중에는 아무 일도 없어야 한다).
  async hostSpamsNext(x) {
    for (let i = 0; i < 6; i++) {
      await x.until(300 + i * 500);
      const ack = await x.host().emit('host:next', {});
      assert.deepEqual(ack, { ok: true, phase: 'open' });
    }
    await x.answer(x.players[0]);
  },
};
const NAMES = Object.keys(SCENARIOS);

async function runLane(t, laneId, timeLimitSec, rounds) {
  const D = timeLimitSec * 1000;
  const rand = mulberry32(1000 + laneId);
  const server = await startProcess(t);
  const { cookie } = await server.login();
  const questions = await seedQuiz(server.base, cookie, Array.from({ length: rounds }, () => ({ answerIndex: 0, timeLimitSec })), `soak ${laneId}`);

  let host = client(t, server, { role: 'host', cookie });
  const pollingHost = client(t, server, { role: 'host', cookie, transports: ['polling'] });
  await Promise.all([host.connected(), pollingHost.connected()]);
  const created = await host.emit('host:create', {});
  assert.equal(created.ok, true);
  const code = created.code;

  let seq = 0;
  const players = [];
  const joinNew = async () => {
    const c = await joinPlayer(t, server, code, `L${laneId}-${++seq}`);
    const p = { c, token: c.token, playerId: c.playerId, name: c.nickname };
    players.push(p);
    return p;
  };
  for (let i = 0; i < BASE_PLAYERS; i++) await joinNew();

  const results = [];
  for (let qi = 0; qi < rounds; qi++) {
    const name = NAMES[(qi + laneId * 5) % NAMES.length];
    const q = questions[qi];
    const nextAt = performance.now();
    // 가끔은 "다음"을 두 번 누른다(intro에서 한 번 더).
    await host.emit('host:next', {});
    if (rand() < 0.3) await host.emit('host:next', {});
    const intro = await host.waitState(phase('intro', qi), 2000);
    const open = await host.waitState(phase('open', qi), INTRO_MS + 2500);
    const openAt = open.__at;
    const x = {
      qi, q, D, rand, players: [...players], accepted: 0, uncertain: 0,
      host: () => host,
      until: (ms) => sleep(Math.max(0, ms - (performance.now() - openAt))),
      answer: async (p, correct = true) => {
        const ack = await p.c.emit('player:answer', { questionIndex: qi, choiceId: q.choices[correct ? 0 : 1].id });
        assert.deepEqual(ack, { ok: true }, `${name}: ${p.name} 답`);
        x.accepted += 1;
        return ack;
      },
      drop: (p) => p.c.socket.close(),
      rejoin: async (p) => {
        const c = client(t, server);
        await c.connected();
        const ack = await c.emit('player:join', { code, playerToken: p.token });
        assert.equal(ack.ok, true, `${name}: ${p.name} 재입장 ${JSON.stringify(ack)}`);
        p.c = c;
      },
      joinNew,
      refreshHost: async () => {
        host.socket.close();
        host = client(t, server, { role: 'host', cookie });
        await host.connected();
        await host.waitState(phase('open', qi), 2000);
      },
      kick: async (p) => {
        assert.deepEqual(await host.emit('host:kick', { playerId: p.playerId }), { ok: true });
        players.splice(players.indexOf(p), 1);
        p.kicked = true;
      },
    };
    const record = {
      lane: laneId, qi, name, D,
      introMs: Math.round(open.__at - intro.__at),
      nextToOpenMs: Math.round(open.__at - nextAt),
    };
    results.push(record);
    try {
      await SCENARIOS[name](x);
      // 제한 시간 + 감시 타이머가 대신 넘길 시간(최대 2초)까지 기다려 본다. 그래도 안 오면 "갇힘"이다.
      const remaining = D - (performance.now() - openAt);
      const reveal = await host.waitState(phase('reveal', qi), remaining + 3000);
      record.hostLateMs = Math.round(reveal.__at - openAt - D);
      const polled = await pollingHost.waitState(phase('reveal', qi), 1500);
      record.pollingHostLateMs = Math.round(polled.__at - openAt - D);
      const live = players.filter((p) => p.c.socket.connected);
      const got = await Promise.all(live.map((p) => p.c.waitState(phase('reveal', qi), 1500)));
      record.livePlayers = live.length;
      record.playerLateMaxMs = got.length ? Math.round(Math.max(...got.map((s) => s.__at)) - openAt - D) : null;
      // 받아들여진 답 수와 서버가 집계한 수가 같다(강퇴된 사람의 답은 빠진다).
      record.countedAnswers = Object.values(reveal.counts).reduce((a, b) => a + b, 0);
      record.accepted = x.accepted;
      record.uncertain = x.uncertain;
      for (const s of got) assert.equal(s.correctChoiceId, q.answerChoiceId);
    } catch (err) {
      record.error = err.message.split('\n')[0];
      record.hostPhaseAtError = host.last() && `${host.last().phase}/${host.last().questionIndex}`;
      break; // 이 서버는 더 진행하지 않는다.
    }
    // 끊긴 사람은 토큰으로 돌아와 reveal을 받는다.
    for (const p of players) {
      if (p.c.socket.connected) continue;
      await x.rejoin(p);
      const s = await p.c.waitState(phase('reveal', qi), 1500);
      assert.equal(s.correctChoiceId, q.answerChoiceId);
    }
    while (players.length < BASE_PLAYERS) await joinNew();
    await host.emit('host:next', {});
    await host.waitState(phase('leaderboard', qi), 2000);
  }
  await sleep(100);
  const logs = server.logs();
  await server.stop('SIGTERM');
  return {
    laneId, timeLimitSec, results,
    watchdog: (logs.match(/감시 타이머/g) || []).length,
    transitionFailed: (logs.match(/전환 실패/g) || []).length,
    otherErrors: logs.split('\n').filter((l) => /처리 오류|전송 실패|스냅샷 저장 실패|Error|at .*\.js:\d+/.test(l)),
  };
}

test(`시간 초과 자동 공개 반복: ${LANES.length}개 서버 × ${ROUNDS}라운드`, { timeout: (ROUNDS * 14 + 60) * 1000 }, async (t) => {
  const lanes = await Promise.all(LANES.map((sec, i) => runLane(t, i, sec, ROUNDS)));
  const all = lanes.flatMap((l) => l.results);
  const done = all.filter((r) => r.hostLateMs != null);
  const stat = (list) => (list.length ? `min ${Math.min(...list)} / 중앙 ${[...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]} / max ${Math.max(...list)}` : '없음');

  t.diagnostic(`라운드 ${all.length}개 실행, reveal 도착 ${done.length}개`);
  t.diagnostic(`진행자(ws) reveal 지연(제한 시간 대비 ms): ${stat(done.map((r) => r.hostLateMs))}`);
  t.diagnostic(`진행자(polling) reveal 지연: ${stat(done.map((r) => r.pollingHostLateMs))}`);
  t.diagnostic(`참가자 reveal 지연(라운드별 최댓값): ${stat(done.filter((r) => r.playerLateMaxMs != null).map((r) => r.playerLateMaxMs))}`);
  t.diagnostic(`intro 길이(ms): ${stat(all.map((r) => r.introMs))}`);
  for (const name of NAMES) {
    const rows = done.filter((r) => r.name === name);
    t.diagnostic(`  ${name}: ${rows.length}회, 진행자 지연 max ${rows.length ? Math.max(...rows.map((r) => r.hostLateMs)) : '-'}ms`);
  }
  for (const l of lanes) {
    t.diagnostic(`서버 ${l.laneId}(${l.timeLimitSec}초): 감시 타이머 ${l.watchdog}회, 전환 실패 ${l.transitionFailed}회, 기타 오류 로그 ${l.otherErrors.length}줄`);
    for (const line of l.otherErrors.slice(0, 5)) t.diagnostic(`    ${line}`);
  }
  const failed = all.filter((r) => r.error);
  for (const r of failed) t.diagnostic(`실패: 서버 ${r.lane} 문제 ${r.qi} ${r.name}: ${r.error} (진행자 단계 ${r.hostPhaseAtError})`);

  assert.deepEqual(failed, [], '모든 라운드에서 reveal이 와야 한다');
  assert.equal(done.length, LANES.length * ROUNDS);
  for (const r of done) {
    const where = `서버 ${r.lane} 문제 ${r.qi} ${r.name}`;
    assert.ok(r.hostLateMs >= -30 && r.hostLateMs <= REVEAL_SLACK_MS, `${where}: 진행자 reveal 지연 ${r.hostLateMs}ms`);
    assert.ok(r.pollingHostLateMs <= REVEAL_SLACK_MS + 200, `${where}: 롱폴링 진행자 reveal 지연 ${r.pollingHostLateMs}ms`);
    if (r.playerLateMaxMs != null) assert.ok(r.playerLateMaxMs <= REVEAL_SLACK_MS + 200, `${where}: 참가자 reveal 지연 ${r.playerLateMaxMs}ms`);
    assert.ok(r.introMs >= INTRO_MS - 50 && r.introMs <= INTRO_MS + 500, `${where}: intro ${r.introMs}ms`);
    assert.ok(r.countedAnswers >= r.accepted && r.countedAnswers <= r.accepted + r.uncertain, `${where}: 집계된 답 ${r.countedAnswers}개, ack 받은 답 ${r.accepted}개(+불확실 ${r.uncertain})`);
  }
  assert.deepEqual(lanes.map((l) => l.watchdog), LANES.map(() => 0), '감시 타이머가 대신 넘긴 적이 없어야 한다');
  assert.deepEqual(lanes.map((l) => l.transitionFailed), LANES.map(() => 0), '전환 실패 로그가 없어야 한다');
  assert.deepEqual(lanes.flatMap((l) => l.otherErrors), [], '서버 오류 로그가 없어야 한다');
});
