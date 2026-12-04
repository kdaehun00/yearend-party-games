'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Game, sanitizeNickname } = require('../../server/game');
const { createMemoryStore } = require('../../server/store');
const {
  STOP_TOLERANCE_LATE_MS, STOP_MAX_SCORE: STOP_MAX, STOP_MIN_SCORE: STOP_MIN, RPS_MIN_STAKE, rpsStake,
} = require('../../server/scoring');
const { FakeClock, sampleQuiz, stopItem, rpsItem, findKey } = require('./helpers');

function setup({ questions = 2, timeLimitSec = 10, store = createMemoryStore() } = {}) {
  const clock = new FakeClock();
  const game = new Game({ store, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const events = [];
  for (const name of ['broadcast', 'players', 'progress', 'kicked', 'reset']) {
    game.on(name, (payload) => events.push({ name, payload }));
  }
  const quiz = sampleQuiz(questions, timeLimitSec);
  return { clock, game, events, quiz, store };
}

function join(game, nickname, extra = {}) {
  const r = game.join({ code: game.code, nickname, ...extra });
  assert.equal(r.ok, true, `입장 실패: ${nickname} ${r.error}`);
  return r;
}

/** 로비 -> 첫 문제 open까지 진행 */
function openFirst(ctx) {
  ctx.game.next();
  ctx.clock.advance(3000);
  assert.equal(ctx.game.phase, 'open');
}

/** 7.77 멈추기: 기록자 n명 중 rank위의 점수. 배점 상수를 바꿔도 테스트가 따라가도록 상수로 계산한다. */
const stopPts = (rank, n) => (n <= 1 ? STOP_MAX : Math.round(STOP_MAX - (STOP_MAX - STOP_MIN) * (rank - 1) / (n - 1)));

const host = { role: 'host', origin: 'https://example.test' };
const asPlayer = (playerId) => ({ role: 'player', playerId });

// ------------------------------------------------------------------ 상태 전환

test('전환: idle -> lobby -> intro -> open -> reveal -> leaderboard -> ... -> podium -> final', () => {
  const ctx = setup({ questions: 2 });
  const { game, clock } = ctx;
  assert.equal(game.stateFor(host).phase, 'idle');
  assert.deepEqual(game.next(), { ok: false, error: 'NO_GAME' });

  const created = game.create(ctx.quiz);
  assert.equal(created.ok, true);
  assert.match(created.code, /^\d{4}$/);
  assert.equal(game.phase, 'lobby');

  const a = join(game, '철수');
  assert.deepEqual(game.next(), { ok: true, phase: 'intro' });
  assert.equal(game.stateFor(host).remainingMs, 3000);
  clock.advance(1000);
  assert.equal(game.stateFor(host).remainingMs, 2000);
  // intro, open에서 host:next는 아무 일도 하지 않는다.
  assert.deepEqual(game.next(), { ok: true, phase: 'intro' });
  clock.advance(2000);
  assert.equal(game.phase, 'open');
  assert.deepEqual(game.next(), { ok: true, phase: 'open' });

  clock.advance(4000);
  const open = game.stateFor(host);
  assert.equal(open.durationMs, 10000);
  assert.equal(open.remainingMs, 6000);

  // 시간 종료 -> reveal
  clock.advance(6000);
  assert.equal(game.phase, 'reveal');
  assert.deepEqual(game.next(), { ok: true, phase: 'leaderboard' });
  assert.deepEqual(game.next(), { ok: true, phase: 'intro' });
  assert.equal(game.questionIndex, 1);
  clock.advance(3000);
  assert.deepEqual(game.answer(a.playerId, { questionIndex: 1, choiceId: 'q1a' }), { ok: true });
  // 접속자 전원 답변 -> 즉시 reveal
  assert.equal(game.phase, 'reveal');
  game.next();
  assert.equal(game.phase, 'leaderboard');
  // 마지막 문제의 leaderboard 다음은 podium
  assert.deepEqual(game.next(), { ok: true, phase: 'podium' });
  assert.equal(game.stateFor(host).step, 0);
  game.next(); game.next(); game.next();
  assert.equal(game.stateFor(host).step, 3);
  assert.deepEqual(game.next(), { ok: true, phase: 'final' });
  assert.deepEqual(game.next(), { ok: true, phase: 'final' });

  assert.deepEqual(game.end(), { ok: true });
  assert.equal(game.phase, 'idle');
  assert.equal(game.stateFor(host).code, null);
});

test('host:create: 빈 퀴즈는 EMPTY_QUIZ, 다시 만들면 기존 게임을 끝내고 새 코드', () => {
  const ctx = setup();
  const { game } = ctx;
  assert.deepEqual(game.create({ title: 'x', questions: [] }), { ok: false, error: 'EMPTY_QUIZ' });
  assert.deepEqual(game.create(null), { ok: false, error: 'EMPTY_QUIZ' });
  const first = game.create(ctx.quiz);
  join(game, '철수');
  const second = game.create(ctx.quiz);
  assert.notEqual(second.code, first.code);
  assert.equal(game.players.size, 0);
  assert.ok(ctx.events.some((e) => e.name === 'reset'));
});

test('게임은 퀴즈를 복사해 쓴다(진행 중 어드민 수정이 반영되지 않는다)', () => {
  const ctx = setup();
  ctx.game.create(ctx.quiz);
  ctx.quiz.questions[0].answerChoiceId = 'q0b';
  ctx.quiz.title = '바뀜';
  assert.equal(ctx.game.quiz.questions[0].answerChoiceId, 'q0a');
  assert.equal(ctx.game.stateFor(host).title, '테스트 퀴즈');
});

test('host state에는 code와 joinUrl이 있다', () => {
  const ctx = setup();
  const { code } = ctx.game.create(ctx.quiz);
  const s = ctx.game.stateFor(host);
  assert.equal(s.code, code);
  assert.equal(s.joinUrl, `https://example.test/?code=${code}`);
  assert.equal(s.questionIndex, -1);
  assert.equal(s.questionCount, 2);
});

// ------------------------------------------------------------------ 입장

test('입장 오류 코드: NO_GAME, BAD_CODE, NAME_INVALID, NAME_TAKEN', () => {
  const ctx = setup();
  const { game } = ctx;
  assert.equal(game.join({ code: '0000', nickname: 'a' }).error, 'NO_GAME');
  game.create(ctx.quiz);
  const wrong = game.code === '0000' ? '0001' : '0000';
  assert.equal(game.join({ code: wrong, nickname: 'a' }).error, 'BAD_CODE');
  assert.equal(game.join({ code: game.code, nickname: '   ' }).error, 'NAME_INVALID');
  assert.equal(game.join({ code: game.code, nickname: '가'.repeat(13) }).error, 'NAME_INVALID');
  assert.equal(game.join({ code: game.code, nickname: 42 }).error, 'NAME_INVALID');
  join(game, 'Alice');
  assert.equal(game.join({ code: game.code, nickname: ' alice ' }).error, 'NAME_TAKEN');
  assert.equal(join(game, '가'.repeat(12)).nickname, '가'.repeat(12));
});

test('닉네임 정리: trim, 제어문자 제거, 1~12자', () => {
  assert.equal(sanitizeNickname('  철수\u0000\u0007\n '), '철수');
  assert.equal(sanitizeNickname('a\u200Bb\u202Ec'), 'abc');
  assert.equal(sanitizeNickname('<script>'), '<script>'); // 문자열 그대로 둔다. 출력 쪽에서 textContent로만 넣는다.
  assert.equal(sanitizeNickname(''), null);
  assert.equal(sanitizeNickname('\u0000\u0001'), null);
  assert.equal(sanitizeNickname('1234567890123'), null);
  assert.equal(sanitizeNickname(undefined), null);
});

test('입장: 100명까지, 그 다음은 ROOM_FULL', () => {
  const ctx = setup();
  ctx.game.create(ctx.quiz);
  for (let i = 0; i < 100; i++) join(ctx.game, `p${i}`);
  assert.equal(ctx.game.join({ code: ctx.game.code, nickname: 'late' }).error, 'ROOM_FULL');
});

test('강퇴: 목록에서 빠지고 같은 토큰으로는 KICKED', () => {
  const ctx = setup();
  const { game } = ctx;
  game.create(ctx.quiz);
  const a = join(game, '철수');
  join(game, '영희');
  assert.deepEqual(game.kick(a.playerId), { ok: true });
  assert.ok(ctx.events.some((e) => e.name === 'kicked' && e.payload === a.playerId));
  assert.deepEqual(game.playerList().map((p) => p.nickname), ['영희']);
  assert.equal(game.join({ code: game.code, nickname: '철수', playerToken: a.playerToken }).error, 'KICKED');
  assert.equal(game.kick('nope').ok, false);
});

test('진행 중 입장: 0점으로 들어오고 열린 문제는 못 풀며 다음 문제부터 답한다', () => {
  const ctx = setup({ questions: 2 });
  const { game, clock } = ctx;
  game.create(ctx.quiz);
  const a = join(game, '철수');
  openFirst(ctx);
  const late = join(game, '지각생');
  const s = game.stateFor(asPlayer(late.playerId));
  assert.equal(s.me.score, 0);
  assert.equal(s.me.canAnswer, false);
  assert.equal(game.answer(late.playerId, { questionIndex: 0, choiceId: 'q0a' }).error, 'NOT_OPEN');
  // 지각생은 전원 답변 판정에서 빠진다.
  assert.deepEqual(game.progress(), { answered: 0, total: 1 });
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  assert.equal(game.phase, 'reveal');
  game.next(); game.next(); clock.advance(3000);
  assert.equal(game.stateFor(asPlayer(late.playerId)).me.canAnswer, true);
  assert.deepEqual(game.answer(late.playerId, { questionIndex: 1, choiceId: 'q1a' }), { ok: true });
});

// ------------------------------------------------------------------ 답변·점수

test('답변 오류 코드: NOT_JOINED, NOT_OPEN, BAD_CHOICE, ALREADY_ANSWERED', () => {
  const ctx = setup({ questions: 2 });
  const { game, clock } = ctx;
  game.create(ctx.quiz);
  const a = join(game, '철수');
  join(game, '영희');
  assert.equal(game.answer('nobody', { questionIndex: 0, choiceId: 'q0a' }).error, 'NOT_JOINED');
  assert.equal(game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' }).error, 'NOT_OPEN'); // lobby
  game.next();
  assert.equal(game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' }).error, 'NOT_OPEN'); // intro
  clock.advance(3000);
  assert.equal(game.answer(a.playerId, { questionIndex: 1, choiceId: 'q1a' }).error, 'NOT_OPEN'); // 다른 문제
  assert.equal(game.answer(a.playerId, { questionIndex: '0', choiceId: 'q0a' }).error, 'NOT_OPEN');
  assert.equal(game.answer(a.playerId, { questionIndex: 0, choiceId: 'q1a' }).error, 'BAD_CHOICE');
  assert.equal(game.answer(a.playerId, { questionIndex: 0, choiceId: null }).error, 'BAD_CHOICE');
  assert.equal(game.answer(a.playerId, { questionIndex: 0 }).error, 'BAD_CHOICE');
  assert.deepEqual(game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0b' }), { ok: true });
  // 첫 제출이 확정이다.
  assert.equal(game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' }).error, 'ALREADY_ANSWERED');
  clock.advance(10000);
  assert.equal(game.phase, 'reveal');
  assert.equal(game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' }).error, 'NOT_OPEN'); // 마감 후
  assert.equal(game.players.get(a.playerId).score, 0);
});

test('점수는 서버 시계로만 계산하고 클라이언트가 보낸 시간·점수는 무시한다', () => {
  const ctx = setup({ questions: 1, timeLimitSec: 20 });
  const { game, clock } = ctx;
  game.create(ctx.quiz);
  const fast = join(game, '빠름');
  const slow = join(game, '느림');
  const wrong = join(game, '오답');
  const silent = join(game, '무응답');
  openFirst(ctx);
  game.answer(fast.playerId, { questionIndex: 0, choiceId: 'q0a' }); // 0ms
  clock.advance(5000);
  game.answer(slow.playerId, { questionIndex: 0, choiceId: 'q0a', elapsedMs: 0, score: 99999, gained: 99999 });
  clock.advance(1000);
  game.answer(wrong.playerId, { questionIndex: 0, choiceId: 'q0b' });
  assert.equal(game.phase, 'open'); // 무응답이 접속 중이라 아직 열려 있다
  assert.deepEqual(game.progress(), { answered: 3, total: 4 });
  clock.advance(14000);
  assert.equal(game.phase, 'reveal');

  const score = (r) => game.players.get(r.playerId).score;
  assert.equal(score(fast), 1000);
  assert.equal(score(slow), 875);
  assert.equal(score(wrong), 0);
  assert.equal(score(silent), 0);

  const reveal = game.stateFor(host);
  assert.equal(reveal.correctChoiceId, 'q0a');
  assert.deepEqual(reveal.counts, { q0a: 2, q0b: 1, q0c: 0 });
  assert.deepEqual(game.stateFor(asPlayer(slow.playerId)).me, {
    playerId: slow.playerId, nickname: '느림', score: 875, choiceId: 'q0a', correct: true, gained: 875, rank: 2, canAnswer: true,
  });
  assert.deepEqual(game.stateFor(asPlayer(silent.playerId)).me, {
    playerId: silent.playerId, nickname: '무응답', score: 0, choiceId: null, correct: false, gained: 0, rank: 4, canAnswer: true,
  });
});

test('마감 시각 정각까지는 받고 500점, 그 뒤는 NOT_OPEN', () => {
  const ctx = setup({ questions: 1, timeLimitSec: 5 });
  const { game, clock } = ctx;
  game.create(ctx.quiz);
  const a = join(game, '철수');
  join(game, '영희');
  openFirst(ctx);
  clock.t += 5000; // 타이머가 돌기 전, 마감 시각과 같은 순간에 도착한 답
  assert.deepEqual(game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' }), { ok: true });
  clock.advance(0);
  assert.equal(game.phase, 'reveal');
  assert.equal(game.players.get(a.playerId).score, 500);
});

test('순위표: 전원 포함, 공동 순위 없음, gained와 rankDelta', () => {
  const ctx = setup({ questions: 2, timeLimitSec: 10 });
  const { game, clock } = ctx;
  game.create(ctx.quiz);
  const a = join(game, 'A');
  const b = join(game, 'B');
  const c = join(game, 'C');
  openFirst(ctx);
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' }); // 1000
  clock.advance(2000);
  game.answer(b.playerId, { questionIndex: 0, choiceId: 'q0a' }); // 900
  game.answer(c.playerId, { questionIndex: 0, choiceId: 'q0b' }); // 0
  game.next();
  let board = game.stateFor(host).ranking;
  assert.deepEqual(board.map((r) => [r.rank, r.nickname, r.score, r.gained, r.rankDelta]), [
    [1, 'A', 1000, 1000, 0], [2, 'B', 900, 900, 0], [3, 'C', 0, 0, 0],
  ]);
  assert.equal(game.stateFor(asPlayer(c.playerId)).me.rank, 3);

  game.next(); clock.advance(3000);
  game.answer(c.playerId, { questionIndex: 1, choiceId: 'q1a' }); // 1000
  game.answer(b.playerId, { questionIndex: 1, choiceId: 'q1a' }); // 1000 -> 1900
  game.answer(a.playerId, { questionIndex: 1, choiceId: 'q1c' }); // 0 -> 1000
  game.next();
  board = game.stateFor(host).ranking;
  // A와 C는 1000점 동점, 정답 수도 1로 같고, 정답 누적 시간도 0으로 같아 입장 순(A 먼저)으로 갈린다.
  assert.deepEqual(board.map((r) => [r.rank, r.nickname, r.score, r.gained, r.rankDelta]), [
    [1, 'B', 1900, 1000, 1], [2, 'A', 1000, 0, -1], [3, 'C', 1000, 1000, 0],
  ]);

  game.next(); // podium step 0
  assert.deepEqual(game.stateFor(host).revealed, []);
  game.next();
  assert.deepEqual(game.stateFor(asPlayer(a.playerId)).revealed, [{ rank: 3, nickname: 'C', score: 1000 }]);
  game.next();
  assert.deepEqual(game.stateFor(host).revealed.map((r) => r.rank), [2, 3]);
  game.next();
  assert.deepEqual(game.stateFor(host).revealed.map((r) => r.nickname), ['B', 'A', 'C']);
  game.next();
  const final = game.stateFor(asPlayer(a.playerId));
  assert.deepEqual(final.ranking.map((r) => [r.rank, r.nickname, r.score, r.correctCount, r.correctTimeMs]), [
    [1, 'B', 1900, 2, 2000], [2, 'A', 1000, 1, 0], [3, 'C', 1000, 1, 0],
  ]);
  assert.equal(final.me.rank, 2);
});

test('접속이 끊긴 사람은 전원 답변 판정에서 기다리지 않는다', () => {
  const ctx = setup({ questions: 1 });
  const { game } = ctx;
  game.create(ctx.quiz);
  const a = join(game, 'A');
  const b = join(game, 'B');
  openFirst(ctx);
  game.setConnected(b.playerId, false);
  assert.deepEqual(game.progress(), { answered: 0, total: 1 });
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  assert.equal(game.phase, 'reveal');
});

// ------------------------------------------------------------------ 재접속

test('재접속: 토큰이 있으면 닉네임과 무관하게 같은 참가자로 복구(점수·답변 상태 유지)', () => {
  const ctx = setup({ questions: 2 });
  const { game, clock } = ctx;
  game.create(ctx.quiz);
  const a = join(game, '철수');
  join(game, '영희');
  openFirst(ctx);
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  game.setConnected(a.playerId, false);
  assert.equal(game.playerList().find((p) => p.playerId === a.playerId).connected, false);

  const back = game.join({ code: game.code, nickname: '다른이름', playerToken: a.playerToken });
  assert.equal(back.ok, true);
  assert.equal(back.playerId, a.playerId);
  assert.equal(back.playerToken, a.playerToken);
  assert.equal(back.nickname, '철수');
  assert.equal(game.players.size, 2);
  const s = game.stateFor(asPlayer(a.playerId));
  assert.equal(s.phase, 'open');
  assert.equal(s.me.answeredChoiceId, 'q0a');
  assert.equal(game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0b' }).error, 'ALREADY_ANSWERED');

  clock.advance(10000);
  assert.equal(game.stateFor(asPlayer(a.playerId)).me.score, 1000);
  // 모르는 토큰은 무시하고 새 참가자로 본다(닉네임 규칙 적용).
  assert.equal(game.join({ code: game.code, nickname: '철수', playerToken: 'unknown-token' }).error, 'NAME_TAKEN');
});

// ------------------------------------------------------------------ 정답 비노출

test('정답 비노출: reveal 전에는 어떤 역할의 state에도 정답 정보가 없다', () => {
  const ctx = setup({ questions: 2 });
  const { game, clock } = ctx;
  game.create(ctx.quiz);
  const a = join(game, '철수');
  const b = join(game, '영희');
  const views = () => [host, asPlayer(a.playerId), asPlayer(b.playerId), asPlayer(null), {}];
  const secretKeys = ['correctChoiceId', 'counts', 'answerChoiceId', 'answerIndex', 'correct', 'gained'];

  const assertClean = (label) => {
    for (const view of views()) {
      const state = JSON.parse(JSON.stringify(game.stateFor(view)));
      assert.equal(findKey(state, secretKeys), null, `${label} ${view.role || 'none'}: 정답 필드 노출`);
    }
  };

  assertClean('lobby');
  game.next();
  assertClean('intro');
  // intro에는 문제 본문도 없다.
  assert.equal(findKey(game.stateFor(host), ['question']), null);
  clock.advance(3000);
  assertClean('open');
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  assertClean('open(일부 답변)');

  // 보기는 저장 순서 그대로이고 보기 객체에는 id, text, imageUrl만 있다.
  const open = game.stateFor(asPlayer(b.playerId));
  assert.deepEqual(Object.keys(open.question).sort(), ['body', 'choices']);
  for (const c of open.question.choices) assert.deepEqual(Object.keys(c).sort(), ['id', 'imageUrl', 'text']);
  // 다른 사람이 무엇을 골랐는지도 없다.
  assert.equal(open.me.answeredChoiceId, null);
  assert.deepEqual(game.stateFor(host).progress, { answered: 1, total: 2 });

  game.answer(b.playerId, { questionIndex: 0, choiceId: 'q0b' });
  assert.equal(game.phase, 'reveal');
  assert.equal(game.stateFor(host).correctChoiceId, 'q0a');
  // 다음 문제의 intro/open에서도 다시 깨끗해야 한다.
  game.next(); game.next();
  assertClean('intro 2');
  clock.advance(3000);
  assertClean('open 2');
});

test('입장하지 않은 참가자 소켓에는 공통 필드만 간다', () => {
  const ctx = setup({ questions: 1 });
  const { game } = ctx;
  game.create(ctx.quiz);
  join(game, '철수');
  openFirst(ctx);
  assert.deepEqual(Object.keys(game.stateFor(asPlayer(null))).sort(),
    ['phase', 'playerCount', 'questionCount', 'questionIndex', 'title']);
});

test('podium은 공개된 순위만 내려보낸다', () => {
  const ctx = setup({ questions: 1 });
  const { game } = ctx;
  game.create(ctx.quiz);
  const ids = ['A', 'B', 'C', 'D'].map((n) => join(game, n));
  openFirst(ctx);
  ids.forEach((p) => game.answer(p.playerId, { questionIndex: 0, choiceId: 'q0b' }));
  game.next(); game.next();
  assert.equal(game.phase, 'podium');
  const s = game.stateFor(asPlayer(ids[0].playerId));
  assert.deepEqual(s.revealed, []);
  assert.equal(findKey(s, ['ranking', 'rank']), null);
});

test('podium·final: 토큰 없는 신규 입장은 GAME_ENDED, 기존 참가자의 토큰 재입장은 된다', () => {
  const ctx = setup({ questions: 1 });
  const { game, events } = ctx;
  game.create(ctx.quiz);
  const a = join(game, '철수');
  const b = join(game, '영희');
  const kicked = join(game, '장난');
  openFirst(ctx);
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  game.answer(b.playerId, { questionIndex: 0, choiceId: 'q0b' });
  game.kick(kicked.playerId);
  assert.equal(game.phase, 'reveal');
  // 순위표까지는 지금처럼 늦은 입장을 받는다.
  game.next();
  assert.equal(game.phase, 'leaderboard');
  const late = join(game, '지각생');

  const phases = [];
  for (let i = 0; i < 5; i++) {
    game.next();
    phases.push(`${game.phase}${game.phase === 'podium' ? game.podiumStep : ''}`);
    events.length = 0;
    assert.deepEqual(game.join({ code: game.code, nickname: '새사람' }), { ok: false, error: 'GAME_ENDED' });
    // 모르는 토큰(다른 게임의 것)도 신규 입장이다.
    assert.deepEqual(game.join({ code: game.code, nickname: '새사람', playerToken: 'unknown-token' }), { ok: false, error: 'GAME_ENDED' });
    // 닉네임이 잘못됐거나 이미 있어도 이유는 GAME_ENDED 하나로 알린다.
    assert.deepEqual(game.join({ code: game.code, nickname: '' }), { ok: false, error: 'GAME_ENDED' });
    assert.deepEqual(game.join({ code: game.code, nickname: '철수' }), { ok: false, error: 'GAME_ENDED' });
    assert.equal(game.players.size, 3);
    assert.deepEqual(events, [], '거절된 입장은 아무 이벤트도 내지 않는다');
    // 코드가 틀리면 BAD_CODE, 강퇴된 토큰은 KICKED가 먼저다.
    assert.deepEqual(game.join({ code: 'xxxx', nickname: '새사람' }), { ok: false, error: 'BAD_CODE' });
    assert.deepEqual(game.join({ code: game.code, nickname: '장난', playerToken: kicked.playerToken }), { ok: false, error: 'KICKED' });
    // 기존 참가자는 토큰으로 돌아온다(닉네임이 없어도).
    game.setConnected(a.playerId, false);
    const back = game.join({ code: game.code, playerToken: a.playerToken });
    assert.deepEqual([back.ok, back.resumed, back.playerId], [true, true, a.playerId]);
    assert.equal(game.join({ code: game.code, nickname: '아무거나', playerToken: late.playerToken }).playerId, late.playerId);
  }
  assert.deepEqual(phases, ['podium0', 'podium1', 'podium2', 'podium3', 'final']);
  assert.deepEqual(game.stateFor(host).ranking.map((r) => [r.rank, r.nickname, r.score]), [[1, '철수', 1000], [2, '영희', 0], [3, '지각생', 0]]);
});

test('podium·final 입장 차단은 재시작(스냅샷 복구) 뒤에도 같다', async () => {
  const ctx = setup({ questions: 1 });
  ctx.game.create(ctx.quiz);
  const a = join(ctx.game, '철수');
  openFirst(ctx);
  ctx.game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  for (let i = 0; i < 6; i++) ctx.game.next();
  assert.equal(ctx.game.phase, 'final');
  await ctx.game.flush();
  const next = reboot(ctx);
  assert.equal(await next.game.restoreFromStore(), true);
  assert.equal(next.game.phase, 'final');
  assert.deepEqual(next.game.join({ code: next.game.code, nickname: '새사람' }), { ok: false, error: 'GAME_ENDED' });
  assert.equal(next.game.join({ code: next.game.code, playerToken: a.playerToken }).resumed, true);
});

// ------------------------------------------------------------------ 스냅샷

function reboot(ctx) {
  const clock = new FakeClock(ctx.clock.t + 5000);
  const game = new Game({ store: ctx.store, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  return { ...ctx, clock, game };
}

test('스냅샷: 안정 단계는 그대로 복구되고 참가자는 미접속 상태로 돌아온다', async () => {
  const ctx = setup({ questions: 2 });
  const { game } = ctx;
  game.create(ctx.quiz);
  const a = join(game, '철수');
  const b = join(game, '영희');
  openFirst(ctx);
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  game.answer(b.playerId, { questionIndex: 0, choiceId: 'q0c' });
  assert.equal(game.phase, 'reveal');
  await game.flush();

  const next = reboot(ctx);
  assert.equal(await next.game.restoreFromStore(), true);
  assert.equal(next.game.phase, 'reveal');
  assert.equal(next.game.code, game.code);
  const reveal = next.game.stateFor(host);
  assert.deepEqual(reveal.counts, { q0a: 1, q0b: 0, q0c: 1 });
  assert.deepEqual(next.game.playerList().map((p) => p.connected), [false, false]);

  const back = next.game.join({ code: game.code, nickname: 'x', playerToken: a.playerToken });
  assert.equal(back.playerId, a.playerId);
  const me = next.game.stateFor(asPlayer(a.playerId)).me;
  assert.equal(me.score, 1000);
  assert.equal(me.correct, true);
  assert.equal(me.rank, 1);
  // 복구 후에도 이어서 진행된다.
  assert.deepEqual(next.game.next(), { ok: true, phase: 'leaderboard' });
});

test('스냅샷: open 중 재시작이면 그 문제의 답을 버리고 직전 안정 단계로 돌아간다', async () => {
  const ctx = setup({ questions: 3 });
  const { game, clock } = ctx;
  game.create(ctx.quiz);
  const a = join(game, '철수');
  join(game, '영희');
  // 첫 문제 open 중 재시작 -> lobby
  openFirst(ctx);
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  await game.flush();
  let next = reboot(ctx);
  assert.equal(await next.game.restoreFromStore(), true);
  assert.equal(next.game.phase, 'lobby');
  assert.equal(next.game.questionIndex, -1);
  assert.equal(next.game.players.size, 2);
  assert.equal(next.game.players.get(a.playerId).score, 0);

  // 첫 문제를 끝내고 둘째 문제 intro/open 중 재시작 -> 첫 문제 leaderboard
  clock.advance(10000);
  game.next(); game.next();
  assert.equal(game.phase, 'intro');
  await game.flush();
  next = reboot(ctx);
  await next.game.restoreFromStore();
  assert.equal(next.game.phase, 'leaderboard');
  assert.equal(next.game.questionIndex, 0);

  clock.advance(3000);
  const late = join(game, '지각생'); // open 중 입장도 스냅샷에 남는다
  game.answer(a.playerId, { questionIndex: 1, choiceId: 'q1a' });
  await game.flush();
  next = reboot(ctx);
  await next.game.restoreFromStore();
  assert.equal(next.game.phase, 'leaderboard');
  assert.equal(next.game.questionIndex, 0);
  assert.ok(next.game.players.has(late.playerId));
  const board = next.game.stateFor(host).ranking;
  assert.deepEqual(board.map((r) => [r.nickname, r.score, r.gained]), [['철수', 1000, 1000], ['영희', 0, 0], ['지각생', 0, 0]]);
  // 같은 문제를 다시 낸다.
  assert.deepEqual(next.game.next(), { ok: true, phase: 'intro' });
  assert.equal(next.game.questionIndex, 1);
});

test('스냅샷: 게임을 끝내면 지워지고, 너무 오래됐거나 깨진 스냅샷은 버린다', async () => {
  const ctx = setup();
  const { game, store } = ctx;
  game.create(ctx.quiz);
  join(game, '철수');
  await game.flush();
  const saved = await store.loadSnapshot();
  assert.equal(saved.phase, 'lobby');

  const stale = new Game({ store, now: () => saved.savedAt + 7 * 60 * 60 * 1000 });
  assert.equal(stale.restore(saved), false);
  assert.equal(stale.phase, 'idle');
  for (const broken of [null, {}, { version: 1 }, { ...saved, phase: 'open' }, { ...saved, quiz: null }, { ...saved, questionIndex: 9 }]) {
    assert.equal(new Game({ now: () => saved.savedAt }).restore(broken), false);
  }

  game.end();
  await game.flush();
  assert.equal(await store.loadSnapshot(), null);
});

test('스냅샷: 저장소가 스냅샷을 읽다 실패해도 예외를 던지지 않고 경고 후 게임 없이 시작한다', async () => {
  const warnings = [];
  const log = { log() {}, warn: (...args) => warnings.push(args.join(' ')), error() {} };
  const store = createMemoryStore();
  store.loadSnapshot = async () => { throw new SyntaxError('Unexpected end of JSON input'); };
  const game = new Game({ store, log });
  assert.equal(await game.restoreFromStore(), false);
  assert.equal(game.phase, 'idle');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /스냅샷을 읽지 못해 버리고 게임 없이 시작합니다: Unexpected end of JSON input/);
  // 그 뒤 새 게임을 만들고 저장하는 데 지장이 없다.
  assert.equal(game.create(sampleQuiz(1)).ok, true);
  await game.flush();
});

// ------------------------------------------------------------------ 강퇴 닉네임

test('강퇴된 닉네임(대소문자 무시)은 토큰 없이도 다시 못 들어오고, 다른 닉네임은 들어온다', async () => {
  const ctx = setup();
  const { game, store } = ctx;
  game.create(ctx.quiz);
  const bad = join(game, 'Troll');
  const other = join(game, '철수');
  assert.deepEqual(game.kick(bad.playerId), { ok: true });

  for (const nickname of ['Troll', 'troll', 'TROLL', '  tRoLl  ', 'Ｔｒｏｌｌ']) {
    assert.deepEqual(game.join({ code: game.code, nickname }), { ok: false, error: 'KICKED' }, nickname);
  }
  assert.deepEqual(game.join({ code: game.code, nickname: 'Troll', playerToken: bad.playerToken }), { ok: false, error: 'KICKED' });
  assert.equal(game.players.size, 1);
  // 강퇴되지 않은 사람의 토큰 복구와 다른 닉네임 입장은 그대로 된다.
  assert.equal(game.join({ code: game.code, nickname: 'troll', playerToken: other.playerToken }).playerId, other.playerId);
  join(game, 'Troll2');

  // 재시작 후에도 유지된다.
  await game.flush();
  const next = new Game({ store, now: ctx.clock.now, setTimer: ctx.clock.setTimer, clearTimer: ctx.clock.clearTimer });
  assert.equal(await next.restoreFromStore(), true);
  assert.deepEqual(next.join({ code: next.code, nickname: 'troll' }), { ok: false, error: 'KICKED' });

  // 새 게임에서는 풀린다("해당 게임 동안"만 막는다).
  game.create(ctx.quiz);
  join(game, 'Troll');
});

// ------------------------------------------------------------------ playerCount 갱신

test('로비 밖 입장·강퇴: 전원에게 state를 다시 보내며 remainingMs·답 상태·정답 비노출이 유지된다', () => {
  const ctx = setup({ questions: 2, timeLimitSec: 10 });
  const { game, clock, events } = ctx;
  game.create(ctx.quiz);
  const a = join(game, '철수');
  const b = join(game, '영희');
  const broadcasts = () => events.filter((e) => e.name === 'broadcast').length;

  // intro 중 입장
  game.next();
  clock.advance(1000);
  let n = broadcasts();
  const c = join(game, '민수');
  assert.equal(broadcasts(), n + 1);
  assert.equal(game.stateFor(asPlayer(a.playerId)).playerCount, 3);
  assert.equal(game.stateFor(host).remainingMs, 2000);
  clock.advance(2000);
  assert.equal(game.phase, 'open');

  // open 중 입장: 다시 보낸 state의 남은 시간은 그 시점 기준이고 이미 낸 답은 그대로다.
  clock.advance(4000);
  assert.deepEqual(game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0b' }), { ok: true });
  n = broadcasts();
  const late = join(game, '지각생');
  assert.equal(broadcasts(), n + 1);
  assert.equal(game.phase, 'open');
  for (const view of [host, asPlayer(a.playerId), asPlayer(b.playerId), asPlayer(late.playerId), asPlayer(null)]) {
    const s = game.stateFor(view);
    assert.equal(s.phase, 'open');
    assert.equal(s.playerCount, 4);
    assert.equal(findKey(s, ['correctChoiceId', 'counts', 'answerChoiceId', 'correct', 'gained']), null);
  }
  const sa = game.stateFor(asPlayer(a.playerId));
  assert.equal(sa.remainingMs, 6000);
  assert.equal(sa.durationMs, 10000);
  assert.equal(sa.me.answeredChoiceId, 'q0b');
  assert.equal(game.stateFor(asPlayer(b.playerId)).me.answeredChoiceId, null);
  assert.deepEqual(game.stateFor(host).progress, { answered: 1, total: 3 });
  // 재전송 뒤에도 답 제출·중복 판정이 그대로 동작한다.
  assert.deepEqual(game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' }), { ok: false, error: 'ALREADY_ANSWERED' });
  assert.deepEqual(game.answer(b.playerId, { questionIndex: 0, choiceId: 'q0a' }), { ok: true });

  // open 중 강퇴(전원 답변이 되지 않는 경우): state 1번, 단계 유지
  n = broadcasts();
  game.kick(late.playerId);
  assert.equal(broadcasts(), n + 1);
  assert.equal(game.phase, 'open');
  assert.equal(game.stateFor(asPlayer(a.playerId)).playerCount, 3);

  // open 중 강퇴로 전원 답변이 되면 reveal state 1번만 나간다.
  n = broadcasts();
  game.kick(c.playerId);
  assert.equal(game.phase, 'reveal');
  assert.equal(broadcasts(), n + 1);
  assert.equal(game.stateFor(host).playerCount, 2);
  // 답은 깨지지 않았다: 영희만 정답(10초 중 4초에 답해 800점)
  assert.deepEqual(game.stateFor(host).counts, { q0a: 1, q0b: 1, q0c: 0 });
  assert.equal(game.players.get(b.playerId).score, 800);
  assert.equal(game.players.get(a.playerId).score, 0);

  // reveal·leaderboard 중 입장도 전원에게 간다.
  n = broadcasts();
  join(game, '늦깎이');
  assert.equal(broadcasts(), n + 1);
  assert.equal(game.stateFor(asPlayer(a.playerId)).playerCount, 3);
  // 끊김은 playerCount(입장 인원)를 바꾸지 않으므로 state를 다시 보내지 않는다.
  n = broadcasts();
  game.setConnected(a.playerId, false);
  assert.equal(broadcasts(), n);
  assert.equal(game.stateFor(host).playerCount, 3);
});

// ------------------------------------------------------------------ reveal의 canAnswer

test('reveal의 me.canAnswer: 늦은 입장자는 false, 자격이 있던 미응답자는 true', async () => {
  const ctx = setup({ questions: 2 });
  const { game, clock, store } = ctx;
  game.create(ctx.quiz);
  const a = join(game, '철수');
  const silent = join(game, '무응답');
  openFirst(ctx);
  const late = join(game, '지각생');
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  clock.advance(10000);
  assert.equal(game.phase, 'reveal');
  const afterReveal = join(game, '더지각생');

  const me = (r, g = game) => g.stateFor(asPlayer(r.playerId)).me;
  assert.equal(me(a).canAnswer, true);
  assert.deepEqual([me(silent).canAnswer, me(silent).choiceId], [true, null]);
  assert.deepEqual([me(late).canAnswer, me(late).choiceId, me(late).gained], [false, null, 0]);
  assert.equal(me(afterReveal).canAnswer, false);

  // 재시작해도 구분이 유지된다.
  await game.flush();
  const next = new Game({ store, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  assert.equal(await next.restoreFromStore(), true);
  assert.equal(next.phase, 'reveal');
  assert.equal(me(silent, next).canAnswer, true);
  assert.equal(me(late, next).canAnswer, false);

  // 다음 문제에서는 모두 자격이 있다.
  game.next(); game.next();
  clock.advance(3000);
  clock.advance(10000);
  assert.equal(game.phase, 'reveal');
  assert.equal(me(late).canAnswer, true);
  assert.equal(me(afterReveal).canAnswer, true);
});

// ------------------------------------------------------------------ 시간 초과 자동 공개

const TIMEOUT_SCENARIOS = {
  '아무도 답하지 않음': () => {},
  '일부만 답변': ({ game, clock, p }) => {
    clock.advance(1200);
    game.answer(p[0].playerId, { questionIndex: game.questionIndex, choiceId: `q${game.questionIndex}a` });
    clock.advance(900);
    game.answer(p[1].playerId, { questionIndex: game.questionIndex, choiceId: `q${game.questionIndex}b` });
  },
  '답한 뒤 끊김': ({ game, clock, p }) => {
    clock.advance(500);
    game.answer(p[0].playerId, { questionIndex: game.questionIndex, choiceId: `q${game.questionIndex}a` });
    clock.advance(500);
    game.setConnected(p[0].playerId, false);
  },
  '답하지 않고 끊겼다가 토큰으로 재접속': ({ game, clock, p }) => {
    clock.advance(700);
    game.setConnected(p[1].playerId, false);
    clock.advance(700);
    assert.equal(game.join({ code: game.code, nickname: '', playerToken: p[1].playerToken }).resumed, true);
  },
  '답한 사람이 끊겼다가 재접속해 다시 답 시도': ({ game, clock, p }) => {
    const qi = game.questionIndex;
    game.answer(p[0].playerId, { questionIndex: qi, choiceId: `q${qi}a` });
    game.setConnected(p[0].playerId, false);
    clock.advance(1500);
    game.join({ code: game.code, nickname: 'x', playerToken: p[0].playerToken });
    assert.equal(game.answer(p[0].playerId, { questionIndex: qi, choiceId: `q${qi}b` }).error, 'ALREADY_ANSWERED');
  },
  '늦은 입장': ({ game, clock, p }) => {
    clock.advance(1000);
    game.answer(p[0].playerId, { questionIndex: game.questionIndex, choiceId: `q${game.questionIndex}a` });
    clock.advance(1000);
    const late = join(game, `지각${game.questionIndex}`);
    assert.equal(game.answer(late.playerId, { questionIndex: game.questionIndex, choiceId: `q${game.questionIndex}a` }).error, 'NOT_OPEN');
  },
  '일부 답변 + 미응답자 강퇴(남은 미응답자 있음)': ({ game, clock, p }) => {
    clock.advance(300);
    game.answer(p[0].playerId, { questionIndex: game.questionIndex, choiceId: `q${game.questionIndex}c` });
    const extra = join(game, `임시${game.questionIndex}`); // 늦은 입장자
    clock.advance(300);
    game.kick(extra.playerId);
  },
  '전원이 끊김': ({ game, clock, p }) => {
    clock.advance(400);
    for (const x of p) game.setConnected(x.playerId, false);
  },
  '끊김·재접속 반복과 state 조회·저장 반복': ({ game, clock, p }) => {
    for (let i = 0; i < 20; i++) {
      clock.advance(100);
      game.setConnected(p[i % 3].playerId, false);
      game.stateFor(host);
      game.stateFor(asPlayer(p[i % 3].playerId));
      game.emit('broadcast');
      game._persist();
      game.join({ code: game.code, nickname: '', playerToken: p[i % 3].playerToken });
    }
    game.answer(p[2].playerId, { questionIndex: game.questionIndex, choiceId: `q${game.questionIndex}a` });
  },
  '마감 직전(정각) 답변': ({ game, clock, p }) => {
    clock.advance(game.round.durationMs - 1);
    game.answer(p[0].playerId, { questionIndex: game.questionIndex, choiceId: `q${game.questionIndex}a` });
  },
};

test('시간 초과: 여러 조합에서 마감 시각 정각에 reveal로 넘어가고 타이머가 남지 않는다', async () => {
  const names = Object.keys(TIMEOUT_SCENARIOS);
  for (const timeLimitSec of [5, 8, 20]) {
    // 스냅샷 저장이 느리거나 실패해도 전환은 영향을 받지 않아야 한다.
    for (const storeMode of ['memory', 'slow', 'failing', 'none']) {
      const inner = createMemoryStore();
      const store = {
        memory: inner,
        none: null,
        // 전환이 끝난 뒤에야 저장이 끝난다(같은 틱 안에서는 절대 끝나지 않는다).
        slow: { ...inner, saveSnapshot: (snap) => new Promise((resolve) => { setImmediate(() => inner.saveSnapshot(snap).then(resolve)); }) },
        failing: { ...inner, saveSnapshot: async () => { throw new Error('테스트용 저장 실패'); } },
      }[storeMode];
      const clock = new FakeClock();
      const logs = [];
      const log = { log() {}, warn: (...x) => logs.push(['warn', ...x]), error: (...x) => logs.push(['error', ...x]) };
      const game = new Game({ store, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log });
      game.create(sampleQuiz(names.length, timeLimitSec));
      const p = ['철수', '영희', '민수'].map((n) => join(game, n));
      const ctx = { game, clock, p };

      for (const [qi, name] of names.entries()) {
        const label = `${timeLimitSec}초 / ${storeMode} / ${name}`;
        // 직전 문제에서 끊긴 사람은 다시 붙인다.
        for (const x of p) game.setConnected(x.playerId, true);
        assert.deepEqual(game.next(), { ok: true, phase: 'intro' }, label);
        clock.advance(3000);
        assert.equal(game.phase, 'open', label);
        assert.equal(game.questionIndex, qi, label);
        const deadline = clock.t + timeLimitSec * 1000;

        TIMEOUT_SCENARIOS[name](ctx);
        assert.equal(game.phase, 'open', `${label}: 마감 전에 넘어갔다`);
        assert.ok(clock.t < deadline, label);

        clock.advance(deadline - clock.t - 1);
        assert.equal(game.phase, 'open', `${label}: 마감 1ms 전`);
        assert.equal(game.stateFor(host).remainingMs, 1, label);
        clock.advance(1);
        assert.equal(game.phase, 'reveal', `${label}: 마감 시각에 reveal로 넘어가지 않았다`);
        assert.equal(game.stateFor(host).correctChoiceId, `q${qi}a`, label);
        assert.equal(clock.timers.length, 0, `${label}: 타이머가 남았다`);
        // 한참 지나도 다시 전환되거나 타이머가 살아나지 않는다.
        clock.advance(60000);
        assert.equal(game.phase, 'reveal', label);
        assert.deepEqual(game.next(), { ok: true, phase: 'leaderboard' }, label);
      }
      // 정상 경로에서는 감시 타이머가 개입하지 않는다.
      assert.deepEqual(logs.filter((l) => l[0] === 'warn'), [], `${timeLimitSec}초 / ${storeMode}`);
      if (storeMode !== 'failing') assert.deepEqual(logs, [], `${timeLimitSec}초 / ${storeMode}`);
      await game.flush();
    }
  }
});

test('마감 감시: 전환 타이머가 사라져도 감시 타이머가 open -> reveal, intro -> open을 대신 넘긴다', () => {
  const clock = new FakeClock();
  const logs = [];
  const log = { log() {}, warn: (...x) => logs.push(['warn', ...x]), error: (...x) => logs.push(['error', ...x]) };
  const game = new Game({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log });
  game.create(sampleQuiz(2, 8));
  const a = join(game, '철수');
  join(game, '영희');

  // intro 타이머 유실
  game.next();
  clock.clearTimer(game._timer);
  clock.advance(3000 + 999);
  assert.equal(game.phase, 'intro');
  clock.advance(1001);
  assert.equal(game.phase, 'open');

  // open 타이머 유실: 마감 + 감시 간격(1초) 뒤, 늦어도 2초 안에 넘어간다.
  const openedAt = game.round.openedAt;
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  clock.clearTimer(game._timer);
  clock.advance(openedAt + 8000 + 999 - clock.t);
  assert.equal(game.phase, 'open');
  clock.advance(1001);
  assert.equal(game.phase, 'reveal');
  // 답은 받은 시각(열린 지 1초 뒤) 기준으로 채점된다: round(500 + 500 * 7/8)
  assert.equal(game.players.get(a.playerId).score, 938);
  assert.equal(clock.timers.length, 0);
  assert.equal(logs.filter((l) => l[0] === 'warn' && /감시 타이머/.test(l[1])).length, 2);
});

test('마감 감시: reveal 전환 중 예외가 나면 기록하고 다음 감시 주기에 다시 시도한다', () => {
  const clock = new FakeClock();
  const logs = [];
  const log = { log() {}, warn: (...x) => logs.push(['warn', ...x]), error: (...x) => logs.push(['error', ...x]) };
  const game = new Game({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log });
  game.create(sampleQuiz(1, 8));
  const a = join(game, '철수');
  join(game, '영희');
  game.next();
  clock.advance(3000);
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });

  // 마감 시각의 전환이 한 번 실패하도록 만든다.
  const original = game._standings;
  let failures = 0;
  game._standings = () => { game._standings = original; failures += 1; throw new Error('테스트용 전환 실패'); };
  assert.doesNotThrow(() => clock.advance(8000));
  assert.equal(failures, 1);
  assert.equal(game.phase, 'open');
  assert.equal(logs.filter((l) => l[0] === 'error' && /open -> reveal 전환 실패/.test(l[1])).length, 1);

  clock.advance(2000);
  assert.equal(game.phase, 'reveal');
  // 실패한 시도가 점수를 반쯤 반영하지 않았다.
  assert.equal(game.players.get(a.playerId).score, 1000);
  assert.equal(game.players.get(a.playerId).correctCount, 1);
});

test('게임 종료·새 게임 생성은 전환 타이머와 감시 타이머를 모두 지운다', () => {
  const ctx = setup({ questions: 1 });
  const { game, clock } = ctx;
  game.create(ctx.quiz);
  join(game, '철수');
  game.next();
  assert.equal(clock.timers.length, 2);
  clock.advance(3000);
  assert.equal(game.phase, 'open');
  assert.equal(clock.timers.length, 2);
  game.create(ctx.quiz);
  assert.equal(clock.timers.length, 0);
  game.next();
  game.end();
  assert.equal(clock.timers.length, 0);
  game.create(ctx.quiz);
  game.next();
  game.stop();
  assert.equal(clock.timers.length, 0);
});

// ------------------------------------------------------------------ 미니게임

// reveal 전에는 어떤 state에도 있으면 안 되는 필드. (본인 것인 me.hand·me.betPct는 따로 확인한다.)
const MINI_SECRET_KEYS = [
  'houseHand', 'records', 'movers', 'hands', 'outcomes', 'top', 'recordCount', 'noRecordCount',
  'elapsedMs', 'errorMs', 'stopRank', 'source', 'stake', 'outcome', 'delta', 'gained',
  'correctChoiceId', 'counts', 'answerChoiceId',
];
const HANDS = ['rock', 'paper', 'scissors'];

/** items로 게임을 만든다. house는 가위바위보의 서버 손(고정). */
function miniSetup(items, { house = 'rock', store = createMemoryStore() } = {}) {
  const clock = new FakeClock();
  const game = new Game({
    store, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    randomInt: () => HANDS.indexOf(house),
  });
  const events = [];
  for (const name of ['broadcast', 'players', 'progress', 'kicked', 'reset']) {
    game.on(name, (payload) => events.push({ name, payload }));
  }
  const quiz = { title: '미니게임 테스트', questions: items };
  assert.equal(game.create(quiz).ok, true);
  return { clock, game, events, quiz, store };
}

/** 지금 단계(lobby 또는 leaderboard)에서 다음 항목의 open까지 */
function openNext(ctx) {
  assert.deepEqual(ctx.game.next(), { ok: true, phase: 'intro' });
  ctx.clock.advance(3000);
  assert.equal(ctx.game.phase, 'open');
}

const setScore = (game, playerId, score) => { game.players.get(playerId).score = score; };
const scoreOf = (game, playerId) => game.players.get(playerId).score;

test('7.77 멈추기: intro·open state 계약, 진행 시간은 목표 + 5초', () => {
  const ctx = miniSetup([stopItem('s', 7770), ...sampleQuiz(1).questions]);
  const { game, clock } = ctx;
  const a = join(game, '철수');
  game.next();
  for (const view of [host, asPlayer(a.playerId)]) {
    const intro = game.stateFor(view);
    assert.equal(intro.phase, 'intro');
    assert.equal(intro.kind, 'stop');
    assert.deepEqual(intro.mini, { kind: 'stop', targetMs: 7770 });
    assert.deepEqual(intro.preload, []);
    assert.equal(intro.remainingMs, 3000);
  }
  clock.advance(3000);
  clock.advance(1000);
  const h = game.stateFor(host);
  assert.equal(h.kind, 'stop');
  assert.deepEqual(h.mini, { kind: 'stop', targetMs: 7770, hideAfterMs: 2000 });
  assert.equal(h.durationMs, 12770);
  assert.equal(h.remainingMs, 11770);
  assert.deepEqual(h.progress, { answered: 0, total: 1 });
  assert.equal('question' in h, false);

  const p = game.stateFor(asPlayer(a.playerId));
  assert.deepEqual(p.mini, { kind: 'stop', targetMs: 7770, hideAfterMs: 2000 });
  assert.equal(p.durationMs, 12770);
  assert.equal(p.remainingMs, 11770);
  assert.equal('question' in p, false);
  assert.deepEqual(p.me, { playerId: a.playerId, nickname: '철수', score: 0, stopped: false, canAnswer: true });

  // 목표 시간이 다르면 진행 시간도 따라간다. 저장된 값이 깨져 있으면 기본값 7.77초.
  const other = miniSetup([stopItem('s', 3000), { ...stopItem('t'), targetMs: 'x' }]);
  join(other.game, '철수');
  openNext(other);
  assert.equal(other.game.stateFor(host).durationMs, 8000);
  other.clock.advance(8000);
  other.game.next();
  openNext(other);
  assert.equal(other.game.stateFor(host).mini.targetMs, 7770);
  assert.equal(other.game.stateFor(host).durationMs, 12770);
});

test('7.77 멈추기: 가까운 순 배점, 동률, 허용 오차 밖은 서버 측정, 안 누른 사람·늦은 입장자는 0점', () => {
  const ctx = miniSetup([stopItem('s', 7770), ...sampleQuiz(1).questions]);
  const { game, clock, events } = ctx;
  const a = join(game, '가');
  const b = join(game, '나');
  const c = join(game, '다');
  const d = join(game, '라');
  const e = join(game, '마');
  openNext(ctx);
  const press = (who, atMs, elapsedMs) => {
    clock.advance(atMs - (clock.t - game.round.openedAt));
    return game.submitStop(who.playerId, { questionIndex: 0, elapsedMs });
  };
  // 가: 7.700초(오차 -70), 서버 수신도 같은 시각
  assert.deepEqual(press(a, 7700, 7700), { ok: true });
  // 나: 클라이언트 7.840초(오차 +70), 서버 수신 7.800초(서버 - 클라이언트 = -40, 허용)
  assert.deepEqual(press(b, 7800, 7840), { ok: true });
  // 다: 클라이언트 7.780초(오차 +10), 서버 수신 8.000초(지연 220ms, 허용)
  assert.deepEqual(press(c, 8000, 7780), { ok: true });
  const late = join(game, '지각'); // open 중 입장: 이 항목은 참가 못 한다
  assert.deepEqual(game.submitStop(late.playerId, { questionIndex: 0, elapsedMs: 7770 }), { ok: false, error: 'NOT_OPEN' });
  // 라: 9.5초에 누르고 7.770초라고 보냄(차이 1730ms, 허용 밖) -> 서버가 잰 9.500초
  assert.deepEqual(press(d, 9500, 7770), { ok: true });
  // 분모는 자격이 있는 접속자(늦은 입장자 제외)
  assert.deepEqual(events.filter((x) => x.name === 'progress').pop().payload, { answered: 4, total: 5 });
  assert.equal(game.phase, 'open'); // 마가 아직 안 눌렀다

  clock.advance(12770 - 9500);
  assert.equal(game.phase, 'reveal');
  assert.equal(clock.timers.length, 0);

  const h = game.stateFor(host);
  assert.equal(h.kind, 'stop');
  assert.equal('question' in h, false);
  assert.equal('correctChoiceId' in h, false);
  assert.equal('counts' in h, false);
  assert.deepEqual(h.mini, {
    kind: 'stop',
    targetMs: 7770,
    records: [
      { rank: 1, playerId: c.playerId, nickname: '다', elapsedMs: 7780, errorMs: 10, gained: STOP_MAX, source: 'client', lagMs: 220 },
      { rank: 2, playerId: a.playerId, nickname: '가', elapsedMs: 7700, errorMs: -70, gained: stopPts(2, 4), source: 'client', lagMs: 0 },
      { rank: 2, playerId: b.playerId, nickname: '나', elapsedMs: 7840, errorMs: 70, gained: stopPts(2, 4), source: 'client', lagMs: -40 },
      { rank: 4, playerId: d.playerId, nickname: '라', elapsedMs: 9500, errorMs: 1730, gained: STOP_MIN, source: 'server', lagMs: 0 },
    ],
    noRecordCount: 2,
  });

  const mine = (who) => game.stateFor(asPlayer(who.playerId));
  const pa = mine(a);
  assert.deepEqual(pa.mini, {
    kind: 'stop',
    targetMs: 7770,
    top: [
      { rank: 1, nickname: '다', elapsedMs: 7780, errorMs: 10 },
      { rank: 2, nickname: '가', elapsedMs: 7700, errorMs: -70 },
      { rank: 2, nickname: '나', elapsedMs: 7840, errorMs: 70 },
    ],
    recordCount: 4,
  });
  assert.equal(findKey(pa, ['records', 'noRecordCount', 'source']), null); // 참가자에게는 전체 기록표가 가지 않는다
  // lagMs(서버 측정 − 채택 기록)는 진행자용 records에만 있다. 참가자·미입장 state와 저장된 개인 기록에는 없다.
  for (const view of [a, b, c, d, e, late].map((x) => asPlayer(x.playerId)).concat({ role: 'player', playerId: null })) {
    assert.equal(findKey(game.stateFor(view), ['lagMs']), null);
  }
  assert.equal(findKey(game.serialize().players, ['lagMs']), null);
  assert.deepEqual(pa.me, {
    playerId: a.playerId, nickname: '가', score: stopPts(2, 4),
    elapsedMs: 7700, errorMs: -70, stopRank: 2, gained: stopPts(2, 4), rank: 2, canAnswer: true,
  });
  assert.deepEqual(mine(d).me, {
    playerId: d.playerId, nickname: '라', score: STOP_MIN,
    elapsedMs: 9500, errorMs: 1730, stopRank: 4, gained: STOP_MIN, rank: 4, canAnswer: true,
  });
  // 안 누른 사람: 기록 없음, 0점, 자격은 있었다
  assert.deepEqual(mine(e).me, {
    playerId: e.playerId, nickname: '마', score: 0,
    elapsedMs: null, errorMs: null, stopRank: null, gained: 0, rank: 5, canAnswer: true,
  });
  // 늦은 입장자: 기록 없음, 0점, 자격 없음
  assert.deepEqual(mine(late).me, {
    playerId: late.playerId, nickname: '지각', score: 0,
    elapsedMs: null, errorMs: null, stopRank: null, gained: 0, rank: 6, canAnswer: false,
  });

  // 미니게임은 score만 바꾼다(정답 수·정답 누적 시간은 그대로).
  for (const p of game.players.values()) {
    assert.equal(p.correctCount, 0);
    assert.equal(p.correctTimeMs, 0);
  }
  // 총점이 같은 가·나는 기존 규칙대로 입장 순.
  game.next();
  const board = game.stateFor(host);
  assert.equal(board.kind, 'stop');
  assert.deepEqual(board.ranking.map((r) => [r.rank, r.nickname, r.score, r.gained, r.rankDelta]), [
    [1, '다', STOP_MAX, STOP_MAX, 0], [2, '가', stopPts(2, 4), stopPts(2, 4), 0], [3, '나', stopPts(2, 4), stopPts(2, 4), 0],
    [4, '라', STOP_MIN, STOP_MIN, 0], [5, '마', 0, 0, 0], [6, '지각', 0, 0, 0],
  ]);
  // 다음 항목(일반 문제)은 평소대로 진행되고 늦은 입장자도 답한다.
  openNext(ctx);
  assert.equal(game.stateFor(host).kind, 'quiz');
  assert.deepEqual(game.answer(late.playerId, { questionIndex: 1, choiceId: 'q0a' }), { ok: true });
});

test('7.77 멈추기: 제출 오류 코드와 첫 제출 확정, 접속자 전원이 누르면 바로 공개', () => {
  const ctx = miniSetup([stopItem('s'), rpsItem('r'), ...sampleQuiz(1).questions]);
  const { game, clock } = ctx;
  const a = join(game, '철수');
  const b = join(game, '영희');
  const stop = (id, payload) => game.submitStop(id, payload);
  assert.deepEqual(stop('nobody', { questionIndex: 0, elapsedMs: 1 }), { ok: false, error: 'NOT_JOINED' });
  assert.deepEqual(stop(a.playerId, { questionIndex: 0, elapsedMs: 1 }), { ok: false, error: 'NOT_OPEN' }); // lobby
  game.next();
  assert.deepEqual(stop(a.playerId, { questionIndex: 0, elapsedMs: 1 }), { ok: false, error: 'NOT_OPEN' }); // intro
  clock.advance(3000);
  clock.advance(5000);
  assert.deepEqual(stop(a.playerId, { questionIndex: 1, elapsedMs: 5000 }), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(stop(a.playerId, { elapsedMs: 5000 }), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(stop(a.playerId), { ok: false, error: 'NOT_OPEN' });
  // 종류가 다른 이벤트는 NOT_OPEN
  assert.deepEqual(game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' }), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(game.submitRps(a.playerId, { questionIndex: 0, hand: 'rock', betPct: 0 }), { ok: false, error: 'NOT_OPEN' });
  // 숫자가 아닌 값은 BAD_INPUT이고 제출로 치지 않는다
  for (const elapsedMs of [undefined, null, '5000', NaN, Infinity, {}, [5000], true]) {
    assert.deepEqual(stop(a.playerId, { questionIndex: 0, elapsedMs }), { ok: false, error: 'BAD_INPUT' }, String(elapsedMs));
  }
  assert.equal(game.round.answers.size, 0);

  // ack에는 기록이 없다. 조작 필드(gained, score, rank)는 읽지 않는다.
  assert.deepEqual(stop(a.playerId, { questionIndex: 0, elapsedMs: 4990, gained: 9999, score: 9999, rank: 1, source: 'client' }), { ok: true });
  assert.deepEqual(stop(a.playerId, { questionIndex: 0, elapsedMs: 7770 }), { ok: false, error: 'ALREADY_ANSWERED' });
  assert.equal(game.stateFor(asPlayer(a.playerId)).me.stopped, true);
  assert.equal(game.stateFor(asPlayer(b.playerId)).me.stopped, false);
  assert.equal(game.phase, 'open');

  // 범위 밖 숫자는 거절하지 않고 서버 값으로 바꾼다. 마지막 사람이 누르면 바로 공개.
  clock.advance(1000);
  assert.deepEqual(stop(b.playerId, { questionIndex: 0, elapsedMs: -5 }), { ok: true });
  assert.equal(game.phase, 'reveal');
  assert.equal(clock.timers.length, 0);
  assert.deepEqual(game.stateFor(host).mini.records.map((r) => [r.nickname, r.elapsedMs, r.source, r.gained]), [
    ['영희', 6000, 'server', STOP_MAX], ['철수', 4990, 'client', STOP_MIN],
  ]);
  assert.equal(scoreOf(game, a.playerId), STOP_MIN);

  // 마감 직전까지는 받고 시간이 끝나면 NOT_OPEN (가위바위보 항목으로 확인)
  game.next();
  openNext(ctx);
  clock.advance(19999);
  assert.deepEqual(game.submitRps(a.playerId, { questionIndex: 1, hand: 'rock', betPct: 0 }), { ok: true });
  clock.advance(1);
  assert.equal(game.phase, 'reveal');
  assert.deepEqual(game.submitRps(b.playerId, { questionIndex: 1, hand: 'rock', betPct: 0 }), { ok: false, error: 'NOT_OPEN' });
});

test('7.77 멈추기: 아무도 안 누르면 시간 종료 뒤 전원 0점, 1명만 누르면 그 사람이 최고점', () => {
  const ctx = miniSetup([stopItem('s'), stopItem('s2')]);
  const { game, clock } = ctx;
  const a = join(game, '철수');
  join(game, '영희');
  openNext(ctx);
  clock.advance(12769);
  assert.equal(game.phase, 'open');
  clock.advance(1);
  assert.equal(game.phase, 'reveal');
  assert.deepEqual(game.stateFor(host).mini, { kind: 'stop', targetMs: 7770, records: [], noRecordCount: 2 });
  assert.deepEqual(game.stateFor(asPlayer(a.playerId)).mini, { kind: 'stop', targetMs: 7770, top: [], recordCount: 0 });
  assert.equal(scoreOf(game, a.playerId), 0);

  game.next();
  openNext(ctx);
  clock.advance(12000);
  game.submitStop(a.playerId, { questionIndex: 1, elapsedMs: 12000 });
  clock.advance(770);
  assert.equal(game.phase, 'reveal');
  assert.equal(scoreOf(game, a.playerId), STOP_MAX);
  assert.equal(game.stateFor(asPlayer(a.playerId)).me.stopRank, 1);
});

test('베팅 가위바위보: intro·open state 계약, 본인 선택만 보인다', () => {
  const ctx = miniSetup([rpsItem('r', 15)]);
  const { game, clock } = ctx;
  const a = join(game, '철수');
  const b = join(game, '영희');
  setScore(game, a.playerId, 2000);
  game.next();
  const intro = game.stateFor(asPlayer(a.playerId));
  assert.equal(intro.kind, 'rps');
  assert.deepEqual(intro.mini, { kind: 'rps', betOptions: [0, 25, 50, 100], minStake: RPS_MIN_STAKE });
  clock.advance(3000);
  clock.advance(2000);

  const h = game.stateFor(host);
  assert.equal(h.kind, 'rps');
  assert.deepEqual(h.mini, { kind: 'rps', betOptions: [0, 25, 50, 100], minStake: RPS_MIN_STAKE });
  assert.equal(h.durationMs, 15000);
  assert.equal(h.remainingMs, 13000);
  assert.deepEqual(h.progress, { answered: 0, total: 2 });
  assert.equal('question' in h, false);

  assert.deepEqual(game.stateFor(asPlayer(a.playerId)).me, {
    playerId: a.playerId, nickname: '철수', score: 2000, hand: null, betPct: null, canAnswer: true,
  });
  assert.deepEqual(game.submitRps(a.playerId, { questionIndex: 0, hand: 'paper', betPct: 50 }), { ok: true });
  assert.deepEqual(game.stateFor(asPlayer(a.playerId)).me, {
    playerId: a.playerId, nickname: '철수', score: 2000, hand: 'paper', betPct: 50, canAnswer: true,
  });
  // 다른 참가자와 진행자 state에는 철수의 손·판돈이 없다.
  assert.deepEqual(game.stateFor(asPlayer(b.playerId)).me, {
    playerId: b.playerId, nickname: '영희', score: 0, hand: null, betPct: null, canAnswer: true,
  });
  assert.equal(findKey(game.stateFor(host), ['hand', 'betPct', 'stake']), null);
  assert.deepEqual(game.stateFor(host).progress, { answered: 1, total: 2 });
  // state의 설정값을 고쳐도 서버 상수는 바뀌지 않는다.
  game.stateFor(host).mini.betOptions.push(500);
  assert.deepEqual(game.stateFor(host).mini.betOptions, [0, 25, 50, 100]);
});

test('베팅 가위바위보: 승 +판돈, 패 -판돈, 무 0, 판돈은 서버 규칙대로, 음수 방지, 미제출·늦은 입장은 변동 없음', () => {
  const ctx = miniSetup([rpsItem('r')], { house: 'rock' });
  const { game, clock } = ctx;
  // [닉네임, 시작 점수, 손, 판돈 %, 서버 손(바위) 상대 결과]. 손이 null이면 내지 않는다.
  // 판돈·증감 기대값은 scoring의 규칙(rpsStake, 최소 판돈 상수)으로 계산한다. 규칙 자체는 scoring.test.js가 확인한다.
  const plays = [
    ['승50', 2000, 'paper', 50, 'win'],
    ['패올인', 3000, 'scissors', 100, 'lose'],
    ['무25', 1500, 'rock', 25, 'tie'],
    ['참가만', 800, 'scissors', 0, 'lose'],
    ['영점승', 0, 'paper', 100, 'win'],
    ['영점패', 0, 'scissors', 25, 'lose'],
    ['소액패', 100, 'scissors', 50, 'lose'],
    ['미제출', 900, null, null, null],
    ['소액승', 1000, 'paper', 25, 'win'],
  ].map(([nickname, score, hand, betPct, outcome]) => {
    const stake = hand ? rpsStake(score, betPct) : 0;
    const delta = outcome === 'win' ? stake : outcome === 'lose' ? 0 - Math.min(stake, score) : 0;
    return { ...join(game, nickname), nickname, score, hand, betPct, outcome, stake, delta };
  });
  const [w, l, t, z, zw, zl, sl, none, sw] = plays;
  for (const p of plays) setScore(game, p.playerId, p.score);
  openNext(ctx);
  const late = join(game, '지각');
  const rps = (p, hand, betPct) => game.submitRps(p.playerId, { questionIndex: 0, hand, betPct });
  assert.deepEqual(rps(late, 'paper', 100), { ok: false, error: 'NOT_OPEN' });
  for (const p of plays) {
    if (p.hand) assert.deepEqual(rps(p, p.hand, p.betPct), { ok: true }, p.nickname);
  }
  assert.equal(game.phase, 'open'); // 미제출자를 기다린다
  clock.advance(20000);
  assert.equal(game.phase, 'reveal');

  assert.deepEqual(plays.map((p) => scoreOf(game, p.playerId)), plays.map((p) => p.score + p.delta));
  // 최소 판돈과 무관하게 정해지는 값
  assert.deepEqual([w, l, t, z, none].map((p) => scoreOf(game, p.playerId)), [3000, 0, 1500, 800, 900]);
  assert.equal(scoreOf(game, zl.playerId), 0); // 0점자는 져도 잃을 게 없다
  assert.equal(scoreOf(game, late.playerId), 0);
  for (const p of game.players.values()) {
    assert.ok(p.score >= 0);
    assert.equal(p.correctCount, 0);
    assert.equal(p.correctTimeMs, 0);
  }

  const h = game.stateFor(host);
  assert.equal(h.kind, 'rps');
  assert.equal('question' in h, false);
  assert.equal('counts' in h, false);
  assert.deepEqual(h.mini, {
    kind: 'rps',
    houseHand: 'rock',
    outcomes: { win: 3, lose: 4, tie: 1, none: 2 },
    hands: { rock: 1, paper: 3, scissors: 4 },
    // 증감 내림차순, 0은 제외(무·참가만·걸 것이나 잃을 것이 없던 사람). 증감이 같으면 입장 순.
    movers: plays.filter((p) => p.delta !== 0).sort((x, y) => y.delta - x.delta)
      .map((p) => ({ playerId: p.playerId, nickname: p.nickname, hand: p.hand, stake: p.stake, delta: p.delta })),
  });
  assert.deepEqual(h.mini.movers[0], { playerId: w.playerId, nickname: '승50', hand: 'paper', stake: 1000, delta: 1000 });
  assert.deepEqual(h.mini.movers.at(-1), { playerId: l.playerId, nickname: '패올인', hand: 'scissors', stake: 3000, delta: -3000 });

  const mine = (who) => game.stateFor(asPlayer(who.playerId));
  const pw = mine(w);
  assert.deepEqual(pw.mini, { kind: 'rps', houseHand: 'rock', outcomes: { win: 3, lose: 4, tie: 1, none: 2 } });
  assert.equal(findKey(pw, ['movers', 'hands']), null); // 참가자에게는 다른 사람의 손·판돈이 가지 않는다
  const meOf = (who) => { const { playerId, nickname, rank, ...rest } = mine(who).me; return rest; };
  for (const p of plays) {
    assert.deepEqual(meOf(p), {
      score: p.score + p.delta, hand: p.hand, betPct: p.betPct, stake: p.stake, outcome: p.outcome, gained: p.delta, canAnswer: true,
    }, p.nickname);
  }
  assert.deepEqual(meOf(w), { score: 3000, hand: 'paper', betPct: 50, stake: 1000, outcome: 'win', gained: 1000, canAnswer: true });
  assert.deepEqual(meOf(l), { score: 0, hand: 'scissors', betPct: 100, stake: 3000, outcome: 'lose', gained: -3000, canAnswer: true });
  assert.deepEqual(meOf(t), { score: 1500, hand: 'rock', betPct: 25, stake: 375, outcome: 'tie', gained: 0, canAnswer: true });
  assert.deepEqual(meOf(z), { score: 800, hand: 'scissors', betPct: 0, stake: 0, outcome: 'lose', gained: 0, canAnswer: true });
  assert.deepEqual(meOf(none), { score: 900, hand: null, betPct: null, stake: 0, outcome: null, gained: 0, canAnswer: true });
  assert.deepEqual(meOf(late), { score: 0, hand: null, betPct: null, stake: 0, outcome: null, gained: 0, canAnswer: false });
  assert.equal(mine(w).me.rank, 1);

  // 순위표의 gained는 음수일 수 있다.
  game.next();
  const board = game.stateFor(host);
  assert.equal(board.kind, 'rps');
  const row = (p) => board.ranking.find((r) => r.playerId === p.playerId);
  assert.equal(row(l).gained, -3000);
  assert.equal(row(l).score, 0);
  assert.equal(row(sl).gained, sl.delta);
  assert.equal(row(sw).gained, sw.delta);
  assert.equal(row(zw).gained, zw.delta);
  assert.equal(row(w).gained, 1000);
  assert.equal(row(none).gained, 0);
  assert.deepEqual(board.ranking.map((r) => r.rank), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('베팅 가위바위보: 현재 규칙(최소 판돈 0)에서는 판돈이 내 점수 비례로만 정해지고 0점자는 이겨도 변동이 없다', () => {
  // 최소 판돈을 다시 켜면(RPS_MIN_STAKE > 0) 이 테스트의 숫자를 새 규칙에 맞게 고친다.
  assert.equal(RPS_MIN_STAKE, 0);
  const ctx = miniSetup([rpsItem('r'), rpsItem('r2')], { house: 'rock' });
  const { game } = ctx;
  const names = ['백점25승', '백점50패', '백점올인승', '영점올인승', '영점올인패', '소수점승'];
  const [q, half, all, zw, zl, odd] = names.map((n) => join(game, n));
  const start = [[q, 100], [half, 100], [all, 100], [zw, 0], [zl, 0], [odd, 3]];
  for (const [p, score] of start) setScore(game, p.playerId, score);
  openNext(ctx);
  const rps = (p, hand, betPct) => game.submitRps(p.playerId, { questionIndex: 0, hand, betPct });
  rps(q, 'paper', 25); // 100의 25% = 25 승
  rps(half, 'scissors', 50); // 100의 50% = 50 패
  rps(all, 'paper', 100); // 올인 100 승
  rps(zw, 'paper', 100); // 0점 올인: 판돈 0, 이겨도 그대로
  rps(zl, 'scissors', 100); // 0점 올인: 판돈 0, 져도 그대로
  rps(odd, 'paper', 25); // 3의 25% = 0.75 -> 내림 0
  assert.equal(game.phase, 'reveal');
  assert.deepEqual(start.map(([p]) => scoreOf(game, p.playerId)), [125, 50, 200, 0, 0, 3]);

  const meOf = (who) => { const { playerId, nickname, rank, canAnswer, ...rest } = game.stateFor(asPlayer(who.playerId)).me; return rest; };
  assert.deepEqual(meOf(q), { score: 125, hand: 'paper', betPct: 25, stake: 25, outcome: 'win', gained: 25 });
  assert.deepEqual(meOf(half), { score: 50, hand: 'scissors', betPct: 50, stake: 50, outcome: 'lose', gained: -50 });
  assert.deepEqual(meOf(all), { score: 200, hand: 'paper', betPct: 100, stake: 100, outcome: 'win', gained: 100 });
  assert.deepEqual(meOf(zw), { score: 0, hand: 'paper', betPct: 100, stake: 0, outcome: 'win', gained: 0 });
  assert.deepEqual(meOf(zl), { score: 0, hand: 'scissors', betPct: 100, stake: 0, outcome: 'lose', gained: 0 });
  assert.deepEqual(meOf(odd), { score: 3, hand: 'paper', betPct: 25, stake: 0, outcome: 'win', gained: 0 });
  // 판돈이 보유 점수를 넘는 사람은 없다. 0점자도 승패 집계에는 들어가지만 증감 표에는 없다.
  const h = game.stateFor(host);
  assert.deepEqual(h.mini.outcomes, { win: 4, lose: 2, tie: 0, none: 0 });
  assert.deepEqual(h.mini.movers.map((m) => [m.nickname, m.stake, m.delta]), [['백점올인승', 100, 100], ['백점25승', 25, 25], ['백점50패', 50, -50]]);

  // 0점자는 다음 판에서도 걸 것이 없다(추격 장치 없음).
  game.next();
  openNext(ctx);
  for (const [p] of start) game.submitRps(p.playerId, { questionIndex: 1, hand: 'paper', betPct: 100 });
  assert.equal(game.phase, 'reveal');
  assert.deepEqual(start.map(([p]) => scoreOf(game, p.playerId)), [250, 100, 400, 0, 0, 6]);
});

test('베팅 가위바위보: 서버 손 세 가지 모두에서 승패가 맞고, 서버 손은 공개 때 한 번만 뽑는다', () => {
  for (const [house, expected] of [['rock', [2000, 3000, 1000]], ['paper', [1000, 2000, 3000]], ['scissors', [3000, 1000, 2000]]]) {
    let draws = 0;
    const clock = new FakeClock();
    const game = new Game({
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      randomInt: (n) => { draws += 1; assert.equal(n, 3); return HANDS.indexOf(house); },
    });
    game.create({ title: '', questions: [rpsItem('r')] });
    const players = ['바위', '보', '가위'].map((n) => join(game, n));
    for (const p of players) setScore(game, p.playerId, 2000);
    game.next();
    clock.advance(3000);
    game.submitRps(players[0].playerId, { questionIndex: 0, hand: 'rock', betPct: 50 });
    game.submitRps(players[1].playerId, { questionIndex: 0, hand: 'paper', betPct: 50 });
    assert.equal(draws, 0, '마감 전에는 서버 손을 뽑지 않는다');
    game.submitRps(players[2].playerId, { questionIndex: 0, hand: 'scissors', betPct: 50 });
    assert.equal(game.phase, 'reveal'); // 전원 제출 -> 바로 공개
    assert.equal(draws, 1);
    assert.equal(game.stateFor(host).mini.houseHand, house);
    assert.deepEqual(players.map((p) => scoreOf(game, p.playerId)), expected, house);
    game.stateFor(host); game.next(); game.stateFor(host);
    assert.equal(draws, 1);
  }
  // 기본 설정(난수)으로도 세 손 중 하나가 나온다.
  const clock = new FakeClock();
  const game = new Game({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  game.create({ title: '', questions: [rpsItem('r')] });
  const a = join(game, '철수');
  game.next();
  clock.advance(3000);
  game.submitRps(a.playerId, { questionIndex: 0, hand: 'rock', betPct: 0 });
  assert.ok(HANDS.includes(game.stateFor(host).mini.houseHand));
});

test('베팅 가위바위보: 제출 오류 코드, 첫 제출 확정, 조작 필드 무시', () => {
  const ctx = miniSetup([rpsItem('r'), stopItem('s')], { house: 'scissors' });
  const { game } = ctx;
  const a = join(game, '철수');
  const b = join(game, '영희');
  setScore(game, a.playerId, 1000);
  const rps = (id, payload) => game.submitRps(id, payload);
  assert.deepEqual(rps('nobody', { questionIndex: 0, hand: 'rock', betPct: 0 }), { ok: false, error: 'NOT_JOINED' });
  assert.deepEqual(rps(a.playerId, { questionIndex: 0, hand: 'rock', betPct: 0 }), { ok: false, error: 'NOT_OPEN' });
  openNext(ctx);
  assert.deepEqual(rps(a.playerId, { questionIndex: 1, hand: 'rock', betPct: 0 }), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(rps(a.playerId), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(game.answer(a.playerId, { questionIndex: 0, choiceId: 'rock' }), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(game.submitStop(a.playerId, { questionIndex: 0, elapsedMs: 100 }), { ok: false, error: 'NOT_OPEN' });
  const invalid = [
    { hand: 'lizard', betPct: 0 }, { hand: 'ROCK', betPct: 0 }, { hand: null, betPct: 0 }, { betPct: 0 }, { hand: 0, betPct: 0 },
    { hand: 'rock' }, { hand: 'rock', betPct: '50' }, { hand: 'rock', betPct: 10 }, { hand: 'rock', betPct: 200 },
    { hand: 'rock', betPct: -25 }, { hand: 'rock', betPct: null }, { hand: 'rock', betPct: 12.5 }, { hand: 'rock', betPct: [50] },
  ];
  for (const payload of invalid) {
    assert.deepEqual(rps(a.playerId, { questionIndex: 0, ...payload }), { ok: false, error: 'BAD_INPUT' }, JSON.stringify(payload));
  }
  assert.equal(game.round.answers.size, 0);

  // 클라이언트가 보낸 판돈·증감·점수·서버 손은 읽지 않는다.
  const forged = { questionIndex: 0, hand: 'rock', betPct: 25, stake: 99999, delta: 99999, gained: 99999, score: 99999, houseHand: 'scissors', outcome: 'win' };
  assert.deepEqual(rps(a.playerId, forged), { ok: true });
  assert.deepEqual(game.round.answers.get(a.playerId), { hand: 'rock', betPct: 25 });
  assert.deepEqual(rps(a.playerId, { questionIndex: 0, hand: 'paper', betPct: 100 }), { ok: false, error: 'ALREADY_ANSWERED' });
  assert.equal(game.stateFor(asPlayer(a.playerId)).me.hand, 'rock');
  assert.deepEqual(rps(b.playerId, { questionIndex: 0, hand: 'paper', betPct: 0 }), { ok: true });
  assert.equal(game.phase, 'reveal');
  // 판돈은 서버가 계산한 1000의 25%(최소 판돈이 있으면 그 이상), 바위가 가위를 이겨 +판돈
  assert.equal(scoreOf(game, a.playerId), 1000 + rpsStake(1000, 25));
  assert.equal(scoreOf(game, b.playerId), 0);
});

test('미니게임 비노출: reveal 전에는 어떤 역할의 state·ack에도 결과·서버 손·타인의 기록이 없다', () => {
  const ctx = miniSetup([stopItem('s'), rpsItem('r')], { house: 'paper' });
  const { game, clock } = ctx;
  const a = join(game, '철수');
  const b = join(game, '영희');
  const views = () => [host, asPlayer(a.playerId), asPlayer(b.playerId), { role: 'player', playerId: null }];
  const check = (label) => {
    for (const view of views()) {
      const state = game.stateFor(view);
      assert.equal(findKey(state, MINI_SECRET_KEYS), null, `${label} ${view.role} ${view.playerId || ''}: 노출`);
      assert.equal(findKey(state, ['hand', 'betPct']), null, label);
      assert.doesNotMatch(JSON.stringify(state), /7654|paper/, `${label}: 값 노출`);
    }
  };
  check('lobby');
  game.next();
  check('stop intro');
  clock.advance(3000);
  check('stop open');
  clock.advance(7654);
  const ack = game.submitStop(a.playerId, { questionIndex: 0, elapsedMs: 7654 });
  assert.deepEqual(ack, { ok: true });
  check('stop open, 제출 후');
  join(game, '지각'); // open 중 입장으로 전체 재전송이 일어나도 같다
  check('stop open, 입장 후');
  // 스냅샷에도 진행 중인 기록은 없다(open은 직전 안정 단계로 저장).
  assert.equal(game.serialize().lastMini, null);
  assert.doesNotMatch(JSON.stringify(game.serialize()), /7654/);
  clock.advance(12770);
  assert.equal(game.phase, 'reveal');
  assert.equal(game.stateFor(host).mini.records[0].elapsedMs, 7654);

  game.next();
  // 직전 미니게임의 결과가 다음 항목의 intro·open으로 새지 않는다.
  game.next();
  assert.equal(game.phase, 'intro');
  assert.equal(findKey(game.stateFor(host), ['records', 'houseHand', 'movers', 'noRecordCount']), null);
  clock.advance(3000);
  assert.equal(game.stateFor(host).kind, 'rps');
  assert.equal(findKey(game.stateFor(host), ['records', 'houseHand', 'movers', 'noRecordCount']), null);
  setScore(game, a.playerId, 0);
  setScore(game, b.playerId, 0);
  assert.deepEqual(game.submitRps(b.playerId, { questionIndex: 1, hand: 'scissors', betPct: 100 }), { ok: true });
  for (const view of [host, asPlayer(a.playerId), { role: 'player', playerId: null }]) {
    const state = game.stateFor(view);
    assert.equal(findKey(state, ['houseHand', 'movers', 'hands', 'outcomes', 'stake', 'outcome', 'delta', 'gained']), null);
    assert.doesNotMatch(JSON.stringify(state), /scissors|paper|rock/, `rps open ${view.role}`);
    if (state.me) assert.deepEqual([state.me.hand, state.me.betPct], [null, null]);
  }
  assert.deepEqual([game.stateFor(asPlayer(b.playerId)).me.hand, game.stateFor(asPlayer(b.playerId)).me.betPct], ['scissors', 100]);
  assert.doesNotMatch(JSON.stringify(game.serialize()), /houseHand/);
  clock.advance(20000);
  assert.equal(game.stateFor(host).mini.houseHand, 'paper');
});

test('미니게임 재접속: open 중 돌아오면 제출 여부와 본인 선택이 복구된다', () => {
  const ctx = miniSetup([stopItem('s'), rpsItem('r')]);
  const { game, clock } = ctx;
  const a = join(game, '철수');
  const b = join(game, '영희');
  openNext(ctx);
  clock.advance(5000);
  game.submitStop(a.playerId, { questionIndex: 0, elapsedMs: 5000 });
  game.setConnected(a.playerId, false);
  const back = game.join({ code: game.code, nickname: '아무거나', playerToken: a.playerToken });
  assert.equal(back.resumed, true);
  assert.equal(game.stateFor(asPlayer(a.playerId)).me.stopped, true);
  assert.deepEqual(game.submitStop(a.playerId, { questionIndex: 0, elapsedMs: 7770 }), { ok: false, error: 'ALREADY_ANSWERED' });
  // 끊긴 미제출자는 전원 제출 판정에서 기다리지 않지만, 판정은 제출이 들어온 순간에만 한다(기존 규칙).
  game.setConnected(b.playerId, false);
  assert.equal(game.phase, 'open');
  clock.advance(7770);
  assert.equal(game.phase, 'reveal');
  assert.equal(scoreOf(game, a.playerId), STOP_MAX);

  game.next();
  game.join({ code: game.code, nickname: 'x', playerToken: b.playerToken });
  openNext(ctx);
  game.submitRps(a.playerId, { questionIndex: 1, hand: 'scissors', betPct: 25 });
  assert.equal(game.phase, 'open');
  game.setConnected(a.playerId, false);
  game.join({ code: game.code, nickname: 'x', playerToken: a.playerToken });
  const me = game.stateFor(asPlayer(a.playerId)).me;
  assert.deepEqual([me.hand, me.betPct, me.canAnswer, me.score], ['scissors', 25, true, STOP_MAX]);
});

test('미니게임 강퇴: open 중 강퇴하면 제출이 버려지고, 공개 뒤 강퇴하면 표에서 빠진다', () => {
  const ctx = miniSetup([stopItem('s'), rpsItem('r')], { house: 'rock' });
  const { game, clock } = ctx;
  const a = join(game, '철수');
  const b = join(game, '영희');
  const c = join(game, '장난');
  openNext(ctx);
  clock.advance(7770);
  game.submitStop(c.playerId, { questionIndex: 0, elapsedMs: 7770 });
  game.submitStop(a.playerId, { questionIndex: 0, elapsedMs: 7700 });
  // 영희를 기다리는 중에 장난을 강퇴 -> 제출이 버려진다. 그 뒤 영희가 누르면 공개.
  game.kick(c.playerId);
  assert.equal(game.phase, 'open');
  assert.deepEqual(game.progress(), { answered: 1, total: 2 });
  clock.advance(1000);
  game.submitStop(b.playerId, { questionIndex: 0, elapsedMs: 8770 });
  assert.equal(game.phase, 'reveal');
  assert.deepEqual(game.stateFor(host).mini.records.map((r) => [r.rank, r.nickname, r.gained]), [[1, '철수', STOP_MAX], [2, '영희', STOP_MIN]]);
  assert.equal(game.stateFor(host).mini.noRecordCount, 0);

  // 마지막 미제출자를 강퇴하면 바로 공개된다.
  const d = join(game, '또장난');
  game.next();
  openNext(ctx);
  game.submitRps(a.playerId, { questionIndex: 1, hand: 'paper', betPct: 100 });
  game.submitRps(b.playerId, { questionIndex: 1, hand: 'scissors', betPct: 100 });
  assert.equal(game.phase, 'open');
  game.kick(d.playerId);
  assert.equal(game.phase, 'reveal');
  // 철수(멈추기 1위 점수)는 올인 승, 영희(멈추기 꼴찌 점수)는 올인 패
  assert.deepEqual(game.stateFor(host).mini.movers.map((m) => [m.nickname, m.delta]),
    [['철수', rpsStake(STOP_MAX, 100)], ['영희', -STOP_MIN]]);
  // 공개 뒤 강퇴: 닉네임이 진행자 화면의 표에 남지 않는다.
  game.kick(a.playerId);
  assert.deepEqual(game.stateFor(host).mini.movers.map((m) => m.nickname), ['영희']);
  assert.doesNotMatch(JSON.stringify(game.stateFor(host)), /철수/);
  assert.doesNotMatch(JSON.stringify(game.stateFor(asPlayer(b.playerId))), /철수/);
});

test('미니게임 스냅샷: reveal·leaderboard에서 재시작하면 같은 state로 복구된다', async () => {
  const ctx = miniSetup([stopItem('s', 5000), rpsItem('r'), ...sampleQuiz(1).questions], { house: 'scissors' });
  const { game, clock } = ctx;
  const a = join(game, '철수');
  const b = join(game, '영희');
  const c = join(game, '민수');
  const views = [host, asPlayer(a.playerId), asPlayer(b.playerId), asPlayer(c.playerId)];
  const snap = (g) => JSON.parse(JSON.stringify(views.map((v) => g.stateFor(v))));
  const rebootSame = async () => {
    await game.flush();
    const next = reboot(ctx);
    assert.equal(await next.game.restoreFromStore(), true);
    return next.game;
  };

  openNext(ctx);
  clock.advance(5100);
  game.submitStop(a.playerId, { questionIndex: 0, elapsedMs: 5010 });
  game.submitStop(b.playerId, { questionIndex: 0, elapsedMs: 3000 }); // 허용 밖 -> 서버 5100
  clock.advance(10000);
  assert.equal(game.phase, 'reveal');
  let restored = await rebootSame();
  assert.equal(restored.phase, 'reveal');
  assert.deepEqual(snap(restored), snap(game));
  assert.equal(restored.stateFor(host).mini.records.length, 2);
  assert.equal(restored.stateFor(host).mini.records[1].source, 'server');
  // lagMs도 스냅샷을 거쳐 그대로 돌아온다. 참가자 state에는 복구 뒤에도 없다.
  assert.deepEqual(restored.stateFor(host).mini.records.map((r) => [r.nickname, r.elapsedMs, r.source, r.lagMs]),
    [['철수', 5010, 'client', 90], ['영희', 5100, 'server', 0]]);
  for (const p of [a, b, c]) assert.equal(findKey(restored.stateFor(asPlayer(p.playerId)), ['lagMs']), null);

  game.next();
  restored = await rebootSame();
  assert.equal(restored.phase, 'leaderboard');
  assert.deepEqual(snap(restored), snap(game));

  // 가위바위보 open 중 재시작: 제출을 버리고 직전(멈추기) 순위표로 돌아간다. 점수 변동 없음.
  openNext(ctx);
  game.submitRps(a.playerId, { questionIndex: 1, hand: 'rock', betPct: 100 });
  restored = await rebootSame();
  assert.equal(restored.phase, 'leaderboard');
  assert.equal(restored.questionIndex, 0);
  assert.deepEqual(restored.stateFor(host).ranking.map((r) => [r.nickname, r.score, r.gained]), [['철수', STOP_MAX, STOP_MAX], ['영희', STOP_MIN, STOP_MIN], ['민수', 0, 0]]);
  assert.equal(restored.stateFor(host).kind, 'stop');
  // 복구한 서버에서 같은 항목을 다시 낸다.
  assert.deepEqual(restored.next(), { ok: true, phase: 'intro' });
  assert.equal(restored.questionIndex, 1);
  assert.equal(restored.stateFor(host).kind, 'rps');
  restored.stop();

  game.submitRps(b.playerId, { questionIndex: 1, hand: 'paper', betPct: 50 }); // 멈추기 꼴찌 점수의 50%를 걸고 패
  game.submitRps(c.playerId, { questionIndex: 1, hand: 'scissors', betPct: 0 });
  assert.equal(game.phase, 'reveal');
  restored = await rebootSame();
  assert.equal(restored.phase, 'reveal');
  assert.deepEqual(snap(restored), snap(game));
  const h = restored.stateFor(host);
  assert.equal(h.mini.houseHand, 'scissors');
  assert.deepEqual(h.mini.movers.map((m) => [m.nickname, m.delta]),
    [['철수', rpsStake(STOP_MAX, 100)], ['영희', -Math.min(rpsStake(STOP_MIN, 50), STOP_MIN)]]);
  assert.deepEqual(restored.stateFor(asPlayer(b.playerId)).me.outcome, 'lose');
  // 복구 뒤에도 이어서 진행되고, 일반 문제의 reveal에는 미니게임 결과가 남지 않는다.
  restored.next();
  assert.deepEqual(snap(restored).map((s) => s.phase), ['leaderboard', 'leaderboard', 'leaderboard', 'leaderboard']);
  restored.next();
  restored.stop();
  game.next(); game.next();
  clock.advance(3000);
  game.answer(a.playerId, { questionIndex: 2, choiceId: 'q0a' });
  clock.advance(10000);
  assert.equal(game.phase, 'reveal');
  assert.equal(game.serialize().lastMini, null);
  assert.equal(findKey(game.stateFor(host), ['mini', 'houseHand']), null);
});

test('미니게임 스냅샷: lastMini가 없는 스냅샷도 죽지 않고 빈 결과로 복구된다', async () => {
  const ctx = miniSetup([stopItem('s'), rpsItem('r')], { house: 'rock' });
  const { game, clock } = ctx;
  const a = join(game, '철수');
  openNext(ctx);
  clock.advance(7770);
  game.submitStop(a.playerId, { questionIndex: 0, elapsedMs: 7770 });
  const stopSnap = JSON.parse(JSON.stringify(game.serialize()));
  delete stopSnap.lastMini;
  let next = reboot(ctx);
  assert.equal(next.game.restore(stopSnap), true);
  assert.deepEqual(next.game.stateFor(host).mini, { kind: 'stop', targetMs: 7770, records: [], noRecordCount: 1 });
  // 참가자 본인 기록은 player.last에 있어 그대로 나온다.
  assert.equal(next.game.stateFor(asPlayer(a.playerId)).me.gained, STOP_MAX);

  game.next();
  openNext(ctx);
  game.submitRps(a.playerId, { questionIndex: 1, hand: 'paper', betPct: 100 });
  const rpsSnap = JSON.parse(JSON.stringify(game.serialize()));
  // 다른 항목의 결과가 남아 있어도(문항 번호 불일치) 쓰지 않는다.
  rpsSnap.lastMini = stopSnap.lastMini || { kind: 'stop', questionIndex: 0, targetMs: 7770, records: [], noRecordCount: 0 };
  next = reboot(ctx);
  assert.equal(next.game.restore(rpsSnap), true);
  assert.deepEqual(next.game.stateFor(host).mini, {
    kind: 'rps', houseHand: null, outcomes: { win: 0, lose: 0, tie: 0, none: 1 },
    hands: { rock: 0, paper: 0, scissors: 0 }, movers: [],
  });
  assert.deepEqual(next.game.next(), { ok: true, phase: 'leaderboard' });
});

test('호환: type 없는 문제만 있는 옛 스냅샷이 그대로 복구되고, 일반 문제 state는 kind 외에 그대로다', async () => {
  const ctx = setup({ questions: 2 });
  const { game, clock } = ctx;
  game.create(ctx.quiz);
  const a = join(game, '철수');
  const b = join(game, '영희');
  game.next();
  // intro
  assert.deepEqual(Object.keys(game.stateFor(host)).sort(),
    ['code', 'joinUrl', 'kind', 'phase', 'playerCount', 'preload', 'questionCount', 'questionIndex', 'remainingMs', 'title']);
  assert.equal(game.stateFor(host).kind, 'quiz');
  clock.advance(3000);
  // open
  assert.deepEqual(Object.keys(game.stateFor(host)).sort(),
    ['code', 'durationMs', 'joinUrl', 'kind', 'phase', 'playerCount', 'progress', 'question', 'questionCount', 'questionIndex', 'remainingMs', 'title']);
  assert.deepEqual(game.stateFor(asPlayer(a.playerId)).me,
    { playerId: a.playerId, nickname: '철수', score: 0, answeredChoiceId: null, canAnswer: true });
  assert.equal(game.stateFor(asPlayer(a.playerId)).kind, 'quiz');
  // 일반 문제에는 미니게임 이벤트가 통하지 않는다.
  assert.deepEqual(game.submitStop(a.playerId, { questionIndex: 0, elapsedMs: 0 }), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(game.submitRps(a.playerId, { questionIndex: 0, hand: 'rock', betPct: 0 }), { ok: false, error: 'NOT_OPEN' });
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  game.answer(b.playerId, { questionIndex: 0, choiceId: 'q0b' });
  // reveal
  assert.deepEqual(Object.keys(game.stateFor(host)).sort(),
    ['code', 'correctChoiceId', 'counts', 'joinUrl', 'kind', 'phase', 'playerCount', 'question', 'questionCount', 'questionIndex', 'title']);
  assert.deepEqual(game.stateFor(asPlayer(a.playerId)).me,
    { playerId: a.playerId, nickname: '철수', score: 1000, choiceId: 'q0a', correct: true, gained: 1000, rank: 1, canAnswer: true });
  assert.deepEqual(game.players.get(a.playerId).last,
    { questionIndex: 0, choiceId: 'q0a', correct: true, gained: 1000, canAnswer: true, prevRank: null });

  // 이 기능이 들어가기 전의 스냅샷 모양(lastMini 없음)으로 만들어 복구한다.
  const old = JSON.parse(JSON.stringify(game.serialize()));
  assert.equal(old.lastMini, null);
  delete old.lastMini;
  assert.equal(findKey(old, ['type', 'kind', 'targetMs']), null);
  const next = reboot(ctx);
  assert.equal(next.game.restore(old), true);
  assert.equal(next.game.phase, 'reveal');
  assert.equal(next.game.lastMini, null);
  const reveal = next.game.stateFor(host);
  assert.equal(reveal.kind, 'quiz');
  assert.deepEqual(reveal.counts, { q0a: 1, q0b: 1, q0c: 0 });
  assert.equal(reveal.correctChoiceId, 'q0a');
  next.game.next();
  const board = next.game.stateFor(host);
  assert.deepEqual(Object.keys(board).sort(),
    ['code', 'joinUrl', 'kind', 'phase', 'playerCount', 'questionCount', 'questionIndex', 'ranking', 'title']);
  assert.deepEqual(board.ranking.map((r) => [r.nickname, r.score, r.gained, r.rankDelta]), [['철수', 1000, 1000, 0], ['영희', 0, 0, 0]]);
  // lobby·podium·final에는 kind가 없다.
  next.game.next();
  next.clock.advance(3000 + 10000);
  next.game.next(); next.game.next();
  assert.equal(next.game.phase, 'podium');
  assert.equal('kind' in next.game.stateFor(host), false);
});

test('미니게임 스냅샷: lagMs가 없던 때의 스냅샷도 복구되고 진행자 기록의 lagMs는 null', async () => {
  const ctx = miniSetup([stopItem('s', 5000), ...sampleQuiz(1).questions]);
  const { game, clock } = ctx;
  const a = join(game, '철수');
  const b = join(game, '영희');
  openNext(ctx);
  clock.advance(5100);
  game.submitStop(a.playerId, { questionIndex: 0, elapsedMs: 5010 });
  game.submitStop(b.playerId, { questionIndex: 0, elapsedMs: 3000 });
  assert.equal(game.phase, 'reveal');
  await game.flush();
  // 옛 서버가 저장한 모양으로 되돌린다(records에 lagMs 없음).
  const old = await ctx.store.loadSnapshot();
  assert.deepEqual(old.lastMini.records.map((r) => r.lagMs), [90, 0]);
  for (const r of old.lastMini.records) delete r.lagMs;
  await ctx.store.saveSnapshot(old);

  const next = reboot(ctx);
  assert.equal(await next.game.restoreFromStore(), true);
  assert.equal(next.game.phase, 'reveal');
  const withoutLag = (state) => ({ ...state, mini: { ...state.mini, records: state.mini.records.map(({ lagMs, ...rest }) => rest) } });
  const restoredHost = next.game.stateFor(host);
  assert.deepEqual(restoredHost.mini.records.map((r) => [r.nickname, r.elapsedMs, r.source, r.lagMs]),
    [['철수', 5010, 'client', null], ['영희', 5100, 'server', null]]);
  assert.deepEqual(JSON.parse(JSON.stringify(withoutLag(restoredHost))), JSON.parse(JSON.stringify(withoutLag(game.stateFor(host)))));
  for (const p of [a, b]) {
    assert.deepEqual(JSON.parse(JSON.stringify(next.game.stateFor(asPlayer(p.playerId)))), JSON.parse(JSON.stringify(game.stateFor(asPlayer(p.playerId)))));
  }
  // 복구한 서버에서 계속 진행된다.
  assert.deepEqual(next.game.next(), { ok: true, phase: 'leaderboard' });
  assert.deepEqual(next.game.stateFor(host).ranking.map((r) => [r.nickname, r.score]), [['철수', STOP_MAX], ['영희', STOP_MIN]]);
  next.game.stop();
});

test('미니게임이 섞인 게임 완주: 일반 문제 -> 멈추기 -> 가위바위보 -> 시상, 직전 순위 대비 변동', () => {
  const ctx = miniSetup([...sampleQuiz(1).questions, stopItem('s'), rpsItem('r')], { house: 'paper' });
  const { game, clock } = ctx;
  const a = join(game, '철수');
  const b = join(game, '영희');
  openNext(ctx);
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' }); // 1000
  game.answer(b.playerId, { questionIndex: 0, choiceId: 'q0b' }); // 0
  game.next();
  openNext(ctx);
  clock.advance(7770);
  game.submitStop(b.playerId, { questionIndex: 1, elapsedMs: 7770 }); // 멈추기 1위
  game.submitStop(a.playerId, { questionIndex: 1, elapsedMs: 7770 - STOP_TOLERANCE_LATE_MS }); // 허용 오차 경계(안) -> 보낸 값, 멈추기 꼴찌
  const aBefore = 1000 + STOP_MIN;
  assert.deepEqual([scoreOf(game, a.playerId), scoreOf(game, b.playerId)], [aBefore, STOP_MAX]);
  assert.ok(aBefore > STOP_MAX, '가위바위보 전에는 철수가 1위');
  game.next();
  openNext(ctx);
  game.submitRps(a.playerId, { questionIndex: 2, hand: 'rock', betPct: 100 }); // 올인 패: 전부 잃는다
  game.submitRps(b.playerId, { questionIndex: 2, hand: 'scissors', betPct: 50 }); // 50% 승
  const bWin = rpsStake(STOP_MAX, 50);
  assert.equal(game.phase, 'reveal');
  game.next();
  assert.deepEqual(game.stateFor(host).ranking.map((r) => [r.rank, r.nickname, r.score, r.gained, r.rankDelta]), [
    [1, '영희', STOP_MAX + bWin, bWin, 1], [2, '철수', 0, -aBefore, -1],
  ]);
  // 동점 규칙용 값은 일반 문제에서만 쌓였다.
  assert.equal(game.players.get(a.playerId).correctCount, 1);
  assert.equal(game.players.get(b.playerId).correctCount, 0);
  assert.deepEqual(game.next(), { ok: true, phase: 'podium' });
  game.next(); game.next(); game.next(); game.next();
  assert.equal(game.phase, 'final');
  assert.deepEqual(game.stateFor(host).ranking.map((r) => [r.nickname, r.score]), [['영희', STOP_MAX + bWin], ['철수', 0]]);
});

// ------------------------------------------------------------------ 진행 중 종료·새 게임 (DEV-010)

/** 참가자 2명(가·나)이 있는 게임을 주어진 단계까지 진행한다. open 단계는 가만 제출한 상태다. */
const MID_STAGES = {
  intro: {
    // 두 번째 항목의 intro(점수가 쌓여 있고 직전 스냅샷은 순위표)
    items: () => sampleQuiz(2).questions,
    advance(ctx, a, b) {
      openNext(ctx);
      ctx.game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
      ctx.game.answer(b.playerId, { questionIndex: 0, choiceId: 'q0b' });
      ctx.game.next();
      assert.deepEqual(ctx.game.next(), { ok: true, phase: 'intro' });
    },
    phase: 'intro',
    timers: 2,
  },
  'open(quiz)': {
    items: () => sampleQuiz(2).questions,
    advance(ctx, a) {
      openNext(ctx);
      ctx.clock.advance(1500);
      assert.deepEqual(ctx.game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' }), { ok: true });
    },
    phase: 'open',
    timers: 2,
  },
  'open(stop)': {
    items: () => [stopItem('s', 7770), ...sampleQuiz(1).questions],
    advance(ctx, a) {
      openNext(ctx);
      ctx.clock.advance(7000);
      assert.deepEqual(ctx.game.submitStop(a.playerId, { questionIndex: 0, elapsedMs: 7000 }), { ok: true });
    },
    phase: 'open',
    timers: 2,
  },
  'open(rps)': {
    items: () => [rpsItem('r'), ...sampleQuiz(1).questions],
    advance(ctx, a) {
      openNext(ctx);
      ctx.clock.advance(1500);
      assert.deepEqual(ctx.game.submitRps(a.playerId, { questionIndex: 0, hand: 'rock', betPct: 0 }), { ok: true });
    },
    phase: 'open',
    timers: 2,
  },
  reveal: {
    items: () => sampleQuiz(2).questions,
    advance(ctx, a, b) {
      openNext(ctx);
      ctx.game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
      ctx.game.answer(b.playerId, { questionIndex: 0, choiceId: 'q0b' });
    },
    phase: 'reveal',
    timers: 0,
  },
  leaderboard: {
    items: () => [stopItem('s', 3000), ...sampleQuiz(1).questions],
    advance(ctx, a, b) {
      openNext(ctx);
      ctx.clock.advance(3000);
      ctx.game.submitStop(a.playerId, { questionIndex: 0, elapsedMs: 3000 });
      ctx.game.submitStop(b.playerId, { questionIndex: 0, elapsedMs: 3000 });
      ctx.game.next();
    },
    phase: 'leaderboard',
    timers: 0,
  },
  podium: {
    items: () => sampleQuiz(1).questions,
    advance(ctx, a, b) {
      openNext(ctx);
      ctx.game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
      ctx.game.answer(b.playerId, { questionIndex: 0, choiceId: 'q0b' });
      ctx.game.next();
      ctx.game.next();
      ctx.game.next();
    },
    phase: 'podium',
    timers: 0,
  },
};

function midGame(stage) {
  const spec = MID_STAGES[stage];
  const ctx = miniSetup(spec.items());
  const a = join(ctx.game, '가');
  const b = join(ctx.game, '나');
  spec.advance(ctx, a, b);
  assert.equal(ctx.game.phase, spec.phase, stage);
  assert.equal(ctx.clock.timers.length, spec.timers, `${stage}: 종료 전 타이머 수`);
  return { ...ctx, a, b, oldCode: ctx.game.code, oldIndex: ctx.game.questionIndex };
}

/** 옛 참가자 id로 보내는 제출은 종류와 무관하게 전부 NOT_JOINED여야 한다. */
function assertOldSubmissionsRejected(game, playerIds, index, label) {
  const NOT_JOINED = { ok: false, error: 'NOT_JOINED' };
  for (const id of playerIds) {
    for (const questionIndex of [index, 0, -1]) {
      assert.deepEqual(game.answer(id, { questionIndex, choiceId: 'q0a' }), NOT_JOINED, `${label}: answer`);
      assert.deepEqual(game.submitStop(id, { questionIndex, elapsedMs: 7770 }), NOT_JOINED, `${label}: submitStop`);
      assert.deepEqual(game.submitRps(id, { questionIndex, hand: 'rock', betPct: 100 }), NOT_JOINED, `${label}: submitRps`);
    }
  }
}

test('진행 중 게임 종료: intro·open(문제/멈추기/가위바위보)·reveal·leaderboard·podium 어디서든 idle, 타이머 0개, 스냅샷 삭제, 이후 제출 거부', async () => {
  for (const stage of Object.keys(MID_STAGES)) {
    const ctx = midGame(stage);
    const { game, clock, events, store, a, b } = ctx;
    await game.flush();
    assert.notEqual(await store.loadSnapshot(), null, `${stage}: 종료 전에는 스냅샷이 있다`);
    events.length = 0;

    assert.deepEqual(game.end(), { ok: true }, stage);
    assert.equal(game.phase, 'idle', stage);
    assert.equal(game.round, null, `${stage}: 제출이 남지 않는다`);
    assert.equal(game.players.size, 0, stage);
    assert.equal(clock.timers.length, 0, `${stage}: 전환·감시 타이머가 남지 않는다`);
    assert.deepEqual(events.map((e) => e.name), ['reset', 'broadcast', 'players'], stage);

    // 진행자·옛 참가자·미입장 소켓 모두 idle. 참가자 쪽은 공통 필드만.
    assert.deepEqual(game.stateFor(host), {
      phase: 'idle', questionIndex: -1, questionCount: 0, playerCount: 0, title: '', code: null, joinUrl: null,
    }, stage);
    for (const view of [asPlayer(a.playerId), asPlayer(b.playerId), { role: 'player', playerId: null }]) {
      assert.deepEqual(game.stateFor(view), { phase: 'idle', questionIndex: -1, questionCount: 0, playerCount: 0, title: '' }, stage);
    }
    assert.deepEqual(game.playerList(), [], stage);
    assert.deepEqual(game.progress(), { answered: 0, total: 0 }, stage);

    assertOldSubmissionsRejected(game, [a.playerId, b.playerId], ctx.oldIndex, stage);
    // 옛 코드·옛 토큰으로는 돌아올 수 없다.
    assert.deepEqual(game.join({ code: ctx.oldCode, nickname: '가', playerToken: a.playerToken }), { ok: false, error: 'NO_GAME' }, stage);
    assert.deepEqual(game.next(), { ok: false, error: 'NO_GAME' }, stage);
    assert.deepEqual(game.kick(a.playerId), { ok: false, error: 'NOT_FOUND' }, stage);

    await game.flush();
    assert.equal(await store.loadSnapshot(), null, `${stage}: 스냅샷이 지워진다`);

    // 남은 제한 시간·감시 주기가 지나도 아무 일도 일어나지 않는다.
    events.length = 0;
    clock.advance(120000);
    assert.equal(game.phase, 'idle', stage);
    assert.deepEqual(events, [], `${stage}: 종료 뒤 뒤늦은 전환·전송이 없다`);
    assert.equal(clock.timers.length, 0, stage);
    await game.flush();
    assert.equal(await store.loadSnapshot(), null, stage);
    // 재시작해도 끝난 게임이 되살아나지 않는다.
    const restarted = new Game({ store, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    assert.equal(await restarted.restoreFromStore(), false, stage);
    assert.equal(restarted.phase, 'idle', stage);

    // 한 번 더 종료해도 그대로다.
    assert.deepEqual(game.end(), { ok: true }, stage);
    assert.equal(game.phase, 'idle', stage);
  }
});

test('진행 중 새 게임 만들기: 어느 단계에서든 새 코드의 빈 대기실, 타이머 0개, 새 lobby 스냅샷, 옛 참가자 제출 거부', async () => {
  for (const stage of Object.keys(MID_STAGES)) {
    const ctx = midGame(stage);
    const { game, clock, events, store, a, b } = ctx;
    await game.flush();
    events.length = 0;
    const quiz = sampleQuiz(3, 10);

    const created = game.create(quiz);
    assert.equal(created.ok, true, stage);
    assert.match(created.code, /^\d{4}$/, stage);
    assert.notEqual(created.code, ctx.oldCode, `${stage}: 코드가 바뀐다`);
    assert.equal(game.phase, 'lobby', stage);
    assert.equal(game.round, null, `${stage}: 제출이 남지 않는다`);
    assert.equal(game.players.size, 0, stage);
    assert.equal(clock.timers.length, 0, `${stage}: 전환·감시 타이머가 남지 않는다`);
    assert.equal(events[0].name, 'reset', `${stage}: 소켓-참가자 연결을 먼저 끊는다`);
    assert.ok(events.some((e) => e.name === 'broadcast'), stage);

    const h = game.stateFor(host);
    assert.deepEqual(h, {
      phase: 'lobby', questionIndex: -1, questionCount: 3, playerCount: 0, title: '테스트 퀴즈',
      code: created.code, joinUrl: `https://example.test/?code=${created.code}`,
    }, stage);
    // 옛 참가자는 새 게임의 참가자가 아니다(me 없이 공통 필드만).
    for (const view of [asPlayer(a.playerId), asPlayer(b.playerId), { role: 'player', playerId: null }]) {
      assert.deepEqual(game.stateFor(view), { phase: 'lobby', questionIndex: -1, questionCount: 3, playerCount: 0, title: '테스트 퀴즈' }, stage);
    }
    assertOldSubmissionsRejected(game, [a.playerId, b.playerId], ctx.oldIndex, stage);
    assert.deepEqual(game.join({ code: ctx.oldCode, nickname: '가', playerToken: a.playerToken }), { ok: false, error: 'BAD_CODE' }, stage);

    await game.flush();
    const saved = await store.loadSnapshot();
    assert.deepEqual(
      [saved.phase, saved.code, saved.questionIndex, saved.podiumStep, saved.joinSeq, saved.players, saved.lastCounts, saved.lastMini, saved.kickedTokens, saved.kickedNames],
      ['lobby', created.code, -1, 0, 0, [], null, null, [], []],
      `${stage}: 스냅샷은 새 게임의 대기실`,
    );
    assert.equal(saved.quiz.questions.length, 3, stage);

    // 옛 게임의 남은 제한 시간이 지나도 새 게임은 대기실 그대로다.
    events.length = 0;
    clock.advance(120000);
    assert.equal(game.phase, 'lobby', stage);
    assert.deepEqual(events, [], `${stage}: 옛 게임의 뒤늦은 전환·전송이 없다`);
    assert.equal(clock.timers.length, 0, stage);

    // 옛 토큰을 들고 새 코드로 들어오면 0점의 새 참가자다(점수·제출이 넘어오지 않는다).
    const again = game.join({ code: created.code, nickname: '가', playerToken: a.playerToken });
    assert.equal(again.ok, true, stage);
    assert.equal(again.resumed, false, stage);
    assert.notEqual(again.playerId, a.playerId, stage);
    assert.deepEqual(game.stateFor(asPlayer(again.playerId)).me, { playerId: again.playerId, nickname: '가', score: 0 }, stage);
    assert.deepEqual(game.answer(again.playerId, { questionIndex: 0, choiceId: 'q0a' }), { ok: false, error: 'NOT_OPEN' }, stage);
    assertOldSubmissionsRejected(game, [a.playerId, b.playerId], ctx.oldIndex, stage);

    // 새 게임은 처음부터 정상 진행된다.
    assert.deepEqual(game.next(), { ok: true, phase: 'intro' }, stage);
    assert.equal(game.questionIndex, 0, stage);
    clock.advance(3000);
    assert.equal(game.phase, 'open', stage);
    assert.equal(clock.timers.length, 2, stage);
    assert.deepEqual(game.progress(), { answered: 0, total: 1 }, stage);
    assert.deepEqual(game.answer(again.playerId, { questionIndex: 0, choiceId: 'q0a' }), { ok: true }, stage);
    assert.equal(game.phase, 'reveal', stage);
    assert.equal(game.stateFor(asPlayer(again.playerId)).me.score, game.stateFor(asPlayer(again.playerId)).me.gained, stage);
    game.stop();
  }
});

// ------------------------------------------------------------------ 정답 공개 뒤 자동 순위표 전환

/** revealAutoMs를 켠 게임. items를 주면 그 항목들로, 아니면 일반 문제 questions개로 만든다. */
function autoSetup(options = {}) {
  const { questions = 2, items, store = createMemoryStore() } = options;
  // undefined를 그대로 넘겨 보는 테스트가 있어 키가 있는지로 판단한다.
  const revealAutoMs = 'revealAutoMs' in options ? options.revealAutoMs : 2000;
  const clock = new FakeClock();
  const game = new Game({
    store, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, revealAutoMs,
    randomInt: () => 0,
  });
  const events = [];
  for (const name of ['broadcast', 'players', 'progress', 'kicked', 'reset']) {
    game.on(name, (payload) => events.push({ name, payload }));
  }
  const quiz = items ? { title: '자동 전환', questions: items } : sampleQuiz(questions, 10);
  assert.equal(game.create(quiz).ok, true);
  return { clock, game, events, quiz, store };
}

const broadcasts = (ctx) => ctx.events.filter((e) => e.name === 'broadcast').length;

test('자동 전환: 일반 문제 reveal 뒤 설정 시간에 leaderboard로 넘어가고, leaderboard에서는 진행자 입력 없이는 넘어가지 않는다', () => {
  const ctx = autoSetup({ revealAutoMs: 2000, questions: 2 });
  const { game, clock } = ctx;
  const a = join(game, '철수');
  const b = join(game, '영희');
  openNext(ctx);
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  game.answer(b.playerId, { questionIndex: 0, choiceId: 'q0b' });
  assert.equal(game.phase, 'reveal');
  assert.equal(clock.timers.length, 1, '자동 전환 타이머 하나만 걸려 있다');

  // autoNextMs: 진행자·참가자 공통, 매번 현재 시각으로 계산
  assert.equal(game.stateFor(host).autoNextMs, 2000);
  assert.equal(game.stateFor(asPlayer(a.playerId)).autoNextMs, 2000);
  clock.advance(700);
  assert.equal(game.stateFor(host).autoNextMs, 1300);
  assert.equal(game.stateFor(asPlayer(b.playerId)).autoNextMs, 1300);
  clock.advance(1299);
  assert.equal(game.phase, 'reveal');
  assert.equal(game.stateFor(host).autoNextMs, 1);

  const before = broadcasts(ctx);
  clock.advance(1);
  assert.equal(game.phase, 'leaderboard');
  assert.equal(game.questionIndex, 0);
  assert.equal(broadcasts(ctx), before + 1, '전환 때 state를 한 번 다시 보낸다');
  assert.equal(clock.timers.length, 0);
  assert.equal('autoNextMs' in game.stateFor(host), false);

  // 순위표에서는 아무리 기다려도 그대로다.
  clock.advance(10 * 60 * 1000);
  assert.equal(game.phase, 'leaderboard');
  assert.equal(game.questionIndex, 0);
  assert.equal(broadcasts(ctx), before + 1);

  // 마지막 문제도 같다: reveal -> 자동 -> leaderboard -> 버튼으로 podium
  assert.deepEqual(game.next({ from: 'leaderboard', questionIndex: 0 }), { ok: true, phase: 'intro' });
  clock.advance(3000);
  game.answer(a.playerId, { questionIndex: 1, choiceId: 'q1a' });
  game.answer(b.playerId, { questionIndex: 1, choiceId: 'q1a' });
  assert.equal(game.phase, 'reveal');
  clock.advance(2000);
  assert.equal(game.phase, 'leaderboard');
  assert.equal(game.questionIndex, 1);
  clock.advance(60 * 1000);
  assert.equal(game.phase, 'leaderboard');
  assert.deepEqual(game.next({ from: 'leaderboard', questionIndex: 1 }), { ok: true, phase: 'podium' });
  clock.advance(60 * 1000);
  assert.equal(game.phase, 'podium');
  assert.equal(clock.timers.length, 0);
});

test('자동 전환: 시간 초과로 reveal이 된 경우에도 걸리고, 그 전에 진행자가 누르면 즉시 넘어가며 남은 타이머가 발화하지 않는다', () => {
  const ctx = autoSetup({ revealAutoMs: 3000, questions: 2 });
  const { game, clock } = ctx;
  join(game, '철수');
  openNext(ctx);
  clock.advance(10000); // 아무도 답하지 않고 시간 종료
  assert.equal(game.phase, 'reveal');
  assert.equal(game.stateFor(host).autoNextMs, 3000);
  clock.advance(1000);

  assert.deepEqual(game.next({ from: 'reveal', questionIndex: 0 }), { ok: true, phase: 'leaderboard' });
  assert.equal(clock.timers.length, 0, '자동 전환 타이머가 지워졌다');
  assert.equal(game.revealAutoAt, null);
  const before = broadcasts(ctx);
  clock.advance(60 * 1000);
  assert.equal(game.phase, 'leaderboard');
  assert.equal(game.questionIndex, 0);
  assert.equal(broadcasts(ctx), before);

  // 다음 문제의 intro·open에서 옛 타이머가 끼어들지 않고, 새 reveal에는 새로 걸린다.
  openNext(ctx);
  assert.equal(game.questionIndex, 1);
  assert.equal('autoNextMs' in game.stateFor(host), false);
  clock.advance(9999);
  assert.equal(game.phase, 'open');
  clock.advance(1);
  assert.equal(game.phase, 'reveal');
  assert.equal(game.stateFor(host).autoNextMs, 3000);
  clock.advance(3000);
  assert.equal(game.phase, 'leaderboard');
});

test('자동 전환: host:next의 from·questionIndex가 지금 단계·문항과 다르면 넘기지 않고 stale을 돌려준다', () => {
  const ctx = autoSetup({ revealAutoMs: 2000, questions: 3 });
  const { game, clock } = ctx;
  const a = join(game, '철수');

  // 값이 맞으면 평소대로, 틀리면 그대로
  assert.deepEqual(game.next({ from: 'reveal', questionIndex: -1 }), { ok: true, phase: 'lobby', stale: true });
  assert.deepEqual(game.next({ from: 'lobby', questionIndex: 0 }), { ok: true, phase: 'lobby', stale: true });
  assert.deepEqual(game.next({ from: 'lobby', questionIndex: -1 }), { ok: true, phase: 'intro' });
  clock.advance(3000);
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  assert.equal(game.phase, 'reveal');

  // 자동 전환 직후에 도착한 "reveal에서 누른" 클릭: 순위표를 건너뛰지 않는다.
  clock.advance(2000);
  assert.equal(game.phase, 'leaderboard');
  const before = broadcasts(ctx);
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(game.next({ from: 'reveal', questionIndex: 0 }), { ok: true, phase: 'leaderboard', stale: true });
  }
  assert.equal(game.phase, 'leaderboard');
  assert.equal(game.questionIndex, 0);
  assert.equal(broadcasts(ctx), before, '무시한 클릭은 state를 다시 보내지 않는다');
  assert.equal(clock.timers.length, 0);

  // from만, questionIndex만 와도 각각 검사한다.
  assert.deepEqual(game.next({ from: 'reveal' }), { ok: true, phase: 'leaderboard', stale: true });
  assert.deepEqual(game.next({ questionIndex: 1 }), { ok: true, phase: 'leaderboard', stale: true });
  assert.equal(game.questionIndex, 0);

  // 지난 문항의 순위표에서 누른 클릭이 다음 문항의 순위표를 넘기지 않는다.
  assert.deepEqual(game.next({ from: 'leaderboard', questionIndex: 0 }), { ok: true, phase: 'intro' });
  clock.advance(3000);
  game.answer(a.playerId, { questionIndex: 1, choiceId: 'q1a' });
  // reveal에서 연타: 첫 번째만 넘기고 나머지는 stale
  assert.deepEqual(game.next({ from: 'reveal', questionIndex: 1 }), { ok: true, phase: 'leaderboard' });
  assert.deepEqual(game.next({ from: 'reveal', questionIndex: 1 }), { ok: true, phase: 'leaderboard', stale: true });
  assert.deepEqual(game.next({ from: 'leaderboard', questionIndex: 0 }), { ok: true, phase: 'leaderboard', stale: true });
  assert.equal(game.questionIndex, 1);

  // 값이 없으면 기존 동작 그대로
  assert.deepEqual(game.next(), { ok: true, phase: 'intro' });
  assert.equal(game.questionIndex, 2);
  assert.deepEqual(game.next({}), { ok: true, phase: 'intro' });

  // 게임이 없으면 from이 있어도 NO_GAME
  game.end();
  assert.deepEqual(game.next({ from: 'reveal', questionIndex: 2 }), { ok: false, error: 'NO_GAME' });
});

test('자동 전환: 미니게임(멈추기·가위바위보) reveal에는 걸리지 않고 autoNextMs도 없다', () => {
  const ctx = autoSetup({ revealAutoMs: 2000, items: [stopItem('s', 5000), rpsItem('r'), ...sampleQuiz(1).questions] });
  const { game, clock } = ctx;
  const a = join(game, '철수');
  const views = [host, asPlayer(a.playerId)];

  for (const [index, submit] of [
    [0, () => game.submitStop(a.playerId, { questionIndex: 0, elapsedMs: 100 })],
    [1, () => game.submitRps(a.playerId, { questionIndex: 1, hand: 'rock', betPct: 0 })],
  ]) {
    openNext(ctx);
    clock.advance(100);
    assert.deepEqual(submit(), { ok: true });
    assert.equal(game.phase, 'reveal');
    assert.equal(game.questionIndex, index);
    assert.equal(clock.timers.length, 0, `미니게임 ${index}: 타이머가 없다`);
    assert.equal(game.revealAutoAt, null);
    for (const v of views) assert.equal(findKey(game.stateFor(v), ['autoNextMs']), null);
    clock.advance(10 * 60 * 1000);
    assert.equal(game.phase, 'reveal', `미니게임 ${index}: 자동으로 넘어가지 않는다`);
    assert.deepEqual(game.next({ from: 'reveal', questionIndex: index }), { ok: true, phase: 'leaderboard' });
  }

  // 같은 게임의 일반 문제에는 걸린다.
  openNext(ctx);
  game.answer(a.playerId, { questionIndex: 2, choiceId: 'q0a' });
  assert.equal(game.phase, 'reveal');
  for (const v of views) assert.equal(game.stateFor(v).autoNextMs, 2000);
  clock.advance(2000);
  assert.equal(game.phase, 'leaderboard');
});

test('자동 전환: reveal에서 게임 종료·새 게임·프로세스 종료(stop) 뒤에는 남은 타이머가 발화하지 않는다', () => {
  const toReveal = () => {
    const ctx = autoSetup({ revealAutoMs: 2000, questions: 2 });
    const a = join(ctx.game, '철수');
    openNext(ctx);
    ctx.game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
    assert.equal(ctx.game.phase, 'reveal');
    assert.equal(ctx.clock.timers.length, 1);
    ctx.clock.advance(500);
    return ctx;
  };

  // 게임 종료
  let ctx = toReveal();
  ctx.game.end();
  assert.equal(ctx.clock.timers.length, 0);
  let before = broadcasts(ctx);
  ctx.clock.advance(60 * 1000);
  assert.equal(ctx.game.phase, 'idle');
  assert.equal(broadcasts(ctx), before);

  // 새 게임 만들기: 새 대기실이 옛 타이머로 바뀌지 않는다.
  ctx = toReveal();
  assert.equal(ctx.game.create(ctx.quiz).ok, true);
  assert.equal(ctx.clock.timers.length, 0);
  assert.equal(ctx.game.revealAutoAt, null);
  before = broadcasts(ctx);
  ctx.clock.advance(60 * 1000);
  assert.equal(ctx.game.phase, 'lobby');
  assert.equal(ctx.game.questionIndex, -1);
  assert.equal(broadcasts(ctx), before);

  // 프로세스 종료: 타이머만 지우고 단계는 그대로(스냅샷은 reveal), state에 autoNextMs가 남지 않는다.
  ctx = toReveal();
  ctx.game.stop();
  assert.equal(ctx.clock.timers.length, 0);
  ctx.clock.advance(60 * 1000);
  assert.equal(ctx.game.phase, 'reveal');
  assert.equal('autoNextMs' in ctx.game.stateFor(host), false);

  // 저장소 전체 삭제(discard)
  ctx = toReveal();
  ctx.game.discard();
  assert.equal(ctx.clock.timers.length, 0);
  ctx.clock.advance(60 * 1000);
  assert.equal(ctx.game.phase, 'idle');
});

test('자동 전환: reveal(일반 문제)에서 복구되면 전체 길이로 다시 걸리고, 스냅샷 형식은 그대로다', async () => {
  const ctx = autoSetup({ revealAutoMs: 2000, items: [...sampleQuiz(1).questions, stopItem('s', 5000)] });
  const { game, clock } = ctx;
  const a = join(game, '철수');
  openNext(ctx);
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  assert.equal(game.phase, 'reveal');
  clock.advance(1500); // 자동 전환 0.5초 전에 재시작
  await game.flush();
  game.stop();

  // 스냅샷에는 자동 전환과 관련된 필드가 없다(버전·필드 그대로).
  const saved = await ctx.store.loadSnapshot();
  assert.equal(saved.version, 1);
  assert.deepEqual(Object.keys(saved).sort(), [
    'code', 'joinSeq', 'kickedNames', 'kickedTokens', 'lastCounts', 'lastMini', 'phase', 'players',
    'podiumStep', 'questionIndex', 'quiz', 'savedAt', 'version',
  ]);
  assert.equal(findKey(saved, ['autoNextMs', 'revealAutoAt', 'revealAutoMs']), null);

  const boot = (revealAutoMs) => {
    const c = new FakeClock(clock.t + 5000);
    const g = new Game({ store: ctx.store, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, revealAutoMs });
    return { clock: c, game: g };
  };

  const next = boot(2000);
  assert.equal(await next.game.restoreFromStore(), true);
  assert.equal(next.game.phase, 'reveal');
  assert.equal(next.clock.timers.length, 1);
  assert.equal(next.game.stateFor(host).autoNextMs, 2000, '남은 시간이 아니라 전체 길이로 다시 건다');
  next.clock.advance(1999);
  assert.equal(next.game.phase, 'reveal');
  next.clock.advance(1);
  assert.equal(next.game.phase, 'leaderboard');
  assert.equal(next.game.questionIndex, 0);
  await next.game.flush();
  next.game.stop();

  // leaderboard에서 복구되면 걸리지 않는다.
  const board = boot(2000);
  assert.equal(await board.game.restoreFromStore(), true);
  assert.equal(board.game.phase, 'leaderboard');
  assert.equal(board.clock.timers.length, 0);
  // 미니게임 reveal에서 복구돼도 걸리지 않는다.
  board.game.next();
  board.clock.advance(3000);
  board.game.join({ code: board.game.code, nickname: 'x', playerToken: a.playerToken });
  assert.deepEqual(board.game.submitStop(a.playerId, { questionIndex: 1, elapsedMs: 100 }), { ok: true });
  assert.equal(board.game.phase, 'reveal');
  await board.game.flush();
  board.game.stop();
  const mini = boot(2000);
  assert.equal(await mini.game.restoreFromStore(), true);
  assert.equal(mini.game.phase, 'reveal');
  assert.equal(mini.game.kind, 'stop');
  assert.equal(mini.clock.timers.length, 0);
  assert.equal(findKey(mini.game.stateFor(host), ['autoNextMs']), null);
  mini.clock.advance(60 * 1000);
  assert.equal(mini.game.phase, 'reveal');
});

test('자동 전환: 꺼져 있으면(기본) 타이머도 autoNextMs 필드도 없고 진행자가 눌러야 넘어간다', async () => {
  for (const revealAutoMs of [undefined, 0, -1, 1.5, '2000', null, NaN]) {
    const ctx = autoSetup({ revealAutoMs, questions: 1 });
    const { game, clock } = ctx;
    const a = join(game, '철수');
    openNext(ctx);
    game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
    assert.equal(game.phase, 'reveal');
    assert.equal(clock.timers.length, 0, `revealAutoMs=${String(revealAutoMs)}`);
    for (const v of [host, asPlayer(a.playerId)]) assert.equal(findKey(game.stateFor(v), ['autoNextMs']), null);
    clock.advance(10 * 60 * 1000);
    assert.equal(game.phase, 'reveal');
    // 꺼진 채로 복구해도 걸리지 않는다.
    await game.flush();
    const next = reboot(ctx);
    assert.equal(await next.game.restoreFromStore(), true);
    assert.equal(next.game.phase, 'reveal');
    assert.equal(next.clock.timers.length, 0);
    assert.deepEqual(game.next({ from: 'reveal', questionIndex: 0 }), { ok: true, phase: 'leaderboard' });
  }
});

test('자동 전환: reveal 이전 단계(lobby·intro·open)와 이후 단계의 state에는 autoNextMs가 없다', () => {
  const ctx = autoSetup({ revealAutoMs: 2000, questions: 1 });
  const { game, clock } = ctx;
  const a = join(game, '철수');
  const views = [host, asPlayer(a.playerId), { role: 'player', playerId: null }];
  const none = (label) => {
    for (const v of views) assert.equal(findKey(game.stateFor(v), ['autoNextMs']), null, label);
  };
  none('lobby');
  game.next();
  none('intro');
  clock.advance(3000);
  none('open');
  game.answer(a.playerId, { questionIndex: 0, choiceId: 'q0a' });
  assert.equal(game.stateFor(host).autoNextMs, 2000);
  // 입장하지 않은 소켓에는 공통 필드만 간다.
  assert.equal('autoNextMs' in game.stateFor(views[2]), false);
  clock.advance(2000);
  none('leaderboard');
  game.next();
  none('podium');
  game.next(); game.next(); game.next(); game.next();
  assert.equal(game.phase, 'final');
  none('final');
});

test('자동 전환 설정: createApp 옵션 > env REVEAL_AUTO_MS > 기본 2000, 0 또는 500~30000만 받고 그 밖은 기본값과 경고', () => {
  const { resolveRevealAutoMs } = require('../../server/app');
  const run = (option, env) => {
    const warnings = [];
    const value = resolveRevealAutoMs(option, env, { warn: (m) => warnings.push(m) });
    return [value, warnings.length];
  };
  // 기본
  assert.deepEqual(run(undefined, {}), [2000, 0]);
  assert.deepEqual(run(undefined, { REVEAL_AUTO_MS: '' }), [2000, 0]);
  assert.deepEqual(run(null, { REVEAL_AUTO_MS: '  ' }), [2000, 0]);
  // env
  assert.deepEqual(run(undefined, { REVEAL_AUTO_MS: '0' }), [0, 0]);
  assert.deepEqual(run(undefined, { REVEAL_AUTO_MS: '500' }), [500, 0]);
  assert.deepEqual(run(undefined, { REVEAL_AUTO_MS: ' 1500 ' }), [1500, 0]);
  assert.deepEqual(run(undefined, { REVEAL_AUTO_MS: '30000' }), [30000, 0]);
  // 옵션이 env보다 먼저
  assert.deepEqual(run(0, { REVEAL_AUTO_MS: '5000' }), [0, 0]);
  assert.deepEqual(run(800, { REVEAL_AUTO_MS: '5000' }), [800, 0]);
  assert.deepEqual(run(800, { REVEAL_AUTO_MS: 'abc' }), [800, 0]);
  // 범위 밖·형식 오류 -> 기본값 + 경고 1번
  for (const bad of ['499', '30001', '-1', '1.5', '2e3', 'abc', '2000ms', '0x10']) {
    assert.deepEqual(run(undefined, { REVEAL_AUTO_MS: bad }), [2000, 1], `env ${bad}`);
  }
  for (const bad of [499, 30001, -1, 1.5, NaN, Infinity, 'abc', true, {}]) {
    assert.deepEqual(run(bad, {}), [2000, 1], `옵션 ${String(bad)}`);
  }
});
