'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { scoreFor, rankPlayers } = require('../../server/scoring');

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
