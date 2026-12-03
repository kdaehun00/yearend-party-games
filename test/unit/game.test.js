'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Game, sanitizeNickname } = require('../../server/game');
const { createMemoryStore } = require('../../server/store');
const { FakeClock, sampleQuiz, findKey } = require('./helpers');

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
