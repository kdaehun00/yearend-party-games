'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const scoring = require('../../server/scoring');

const {
  scoreFor, rankPlayers, stopElapsed, stopResults, rpsStake, rpsOutcome, rpsDelta,
  RPS_BET_OPTIONS, RPS_MIN_STAKE, STOP_MAX_SCORE, STOP_MIN_SCORE,
  STOP_TOLERANCE_EARLY_MS: EARLY, STOP_TOLERANCE_LATE_MS: LATE,
} = scoring;

test('점수: 즉시 정답 1000, 마감 직전 500, 중간은 선형', () => {
  assert.equal(scoreFor(true, 0, 20000), 1000);
  assert.equal(scoreFor(true, 20000, 20000), 500);
  assert.equal(scoreFor(true, 10000, 20000), 750);
  assert.equal(scoreFor(true, 5000, 20000), 875);
});

test('점수: 반올림', () => {
  // 500 + 500 * (1 - 1/3) = 833.33 -> 833, 500 + 500 * (1 - 2/3) = 666.67 -> 667
  assert.equal(scoreFor(true, 1000, 3000), 833);
  assert.equal(scoreFor(true, 2000, 3000), 667);
  assert.equal(scoreFor(true, 1, 20000), 1000);
  assert.equal(scoreFor(true, 19999, 20000), 500);
});

test('점수: 경과 시간은 [0, durationMs]로 자른다', () => {
  assert.equal(scoreFor(true, -500, 20000), 1000);
  assert.equal(scoreFor(true, 99999, 20000), 500);
  assert.equal(scoreFor(true, NaN, 20000), 1000);
});

test('점수: 오답·미응답은 0', () => {
  assert.equal(scoreFor(false, 0, 20000), 0);
  assert.equal(scoreFor(false, 20000, 20000), 0);
});

const p = (playerId, score, correctCount, correctTimeMs, joinOrder) => ({
  playerId, score, correctCount, correctTimeMs, joinOrder,
});
const order = (list) => rankPlayers(list).map((x) => x.playerId);

test('순위 1단계: 총점 높은 순', () => {
  assert.deepEqual(order([p('a', 100, 5, 10, 1), p('b', 200, 1, 99999, 2)]), ['b', 'a']);
});

test('순위 2단계: 총점이 같으면 정답 수 많은 순', () => {
  assert.deepEqual(order([p('a', 1500, 2, 100, 1), p('b', 1500, 3, 99999, 2)]), ['b', 'a']);
});

test('순위 3단계: 정답 수도 같으면 정답 누적 응답 시간 짧은 순', () => {
  assert.deepEqual(order([p('a', 1500, 2, 9000, 1), p('b', 1500, 2, 8999, 2)]), ['b', 'a']);
});

test('순위 4단계: 전부 같으면 입장 빠른 순', () => {
  assert.deepEqual(order([p('a', 0, 0, 0, 7), p('b', 0, 0, 0, 3), p('c', 0, 0, 0, 5)]), ['b', 'c', 'a']);
});

test('순위: 공동 순위 없이 1..n, 입력은 바꾸지 않는다', () => {
  const input = [p('a', 0, 0, 0, 2), p('b', 0, 0, 0, 1), p('c', 500, 1, 3, 3), p('d', 500, 1, 3, 4)];
  const copy = JSON.parse(JSON.stringify(input));
  const ranked = rankPlayers(input);
  assert.deepEqual(ranked.map((x) => x.rank), [1, 2, 3, 4]);
  assert.deepEqual(ranked.map((x) => x.playerId), ['c', 'd', 'b', 'a']);
  assert.deepEqual(input, copy);
  assert.deepEqual(rankPlayers([]), []);
});

// ------------------------------------------------------------------ 미니게임

test('미니게임 상수: 판돈 선택지, 최소 판돈, 7.77 배점 범위', () => {
  assert.deepEqual(RPS_BET_OPTIONS, [0, 25, 50, 100]);
  assert.equal(RPS_MIN_STAKE, 300);
  assert.equal(STOP_MAX_SCORE, 1000);
  assert.equal(STOP_MIN_SCORE, 100);
  assert.equal(scoring.STOP_TARGET_DEFAULT_MS, 7770);
  assert.equal(scoring.STOP_EXTRA_MS, 5000);
  assert.equal(scoring.STOP_HIDE_AFTER_MS, 2000);
});

const stopOf = (list, targetMs = 7770) => stopResults(list.map(([id, elapsedMs]) => ({ id, elapsedMs })), targetMs)
  .map((r) => [r.id, r.rank, r.gained, r.errorMs]);

test('7.77 배점: 오차 절댓값 순으로 1위 1000, 꼴찌 100, 사이는 선형', () => {
  assert.deepEqual(stopOf([['a', 9000], ['b', 7812], ['c', 7700], ['d', 7770]]), [
    ['d', 1, 1000, 0], ['b', 2, 700, 42], ['c', 3, 400, -70], ['a', 4, 100, 1230],
  ]);
  // 반올림: N=8이면 2위는 1000 - 900/7 = 871.43 -> 871
  const eight = stopOf(Array.from({ length: 8 }, (_, i) => [`p${i}`, 7770 + i]));
  assert.deepEqual(eight.map((r) => r[2]), [1000, 871, 743, 614, 486, 357, 229, 100]);
});

test('7.77 배점: 기록자가 1명이면 1000, 0명이면 빈 배열, 2명이면 1000과 100', () => {
  assert.deepEqual(stopOf([['a', 12000]]), [['a', 1, 1000, 4230]]);
  assert.deepEqual(stopOf([]), []);
  assert.deepEqual(stopOf([['a', 7000], ['b', 7771]]).map((r) => [r[0], r[2]]), [['b', 1000], ['a', 100]]);
});

test('7.77 배점: 오차가 같으면(이르든 늦든) 같은 순위·같은 점수, 다음 순위는 건너뛴다', () => {
  assert.deepEqual(stopOf([['a', 7700], ['b', 7840], ['c', 7780], ['d', 9500]]), [
    ['c', 1, 1000, 10], ['a', 2, 700, -70], ['b', 2, 700, 70], ['d', 4, 100, 1730],
  ]);
  // 전원 동률이면 전원 1위 1000점
  assert.deepEqual(stopOf([['a', 7771], ['b', 7769], ['c', 7771]]).map((r) => [r[1], r[2]]), [[1, 1000], [1, 1000], [1, 1000]]);
  // 공동 1위 둘 다음은 3위(꼴찌) 100점
  assert.deepEqual(stopOf([['a', 7770], ['b', 7770], ['c', 8000]]).map((r) => [r[1], r[2]]), [[1, 1000], [1, 1000], [3, 100]]);
});

test('7.77 배점: 입력을 바꾸지 않고 추가 필드는 그대로 실어 준다', () => {
  const input = [{ elapsedMs: 8000, source: 'server', tag: 1 }, { elapsedMs: 7770, source: 'client', tag: 2 }];
  const copy = JSON.parse(JSON.stringify(input));
  const out = stopResults(input, 7770);
  assert.deepEqual(input, copy);
  assert.deepEqual(out.map((r) => [r.tag, r.source]), [[2, 'client'], [1, 'server']]);
});

test('7.77 측정값 채택: 허용 오차(-EARLY ~ +LATE) 안이면 클라이언트 값, 밖이면 서버 값. lagMs = 서버 값 − 채택 값', () => {
  const d = 12770;
  const c = 7770;
  assert.deepEqual(stopElapsed(c, 7800, d), { elapsedMs: c, source: 'client', lagMs: 30 });
  // 경계: 서버 - 클라이언트 = LATE 는 안, LATE + 1 은 밖
  assert.deepEqual(stopElapsed(c, c + LATE, d), { elapsedMs: c, source: 'client', lagMs: LATE });
  assert.deepEqual(stopElapsed(c, c + LATE + 1, d), { elapsedMs: c + LATE + 1, source: 'server', lagMs: 0 });
  // 경계: 서버 - 클라이언트 = -EARLY 는 안, -EARLY - 1 은 밖(클라이언트가 서버보다 앞선 값을 보냄)
  assert.deepEqual(stopElapsed(c, c - EARLY, d), { elapsedMs: c, source: 'client', lagMs: -EARLY });
  assert.deepEqual(stopElapsed(c, c - EARLY - 1, d), { elapsedMs: c - EARLY - 1, source: 'server', lagMs: 0 });
  // 범위 밖 값, 숫자가 아닌 값
  assert.deepEqual(stopElapsed(-1, 50, d), { elapsedMs: 50, source: 'server', lagMs: 0 });
  assert.deepEqual(stopElapsed(d + 1, d, d), { elapsedMs: d, source: 'server', lagMs: 0 });
  assert.deepEqual(stopElapsed(NaN, 3000, d), { elapsedMs: 3000, source: 'server', lagMs: 0 });
  assert.deepEqual(stopElapsed(Infinity, 3000, d), { elapsedMs: 3000, source: 'server', lagMs: 0 });
  assert.deepEqual(stopElapsed('7770', 7800, d).source, 'client'); // 형식 검증은 game.submitStop이 한다
  // 소수는 정수 ms로 반올림(lagMs도 정수), 서버 값은 [0, durationMs]로 자른다
  assert.deepEqual(stopElapsed(7770.4, 7800.4, d), { elapsedMs: 7770, source: 'client', lagMs: 30 });
  assert.deepEqual(stopElapsed(0, 99999, d), { elapsedMs: d, source: 'server', lagMs: 0 });
  assert.deepEqual(stopElapsed(0, 0, d), { elapsedMs: 0, source: 'client', lagMs: 0 });
});

test('7.77 허용 오차 상수: 이른 쪽 100ms, 늦는 쪽 400ms(F-1: 값 조작 여지를 줄이려 1500에서 축소)', () => {
  assert.equal(EARLY, 100);
  assert.equal(LATE, 400);
});

test('가위바위보 판돈: 0%는 0, 그 외는 max(floor(점수 × %), 300)', () => {
  assert.equal(rpsStake(4000, 0), 0);
  assert.equal(rpsStake(0, 0), 0);
  assert.equal(rpsStake(4000, 25), 1000);
  assert.equal(rpsStake(4000, 50), 2000);
  assert.equal(rpsStake(4000, 100), 4000);
  assert.equal(rpsStake(1333, 25), 333); // floor(333.25)
  assert.equal(rpsStake(1199, 25), 300); // floor(299.75) = 299 -> 최소 판돈
  assert.equal(rpsStake(1000, 25), 300);
  assert.equal(rpsStake(0, 100), 300);
  assert.equal(rpsStake(100, 100), 300);
});

test('가위바위보 승부: 바위 > 가위 > 보 > 바위', () => {
  const table = {
    rock: { rock: 'tie', paper: 'lose', scissors: 'win' },
    paper: { rock: 'win', paper: 'tie', scissors: 'lose' },
    scissors: { rock: 'lose', paper: 'win', scissors: 'tie' },
  };
  for (const hand of Object.keys(table)) {
    for (const house of Object.keys(table[hand])) {
      assert.equal(rpsOutcome(hand, house), table[hand][house], `${hand} vs ${house}`);
    }
  }
});

test('가위바위보 증감: 승 +판돈, 패 -min(판돈, 점수), 무 0, 점수는 음수가 되지 않는다', () => {
  assert.equal(rpsDelta(4000, 2000, 'win'), 2000);
  assert.equal(rpsDelta(4000, 2000, 'lose'), -2000);
  assert.equal(rpsDelta(4000, 4000, 'lose'), -4000);
  assert.equal(rpsDelta(4000, 2000, 'tie'), 0);
  assert.equal(rpsDelta(4000, 2000, null), 0);
  // 최소 판돈이 점수보다 클 때: 이기면 +300, 지면 가진 만큼만
  assert.equal(rpsDelta(100, 300, 'win'), 300);
  assert.equal(rpsDelta(100, 300, 'lose'), -100);
  assert.equal(rpsDelta(0, 300, 'win'), 300);
  assert.ok(Object.is(rpsDelta(0, 300, 'lose'), 0), '-0이 아니라 0');
  assert.equal(rpsDelta(500, 0, 'win'), 0);
  assert.ok(Object.is(rpsDelta(500, 0, 'lose'), 0));
});
