'use strict';

// 항목 3·4·5(소켓)·7(닉네임): 답 거부 규칙, 재입장·늦은 입장·강퇴, 권한, 입력 처리.
// 파일 Store + 실소켓, intro만 줄인 앱.

const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const {
  startInProcess, client, phase, seedQuiz, openGame, joinPlayer, expectedScore, sleep,
} = require('./helpers');

async function setup(t, specs, opts) {
  const server = await startInProcess(t, opts);
  const { cookie } = await server.login();
  const questions = await seedQuiz(server.base, cookie, specs);
  const game = await openGame(t, server);
  return { server, questions, ...game };
}

test('답 거부: 미입장·열리기 전·다른 문제 번호·잘못된 보기·중복·마감 후', { timeout: 30000 }, async (t) => {
  const { server, questions, host, code } = await setup(t, [{ answerIndex: 0 }, { answerIndex: 1 }], { introMs: 300 });
  const [q0, q1] = questions;
  const a = await joinPlayer(t, server, code, 'a');
  const b = await joinPlayer(t, server, code, 'b');
  const outsider = client(t, server);
  await outsider.connected();

  const answer = (c, payload) => c.emit('player:answer', payload);
  const NOT_OPEN = { ok: false, error: 'NOT_OPEN' };

  // 로비·intro에서는 거부
  assert.deepEqual(await answer(a, { questionIndex: 0, choiceId: q0.choices[0].id }), NOT_OPEN);
  await host.emit('host:next', {});
  await a.waitState(phase('intro', 0));
  assert.deepEqual(await answer(a, { questionIndex: 0, choiceId: q0.choices[0].id }), NOT_OPEN);
  await a.waitState(phase('open', 0));

  // 미입장 소켓
  assert.deepEqual(await answer(outsider, { questionIndex: 0, choiceId: q0.choices[0].id }), { ok: false, error: 'NOT_JOINED' });
  // 다른 questionIndex(이전·다음·문자열·누락·실수)
  for (const questionIndex of [-1, 1, '0', null, undefined, 0.5, [0], { valueOf: 0 }, true]) {
    assert.deepEqual(await answer(a, { questionIndex, choiceId: q0.choices[0].id }), NOT_OPEN, `questionIndex=${JSON.stringify(questionIndex)}`);
  }
  // 잘못된 choiceId(다른 문제의 보기, 없는 값, 문자열이 아닌 값, 프로토타입 키)
  for (const choiceId of [q1.choices[0].id, 'nope', '', 0, null, undefined, [q0.choices[0].id], { id: q0.choices[0].id }, '__proto__', 'constructor', 'toString']) {
    assert.deepEqual(await answer(a, { questionIndex: 0, choiceId }), { ok: false, error: 'BAD_CHOICE' }, `choiceId=${JSON.stringify(choiceId)}`);
  }
  // 페이로드가 객체가 아니어도 죽지 않는다
  for (const payload of [null, 'x', 7, [], undefined]) {
    const r = await answer(a, payload);
    assert.equal(r.ok, false, `payload=${JSON.stringify(payload)}`);
  }
  // 거부된 시도는 답으로 남지 않았다
  assert.equal(server.game.round.answers.size, 0);
  assert.equal(host.log.filter((e) => e.event === 'progress').pop().payload.answered, 0);

  // 정상 답 -> 중복(같은 보기, 다른 보기) 거부, 첫 답 유지
  assert.deepEqual(await answer(a, { questionIndex: 0, choiceId: q0.choices[1].id }), { ok: true });
  assert.deepEqual(await answer(a, { questionIndex: 0, choiceId: q0.choices[1].id }), { ok: false, error: 'ALREADY_ANSWERED' });
  assert.deepEqual(await answer(a, { questionIndex: 0, choiceId: q0.choices[0].id }), { ok: false, error: 'ALREADY_ANSWERED' });
  // 동시에 여러 번 보내도 하나만 받는다
  const burst = await Promise.all(Array.from({ length: 10 }, () => answer(b, { questionIndex: 0, choiceId: q0.choices[0].id })));
  assert.equal(burst.filter((r) => r.ok).length, 1);
  assert.ok(burst.filter((r) => !r.ok).every((r) => r.error === 'ALREADY_ANSWERED' || r.error === 'NOT_OPEN'));

  // 전원 답 -> reveal. 마감 후(reveal, leaderboard) 답은 거부되고 결과가 바뀌지 않는다.
  const reveal = await a.waitState(phase('reveal', 0));
  assert.equal(reveal.me.choiceId, q0.choices[1].id);
  assert.equal(reveal.me.correct, false);
  assert.deepEqual(await answer(a, { questionIndex: 0, choiceId: q0.choices[0].id }), NOT_OPEN);
  await host.emit('host:next', {});
  await a.waitState(phase('leaderboard', 0));
  assert.deepEqual(await answer(a, { questionIndex: 0, choiceId: q0.choices[0].id }), NOT_OPEN);
  assert.deepEqual(await answer(a, { questionIndex: 1, choiceId: q1.choices[1].id }), NOT_OPEN);
  assert.equal(a.last().me.score, 0);
});

test('시간 초과로 닫힌 뒤의 답은 거부된다(제한 5초, 실제 시간)', { timeout: 30000 }, async (t) => {
  const { server, questions, host, code } = await setup(t, [{ answerIndex: 0, timeLimitSec: 5 }]);
  const a = await joinPlayer(t, server, code, 'late');
  const b = await joinPlayer(t, server, code, 'quiet');
  await host.emit('host:next', {});
  const open = await a.waitState(phase('open', 0));
  // 마감 20ms 전부터 5ms 간격으로 계속 보낸다. 받아들여진 답은 반드시 마감 전에 보낸 것이어야 한다.
  await sleep(open.remainingMs - 20);
  const results = [];
  const end = performance.now() + 400;
  while (performance.now() < end) {
    const sentAt = performance.now() - open.__at;
    // 매번 다른 소켓 상태에서 보내도록 b도 같이 시도한다.
    const [ra, rb] = await Promise.all([
      a.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[0].id }),
      results.length > 6 ? b.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[0].id }) : null,
    ]);
    results.push({ sentAt, ra, rb });
    await sleep(5);
  }
  const reveal = await a.waitState(phase('reveal', 0), 3000);
  const bReveal = await b.waitState(phase('reveal', 0), 3000);
  // a의 첫 시도는 마감 전이라 받아들여지고 500점 근처
  assert.deepEqual(results[0].ra, { ok: true });
  assert.ok(reveal.me.gained >= 500 && reveal.me.gained <= 503, `마감 직전 점수 ${reveal.me.gained}`);
  // b의 시도는 전부 마감 이후(약 +50ms~)라 모두 거부되어 미응답 0점
  const bTries = results.filter((r) => r.rb);
  assert.ok(bTries.length > 5);
  for (const r of bTries) {
    if (r.rb.ok) assert.ok(r.sentAt <= 5000 + 5, `마감 뒤 ${r.sentAt.toFixed(1)}ms에 보낸 답이 받아들여짐`);
  }
  if (bReveal.me.choiceId !== null) {
    // 마감 전에 닿은 것이 있었다면 500점 이상이어야 한다(마감 후 수신으로 점수를 받는 일은 없다).
    assert.ok(bReveal.me.gained >= 500);
  } else {
    assert.equal(bReveal.me.gained, 0);
    assert.ok(bTries.every((r) => r.rb.ok === false && r.rb.error === 'NOT_OPEN'));
  }
  t.diagnostic(`마감 전후 시도 ${results.length}회, b 시도 ${bTries.length}회 (받아들여진 b: ${bTries.filter((r) => r.rb.ok).length})`);
});

test('클라이언트가 보낸 시간·점수·정답 필드는 무시된다', { timeout: 30000 }, async (t) => {
  const { server, questions, host, code } = await setup(t, [{ answerIndex: 0, timeLimitSec: 5 }, { answerIndex: 0, timeLimitSec: 5 }]);
  const cheat = await joinPlayer(t, server, code, 'cheat', { score: 99999, playerId: 'admin', correctCount: 50, joinOrder: -1, eligibleFrom: -5 });
  const liar = await joinPlayer(t, server, code, 'liar');
  assert.equal(cheat.last().me.score, 0);
  const forged = {
    elapsedMs: 0, elapsed: 0, time: 0, timeMs: 0, receivedAt: 0, answeredAt: 0, openedAt: Date.now() + 60000, clientTime: 0,
    score: 99999, gained: 99999, points: 99999, correct: true, isCorrect: true, answerChoiceId: 'x', durationMs: 1, playerId: liar.playerId,
  };
  await host.emit('host:next', {});
  const open = await cheat.waitState(phase('open', 0));
  // 1.2초 기다렸다가 정답을 보내면서 "0ms에 답했다"고 주장한다.
  await sleep(1200 - (performance.now() - open.__at));
  const before = performance.now() - open.__at;
  assert.deepEqual(await cheat.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[0].id, ...forged }), { ok: true });
  const after = performance.now() - open.__at;
  // 오답을 보내면서 correct: true 라고 주장한다.
  assert.deepEqual(await liar.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[1].id, ...forged }), { ok: true });

  const r1 = await cheat.waitState(phase('reveal', 0));
  const r2 = await liar.waitState(phase('reveal', 0));
  const hi = expectedScore(true, before, 5000);
  const lo = expectedScore(true, after + 100, 5000);
  assert.ok(r1.me.gained >= lo && r1.me.gained <= hi, `서버 시간 기준 점수여야 한다: ${r1.me.gained} (기대 ${lo}~${hi})`);
  assert.ok(r1.me.gained < 900, '1000점(0ms)이 아니다');
  assert.equal(r1.me.score, r1.me.gained);
  assert.deepEqual([r2.me.correct, r2.me.gained, r2.me.score], [false, 0, 0]);
  // playerId를 남의 것으로 보내도 내 답으로만 기록된다.
  assert.equal(r1.me.choiceId, questions[0].choices[0].id);
  assert.equal(r2.me.choiceId, questions[0].choices[1].id);

  // 임의 이벤트로 점수·단계를 바꿀 수 없다.
  for (const event of ['player:score', 'player:setScore', 'score', 'state', 'host:next', 'admin:next', 'next']) {
    await assert.rejects(cheat.socket.timeout(150).emitWithAck(event, { score: 99999, phase: 'final' }), `${event}에 응답이 없어야 한다`);
  }
  await sleep(50);
  assert.equal(server.game.phase, 'reveal');
  assert.equal(server.game.players.get(cheat.playerId).score, r1.me.gained);
});

test('재입장: 문제 중 끊고 토큰으로 돌아오면 점수·답변 상태가 복구된다', { timeout: 30000 }, async (t) => {
  const { server, questions, host, code } = await setup(t, [{ answerIndex: 0 }, { answerIndex: 1, timeLimitSec: 10 }, { answerIndex: 0 }]);
  const a = await joinPlayer(t, server, code, '철수');
  const b = await joinPlayer(t, server, code, '영희');
  const c = await joinPlayer(t, server, code, '민수');

  // 문제 0: a만 정답
  await host.emit('host:next', {});
  await a.waitState(phase('open', 0));
  await a.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[0].id });
  await b.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[1].id });
  await c.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[2].id });
  const score0 = (await a.waitState(phase('reveal', 0))).me.score;
  assert.ok(score0 > 900);
  await host.emit('host:next', {});
  await host.emit('host:next', {});
  await a.waitState(phase('open', 1));

  // 문제 1: a는 답한 뒤 끊고, b는 답하기 전에 끊는다.
  assert.deepEqual(await a.emit('player:answer', { questionIndex: 1, choiceId: questions[1].choices[1].id }), { ok: true });
  a.socket.close();
  b.socket.close();
  await host.waitState(phase('open', 1));
  await sleep(100);
  let roster = host.log.filter((e) => e.event === 'players').pop().payload.players;
  assert.deepEqual(roster.map((p) => [p.nickname, p.connected]), [['철수', false], ['영희', false], ['민수', true]]);
  // 끊긴 사람 중 답한 사람은 total에 남고, 답하지 않은 사람은 빠진다.
  assert.deepEqual(host.log.filter((e) => e.event === 'progress').pop().payload, { answered: 1, total: 2 });
  assert.equal(host.last().phase, 'open', '접속 중인 민수가 아직 답하지 않았다');

  // a: 새 소켓 + 토큰(닉네임은 달라도 됨) -> 같은 참가자, 점수와 답 상태 유지
  const a2 = client(t, server);
  await a2.connected();
  const back = await a2.emit('player:join', { code, nickname: '다른이름', playerToken: a.token });
  assert.deepEqual(back, { ok: true, playerId: a.playerId, playerToken: a.token, nickname: '철수' });
  const s = await a2.waitState(phase('open', 1));
  assert.deepEqual(s.me, { playerId: a.playerId, nickname: '철수', score: score0, answeredChoiceId: questions[1].choices[1].id, canAnswer: true });
  assert.ok(s.remainingMs > 0 && s.remainingMs < 10000);
  assert.deepEqual(await a2.emit('player:answer', { questionIndex: 1, choiceId: questions[1].choices[0].id }), { ok: false, error: 'ALREADY_ANSWERED' });

  // b: 토큰으로 돌아와 아직 답할 수 있다.
  const b2 = client(t, server);
  await b2.connected();
  assert.equal((await b2.emit('player:join', { code, playerToken: b.token })).playerId, b.playerId);
  const sb = await b2.waitState(phase('open', 1));
  assert.deepEqual([sb.me.answeredChoiceId, sb.me.canAnswer, sb.me.score], [null, true, 0]);
  await sleep(50);
  roster = host.log.filter((e) => e.event === 'players').pop().payload.players;
  assert.equal(roster.length, 3, '재입장으로 인원이 늘지 않는다');
  assert.ok(roster.every((p) => p.connected));
  assert.deepEqual(await b2.emit('player:answer', { questionIndex: 1, choiceId: questions[1].choices[1].id }), { ok: true });
  assert.deepEqual(await c.emit('player:answer', { questionIndex: 1, choiceId: questions[1].choices[0].id }), { ok: true });

  const ra = await a2.waitState(phase('reveal', 1));
  assert.equal(ra.me.correct, true);
  assert.equal(ra.me.score, score0 + ra.me.gained);
  const rb = await b2.waitState(phase('reveal', 1));
  assert.equal(rb.me.correct, true);

  // 같은 토큰으로 두 번째 소켓이 붙으면 이전 소켓은 끊긴다.
  const a3 = client(t, server);
  await a3.connected();
  const closed = a2.closed();
  await a3.emit('player:join', { code, playerToken: a.token });
  await closed;
  assert.equal(a2.socket.connected, false);
  assert.equal((await a3.waitState(phase('reveal', 1))).me.score, ra.me.score);

  // 없는 토큰 + 이미 있는 닉네임 -> NAME_TAKEN (남의 자리를 빼앗지 못한다)
  const thief = client(t, server);
  await thief.connected();
  assert.deepEqual(await thief.emit('player:join', { code, nickname: '철수', playerToken: 'guess' }), { ok: false, error: 'NAME_TAKEN' });
  assert.deepEqual(await thief.emit('player:join', { code: '99999', nickname: 'x' }), { ok: false, error: 'BAD_CODE' });
});

test('늦은 입장: 0점으로 들어와 열린 문제는 못 풀고 다음 문제부터 답한다', { timeout: 30000 }, async (t) => {
  const { server, questions, host, code } = await setup(t, [{ answerIndex: 0, timeLimitSec: 10 }, { answerIndex: 1 }]);
  const a = await joinPlayer(t, server, code, '먼저');
  await host.emit('host:next', {});
  await a.waitState(phase('open', 0));

  const late = await joinPlayer(t, server, code, '늦게');
  const s = await late.waitState(phase('open', 0));
  assert.deepEqual(s.me, { playerId: late.playerId, nickname: '늦게', score: 0, answeredChoiceId: null, canAnswer: false });
  assert.equal(s.question.choices.length, 4, '문제는 보이지만 답은 못 한다');
  assert.deepEqual(await late.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[0].id }), { ok: false, error: 'NOT_OPEN' });
  assert.equal((await host.waitState((x) => x.phase === 'open' && x.playerCount === 2)).progress.total, 1, '늦은 입장자는 응답 대상이 아니다');

  // 먼저 온 사람이 답하면 늦은 입장자를 기다리지 않고 공개된다.
  await a.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[0].id });
  const r = await late.waitState(phase('reveal', 0));
  assert.deepEqual([r.me.choiceId, r.me.correct, r.me.gained, r.me.canAnswer, r.me.score, r.me.rank], [null, false, 0, false, 0, 2]);
  assert.equal((await a.waitState(phase('reveal', 0))).me.canAnswer, true);

  // reveal·leaderboard에 들어온 사람도 0점, 순위표에 포함
  const later = await joinPlayer(t, server, code, '더늦게');
  assert.deepEqual([(await later.waitState(phase('reveal', 0))).me.gained, later.last().me.canAnswer], [0, false]);
  await host.emit('host:next', {});
  const board = await host.waitState(phase('leaderboard', 0));
  assert.deepEqual(board.ranking.map((x) => [x.rank, x.nickname, x.gained, x.rankDelta]), [[1, '먼저', board.ranking[0].score, 0], [2, '늦게', 0, 0], [3, '더늦게', 0, 0]]);

  // 다음 문제부터는 정상 참여
  await host.emit('host:next', {});
  const open1 = await late.waitState(phase('open', 1));
  assert.equal(open1.me.canAnswer, true);
  assert.deepEqual(await late.emit('player:answer', { questionIndex: 1, choiceId: questions[1].choices[1].id }), { ok: true });
  assert.deepEqual(await later.emit('player:answer', { questionIndex: 1, choiceId: questions[1].choices[1].id }), { ok: true });
  assert.deepEqual(await a.emit('player:answer', { questionIndex: 1, choiceId: questions[1].choices[0].id }), { ok: true });
  const r1 = await late.waitState(phase('reveal', 1));
  assert.equal(r1.me.correct, true);
  assert.ok(r1.me.gained > 900);
});

test('시상·최종 순위 단계: 토큰 없는 신규 입장은 GAME_ENDED, 기존 참가자의 토큰 재입장은 된다', { timeout: 30000 }, async (t) => {
  const { server, questions, host, code } = await setup(t, [{ answerIndex: 0, timeLimitSec: 10 }]);
  const a = await joinPlayer(t, server, code, '일등');
  const b = await joinPlayer(t, server, code, '이등');
  await host.emit('host:next', {});
  await a.waitState(phase('open', 0));
  await a.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[0].id });
  await b.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[1].id });
  await host.waitState(phase('reveal', 0));
  await host.emit('host:next', {});
  await host.waitState(phase('leaderboard', 0));
  // 순위표까지는 늦은 입장을 받는다.
  const late = await joinPlayer(t, server, code, '막차');

  const outsider = client(t, server);
  await outsider.connected();
  const seen = [];
  for (let i = 0; i < 5; i++) {
    await host.emit('host:next', {});
    const s = host.last();
    seen.push(s.phase === 'podium' ? `podium${s.step}` : s.phase);
    const playersEventsBefore = host.log.filter((e) => e.event === 'players').length;
    assert.deepEqual(await outsider.emit('player:join', { code, nickname: '불청객' }), { ok: false, error: 'GAME_ENDED' });
    assert.deepEqual(await outsider.emit('player:join', { code, nickname: '불청객', playerToken: 'made-up-token' }), { ok: false, error: 'GAME_ENDED' });
    assert.deepEqual(await outsider.emit('player:join', { code: '99999', nickname: '불청객' }), { ok: false, error: 'BAD_CODE' });
    await sleep(30);
    assert.equal(host.last().playerCount, 3);
    assert.equal(host.log.filter((e) => e.event === 'players').length, playersEventsBefore, '거절된 입장은 참가자 목록을 바꾸지 않는다');
    // 입장하지 못한 소켓은 순위·내 정보 없이 공통 필드만 받는다.
    assert.deepEqual(Object.keys(outsider.last()).sort(), ['phase', 'playerCount', 'questionCount', 'questionIndex', 'title']);
    assert.deepEqual(await outsider.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[0].id }), { ok: false, error: 'NOT_JOINED' });
  }
  assert.deepEqual(seen, ['podium0', 'podium1', 'podium2', 'podium3', 'final']);
  const final = await host.waitState(phase('final'));
  assert.deepEqual(final.ranking.map((r) => [r.rank, r.nickname]), [[1, '일등'], [2, '이등'], [3, '막차']], '최종 순위에 새 사람이 끼어들지 않는다');

  // 기존 참가자는 final에서도 끊겼다가 토큰으로 돌아온다(닉네임 없이도).
  a.socket.close();
  await a.closed();
  const back = client(t, server);
  await back.connected();
  assert.deepEqual(await back.emit('player:join', { code, playerToken: a.token }), { ok: true, playerId: a.playerId, playerToken: a.token, nickname: '일등' });
  const mine = await back.waitState(phase('final'));
  assert.deepEqual([mine.me.rank, mine.me.nickname, mine.ranking.length], [1, '일등', 3]);
  assert.equal((await late.waitState(phase('final'))).me.rank, 3);
});

test('강퇴: 같은 토큰·같은 닉네임 재입장은 KICKED, 강퇴된 소켓의 답은 거부', { timeout: 30000 }, async (t) => {
  const { server, questions, host, code } = await setup(t, [{ answerIndex: 0, timeLimitSec: 10 }]);
  const good = await joinPlayer(t, server, code, '착한사람');
  const bad = await joinPlayer(t, server, code, 'Troll');
  await host.emit('host:next', {});
  await bad.waitState(phase('open', 0));

  const kicked = bad.waitEvent('kicked');
  assert.deepEqual(await host.emit('host:kick', { playerId: bad.playerId }), { ok: true });
  await kicked;
  await bad.waitState((s) => !s.me);
  assert.deepEqual(Object.keys(bad.last()).sort(), ['phase', 'playerCount', 'questionCount', 'questionIndex', 'title']);
  assert.deepEqual(await bad.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[0].id }), { ok: false, error: 'NOT_JOINED' });
  assert.deepEqual(await host.emit('host:kick', { playerId: bad.playerId }), { ok: false, error: 'NOT_FOUND' });

  const KICKED = { ok: false, error: 'KICKED' };
  // 같은 소켓, 새 소켓 모두 같은 토큰으로는 못 들어온다(닉네임을 바꿔도).
  assert.deepEqual(await bad.emit('player:join', { code, nickname: 'Troll', playerToken: bad.token }), KICKED);
  const again = client(t, server);
  await again.connected();
  assert.deepEqual(await again.emit('player:join', { code, nickname: '새이름', playerToken: bad.token }), KICKED);
  // 토큰 없이 같은 닉네임(대소문자·전각 변형 포함)도 못 들어온다.
  for (const nickname of ['Troll', 'troll', 'TROLL', ' Troll ', 'Ｔroll', 'T​roll']) {
    assert.deepEqual(await again.emit('player:join', { code, nickname }), KICKED, `닉네임 ${JSON.stringify(nickname)}`);
  }
  // 다른 닉네임 + 토큰 없음은 막지 못한다(README에 적힌 한계).
  const other = await again.emit('player:join', { code, nickname: '다른사람' });
  assert.equal(other.ok, true);
  assert.notEqual(other.playerId, bad.playerId);

  await sleep(50);
  const roster = host.log.filter((e) => e.event === 'players').pop().payload.players;
  assert.deepEqual(roster.map((p) => p.nickname), ['착한사람', '다른사람']);
  // 강퇴 뒤 남은 사람이 답하면 정상 공개
  await good.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[0].id });
  await host.waitState(phase('reveal', 0));
  await host.emit('host:next', {});
  const board = await host.waitState(phase('leaderboard', 0));
  assert.deepEqual(board.ranking.map((r) => r.nickname), ['착한사람', '다른사람']);
});

test('권한: 쿠키 없는 host 소켓은 거부, 참가자 소켓의 host:* 이벤트는 효과가 없다', { timeout: 30000 }, async (t) => {
  const { server, host, code, cookie } = await setup(t, [{ answerIndex: 0, timeLimitSec: 10 }, { answerIndex: 0 }]);

  const expired = `admin_session=${Date.now() - 1000}.abc.${'x'.repeat(43)}`;
  const tampered = cookie.replace(/.$/, (ch) => (ch === 'A' ? 'B' : 'A'));
  const [exp, rnd, sig] = cookie.split('=')[1].split('.');
  const extended = `admin_session=${Number(exp) + 1000}.${rnd}.${sig}`;
  for (const [name, bad] of [['없음', undefined], ['빈 값', 'admin_session='], ['임의 값', 'admin_session=1.2.3'], ['만료 위조', expired], ['서명 변조', tampered], ['만료 연장', extended], ['다른 이름', cookie.replace('admin_session', 'session')]]) {
    for (const transports of [['websocket'], ['polling']]) {
      const c = client(t, server, { role: 'host', cookie: bad, transports });
      await assert.rejects(c.connected(), /UNAUTHORIZED/, `쿠키 ${name} (${transports[0]})`);
    }
  }
  // auth에 쿠키·비밀번호를 넣어 보내도 소용없다.
  const viaAuth = client(t, server, { auth: { role: 'host', cookie, token: cookie.split('=')[1], password: 'x' } });
  await assert.rejects(viaAuth.connected(), /UNAUTHORIZED/);
  // 역할이 없거나 모르는 값이면 거부
  for (const auth of [{}, { role: 'admin' }, { role: 'HOST' }, { role: ['host'] }, null]) {
    const c = client(t, server, { auth });
    await assert.rejects(c.connected(), /BAD_ROLE|UNAUTHORIZED/, `auth=${JSON.stringify(auth)}`);
  }

  const p = await joinPlayer(t, server, code, '참가자');
  const victim = await joinPlayer(t, server, code, '피해자');
  const outsider = client(t, server);
  await outsider.connected();
  const before = { phase: server.game.phase, code: server.game.code, players: server.game.players.size };
  for (const c of [p, outsider]) {
    for (const [event, payload] of [['host:next', {}], ['host:create', {}], ['host:end', {}], ['host:kick', { playerId: victim.playerId }]]) {
      await assert.rejects(c.socket.timeout(150).emitWithAck(event, payload), `${event}: 핸들러가 없어 ack가 오지 않아야 한다`);
    }
  }
  await sleep(100);
  assert.deepEqual({ phase: server.game.phase, code: server.game.code, players: server.game.players.size }, before);
  assert.equal(host.last().phase, 'lobby');
  assert.equal(victim.log.some((e) => e.event === 'kicked'), false);
  // 참가자는 진행자 전용 이벤트(players, progress)를 받지 않고 state에 code·joinUrl도 없다.
  await host.emit('host:next', {});
  await p.waitState(phase('open', 0));
  assert.ok(p.log.every((e) => e.event === 'state'));
  assert.ok(p.states.every((s) => !('code' in s) && !('joinUrl' in s) && !('progress' in s)));
  // 진행자 state에는 code와 joinUrl이 있다.
  assert.equal(host.last().code, code);
  assert.equal(host.last().joinUrl, `${server.base}/?code=${code}`);

  // 로그인한 쿠키로 QR은 열린다(대조군).
  const qr = await fetch(`${server.base}/api/host/qr.svg`, { headers: { Cookie: cookie } });
  assert.equal(qr.status, 200);
  assert.match(qr.headers.get('content-type'), /image\/svg\+xml/);
});

test('닉네임: HTML은 그대로 저장·전달, 제어문자 제거, 1~12자, 중복 거부', { timeout: 30000 }, async (t) => {
  const { server, host, code } = await setup(t, [{ answerIndex: 0 }]);
  const c = client(t, server);
  await c.connected();
  const join = (nickname, extra) => c.emit('player:join', { code, nickname, ...extra });
  const INVALID = { ok: false, error: 'NAME_INVALID' };

  // 13자 이상은 거부(스크립트 태그 전체는 길이 때문에 못 들어온다)
  assert.deepEqual(await join('<script>alert(1)</script>'), INVALID);
  assert.deepEqual(await join('1234567890123'), INVALID);
  for (const bad of ['', '   ', '\u0000\u0007', '​‍﻿', null, undefined, 42, {}, ['a'], true]) {
    assert.deepEqual(await join(bad), INVALID, `닉네임 ${JSON.stringify(bad)}`);
  }

  // 12자 이하의 HTML은 이스케이프·제거 없이 그대로
  const names = ['<img src=x>', '<b>굵게</b>', '"><svg/on', "'--&amp;", '{{7*7}}', '😀😀😀😀😀😀😀😀😀😀😀😀', '가나다라마바사아자차카타'];
  const joined = [];
  for (const name of names) {
    const s = client(t, server);
    await s.connected();
    const ack = await s.emit('player:join', { code, nickname: name });
    assert.equal(ack.ok, true, `닉네임 ${name}`);
    assert.equal(ack.nickname, name);
    assert.equal((await s.waitState((x) => x.me)).me.nickname, name);
    joined.push(s);
  }
  // 제어·서식 문자 제거, 공백 정리
  const cleaned = [
    ['a\u0000b\u001fc', 'abc'], ['x‮y​z', 'xyz'], ['  앞뒤  공백  ', '앞뒤 공백'], ['줄\n바꿈\t탭', '줄바꿈탭'], ['넓은\u3000공백', '넓은 공백'],
    ['\u0000\u0000\u0000123456789012', '123456789012'],
  ];
  for (const [raw, want] of cleaned) {
    const s = client(t, server);
    await s.connected();
    const ack = await s.emit('player:join', { code, nickname: raw });
    assert.deepEqual([ack.ok, ack.nickname], [true, want], `닉네임 ${JSON.stringify(raw)}`);
  }
  // 중복(대소문자·전각·제어문자 변형)
  const s1 = client(t, server);
  await s1.connected();
  assert.equal((await s1.emit('player:join', { code, nickname: 'Kim' })).ok, true);
  for (const dup of ['Kim', 'kim', 'KIM', 'Ｋｉｍ', 'K​im', ' kim ']) {
    assert.deepEqual(await join(dup), { ok: false, error: 'NAME_TAKEN' }, `닉네임 ${JSON.stringify(dup)}`);
  }

  await sleep(50);
  const roster = host.log.filter((e) => e.event === 'players').pop().payload.players.map((p) => p.nickname);
  assert.deepEqual(roster, [...names, ...cleaned.map((x) => x[1]), 'Kim']);
  // 순위표에도 그대로 나간다.
  await host.emit('host:next', {});
  await host.waitState(phase('open', 0));
  await sleep(5100);
  await host.waitState(phase('reveal', 0), 3000);
  await host.emit('host:next', {});
  const board = await host.waitState(phase('leaderboard', 0));
  assert.deepEqual(board.ranking.map((r) => r.nickname), roster);
});
