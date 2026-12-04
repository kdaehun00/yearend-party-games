'use strict';

// 진행자 순위표 연출 계획(public/js/board.js). 브라우저 전역을 쓰지 않는 순수 모듈이라 그대로 불러 검증한다.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, '..', '..', 'public', 'js', 'board.js')).href);

/** [nickname, score, gained, rankDelta] 목록을 서버 ranking 모양으로 만든다(순위는 순서대로 1부터). */
const ranking = (rows) => rows.map(([nickname, score, gained, rankDelta], i) => ({
  rank: i + 1, playerId: `p-${nickname}`, nickname, score, gained, rankDelta,
}));
const by = (plan) => Object.fromEntries(plan.rows.map((r) => [r.nickname, r]));
const slots = (plan, key) => plan.rows.map((r) => r[key]).sort((a, b) => a - b);

test('첫 항목: 모두 0점에서 시작하고 자리는 그대로다', async () => {
  const { planBoard } = await load();
  const plan = planBoard(ranking([['a', 900, 900, 0], ['b', 700, 700, 0], ['c', 0, 0, 0]]), 10);
  assert.equal(plan.moved, false);
  assert.equal(plan.total, 3);
  assert.deepEqual(plan.rows.map((r) => [r.nickname, r.from, r.to, r.prevScore, r.score]), [
    ['a', 0, 0, 0, 900], ['b', 1, 1, 0, 700], ['c', 2, 2, 0, 0],
  ]);
  assert.ok(plan.rows.every((r) => !r.enters && !r.leaves));
});

test('추월: 직전 순위 = rank + rankDelta, 직전 점수 = score - gained', async () => {
  const { planBoard } = await load();
  // 직전: b(1000) a(900) c(800) → 지금: c 가 두 계단 올라 1위
  const plan = planBoard(ranking([['c', 1700, 900, 2], ['b', 1500, 500, -1], ['a', 900, 0, -1]]), 10);
  const r = by(plan);
  assert.equal(plan.moved, true);
  assert.deepEqual([r.c.from, r.c.to, r.c.prevRank, r.c.prevScore], [2, 0, 3, 800]);
  assert.deepEqual([r.b.from, r.b.to, r.b.prevRank, r.b.prevScore], [0, 1, 1, 1000]);
  assert.deepEqual([r.a.from, r.a.to, r.a.prevRank, r.a.prevScore], [1, 2, 2, 900]);
});

test('음수 gained(가위바위보): 직전 점수가 더 높고 아래로 내려간다', async () => {
  const { planBoard } = await load();
  const plan = planBoard(ranking([['b', 1300, 300, 1], ['a', 500, -1000, -1]]), 10);
  const r = by(plan);
  assert.deepEqual([r.a.from, r.a.to, r.a.prevScore, r.a.gained], [0, 1, 1500, -1000]);
  assert.deepEqual([r.b.from, r.b.to, r.b.prevScore], [1, 0, 1000]);
});

test('동률: 현재 자리는 서버가 준 순서 그대로, 직전 순위가 같으면 직전 점수 → 현재 순서로 가른다', async () => {
  const { planBoard } = await load();
  const rows = [
    { rank: 1, playerId: 'a', nickname: 'a', score: 1000, gained: 500, rankDelta: 1 },
    { rank: 1, playerId: 'b', nickname: 'b', score: 1000, gained: 400, rankDelta: 1 },
    { rank: 3, playerId: 'c', nickname: 'c', score: 900, gained: 0, rankDelta: -2 },
    { rank: 3, playerId: 'd', nickname: 'd', score: 900, gained: 900, rankDelta: 1 },
    { rank: 3, playerId: 'e', nickname: 'e', score: 900, gained: 900, rankDelta: 1 },
  ];
  const plan = planBoard(rows, 10);
  assert.deepEqual(plan.rows.map((r) => r.nickname), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(plan.rows.map((r) => r.to), [0, 1, 2, 3, 4]);
  const r = by(plan);
  // 직전: c(1위, 900) → a·b(2위: 직전 점수 b 600 > a 500) → d·e(4위, 0점 동점: 현재 순서)
  assert.deepEqual([r.c.from, r.b.from, r.a.from, r.d.from, r.e.from], [0, 1, 2, 3, 4]);
  assert.deepEqual([r.a.rank, r.b.rank, r.c.rank], [1, 1, 3]);
});

test('정답 공개 뒤 입장자: rankDelta 0, gained 0 이라 점수 변화 없이 현재 순위 자리에서 시작한다', async () => {
  const { planBoard } = await load();
  const plan = planBoard(ranking([['a', 1000, 500, 1], ['b', 900, 0, -1], ['new', 0, 0, 0]]), 10);
  const r = by(plan);
  assert.deepEqual([r.new.from, r.new.to, r.new.prevScore, r.new.score], [2, 2, 0, 0]);
  assert.deepEqual([r.a.from, r.b.from], [1, 0]);
});

test('강퇴로 직전 순위에 빈 번호가 있어도 자리는 0부터 연속이다', async () => {
  const { planBoard } = await load();
  // 직전 1위가 강퇴됐다: 남은 사람의 직전 순위는 2, 3, 4 (1 이 비었다)
  const plan = planBoard(ranking([['c', 2000, 1000, 3], ['a', 1500, 0, 0], ['b', 1200, 0, 0]]), 10);
  const r = by(plan);
  assert.deepEqual(slots(plan, 'from'), [0, 1, 2]);
  assert.deepEqual([r.a.from, r.b.from, r.c.from], [0, 1, 2]);
  assert.deepEqual([r.c.to, r.a.to, r.b.to], [0, 1, 2]);
  // 직전 순위 값이 겹쳐도 깨지지 않는다(직전 점수 → 현재 순서로 가른다)
  const dup = planBoard(ranking([['x', 500, 0, 1], ['y', 400, 0, 0], ['z', 300, 100, -1]]), 10);
  assert.deepEqual(slots(dup, 'from'), [0, 1, 2]);
  assert.deepEqual(by(dup).x.from, 0);
});

test('11명 이상: 직전 상위 limit 명으로 시작하고, 새로 든 행은 enters, 밀려난 행은 leaves', async () => {
  const { planBoard } = await load();
  // 직전 순서 p1..p12. p12 가 1위로 올라오고(11계단), p11 이 10위로 올라온다. p9·p10 이 밀려난다.
  const rows = [
    ['p12', 5000, 4900, 11],
    ...Array.from({ length: 8 }, (_, i) => [`p${i + 1}`, 4000 - i * 100, 0, -1]),
    ['p11', 3150, 3000, 1],
    ['p9', 3100, 0, -2],
    ['p10', 3000, 0, -2],
  ];
  const plan = planBoard(ranking(rows), 10);
  const r = by(plan);
  assert.equal(plan.total, 12);
  assert.equal(plan.rows.length, 12);
  assert.equal(plan.moved, true);
  assert.deepEqual([r.p12.from, r.p12.to, r.p12.enters, r.p12.leaves], [11, 0, true, false]);
  assert.deepEqual([r.p11.from, r.p11.to, r.p11.enters, r.p11.leaves], [10, 9, true, false]);
  assert.deepEqual([r.p9.from, r.p9.to, r.p9.enters, r.p9.leaves], [8, 10, false, true]);
  assert.deepEqual([r.p10.from, r.p10.to, r.p10.enters, r.p10.leaves], [9, 11, false, true]);
  assert.deepEqual([r.p1.from, r.p1.to, r.p1.enters, r.p1.leaves], [0, 1, false, false]);
  // 화면에 남는 행은 limit 개, 처음 보이는 행도 limit 개
  assert.equal(plan.rows.filter((x) => !x.leaves).length, 10);
  assert.equal(plan.rows.filter((x) => !x.enters).length, 10);
  // 현재 자리 순으로 온다
  assert.deepEqual(plan.rows.map((x) => x.to), [...Array(12).keys()]);

  // 화면 밖에서만 움직이는 행은 계획에 없다
  const far = planBoard(ranking([
    ...Array.from({ length: 10 }, (_, i) => [`t${i}`, 9000 - i * 100, 0, 0]),
    ['u', 500, 100, 1], ['v', 450, 0, -1],
  ]), 10);
  assert.equal(far.rows.length, 10);
  assert.equal(far.moved, false);
  assert.equal(far.total, 12);
});

test('모양이 어긋난 입력에도 죽지 않는다', async () => {
  const { planBoard } = await load();
  assert.deepEqual(planBoard(null, 10), { rows: [], total: 0, moved: false });
  assert.deepEqual(planBoard([], 10), { rows: [], total: 0, moved: false });
  const plan = planBoard([null, { playerId: 'a', nickname: 'a', score: '300' }, { playerId: 'b', nickname: 'b', rank: 2, score: 100, gained: 'x', rankDelta: null }, 7], 10);
  assert.equal(plan.total, 2);
  assert.deepEqual(plan.rows.map((r) => [r.nickname, r.rank, r.from, r.to, r.prevScore, r.score, r.gained]), [
    ['a', 1, 0, 0, 300, 300, 0], ['b', 2, 1, 1, 100, 100, 0],
  ]);
  // 입력을 고치지 않는다
  const input = ranking([['a', 100, 100, 0]]);
  const copy = JSON.parse(JSON.stringify(input));
  planBoard(input, 10);
  assert.deepEqual(input, copy);
});

/* ---------- 참가자 휴대폰: 앞사람과의 차이 ---------- */

test('gapInfo 중간 순위: 바로 앞 사람과의 점수 차', async () => {
  const { gapInfo } = await load();
  const list = ranking([['a', 2000, 0, 0], ['b', 1500, 0, 0], ['c', 1380, 0, 0], ['d', 100, 0, 0]]);
  assert.deepEqual(gapInfo(list, 'p-c'), { rank: 3, total: 4, other: { rank: 2, nickname: 'b' }, gap: 120, leading: false });
  assert.deepEqual(gapInfo(list, 'p-d'), { rank: 4, total: 4, other: { rank: 3, nickname: 'c' }, gap: 1280, leading: false });
  // 상위 5명 밖이어도 전체 목록에서 앞사람을 찾는다
  const many = ranking(Array.from({ length: 8 }, (_, i) => [`n${i}`, 8000 - i * 250, 0, 0]));
  assert.deepEqual(gapInfo(many, 'p-n6'), { rank: 7, total: 8, other: { rank: 6, nickname: 'n5' }, gap: 250, leading: false });
});

test('gapInfo 1위: 2위와의 차이로 선두', async () => {
  const { gapInfo } = await load();
  const list = ranking([['a', 2000, 0, 0], ['b', 1500, 0, 0], ['c', 1380, 0, 0]]);
  assert.deepEqual(gapInfo(list, 'p-a'), { rank: 1, total: 3, other: { rank: 2, nickname: 'b' }, gap: 500, leading: true });
});

test('gapInfo 동점: gap 0 (순위는 서버가 준 순서 그대로)', async () => {
  const { gapInfo } = await load();
  const list = ranking([['a', 1000, 0, 0], ['b', 1000, 0, 0], ['c', 1000, 0, 0]]);
  assert.deepEqual(gapInfo(list, 'p-b'), { rank: 2, total: 3, other: { rank: 1, nickname: 'a' }, gap: 0, leading: false });
  assert.deepEqual(gapInfo(list, 'p-a'), { rank: 1, total: 3, other: { rank: 2, nickname: 'b' }, gap: 0, leading: true });
  // 모두 0점(첫 문제를 전원이 틀림)
  const zero = ranking([['a', 0, 0, 0], ['b', 0, 0, 0]]);
  assert.equal(gapInfo(zero, 'p-b').gap, 0);
});

test('gapInfo 혼자이거나 내 id 가 목록에 없으면 null', async () => {
  const { gapInfo } = await load();
  assert.equal(gapInfo(ranking([['a', 500, 500, 0]]), 'p-a'), null);
  const list = ranking([['a', 2000, 0, 0], ['b', 1500, 0, 0]]);
  assert.equal(gapInfo(list, 'p-x'), null);
  assert.equal(gapInfo(list, undefined), null);
  assert.equal(gapInfo(list, null), null);
  assert.equal(gapInfo(null, 'p-a'), null);
  assert.equal(gapInfo([], 'p-a'), null);
});

test('gapInfo 순위 번호가 비어 있어도(강퇴 등) 서버가 준 번호와 목록 순서를 따른다', async () => {
  const { gapInfo } = await load();
  // 2위가 빠져 번호가 1, 3, 4 로 온 경우: 앞사람은 목록의 바로 앞 항목이고 번호는 그 항목의 rank 다
  const list = [
    { rank: 1, playerId: 'a', nickname: 'a', score: 3000 },
    { rank: 3, playerId: 'c', nickname: 'c', score: 2000 },
    { rank: 4, playerId: 'd', nickname: 'd', score: 1700 },
  ];
  assert.deepEqual(gapInfo(list, 'd'), { rank: 4, total: 3, other: { rank: 3, nickname: 'c' }, gap: 300, leading: false });
  assert.deepEqual(gapInfo(list, 'c'), { rank: 3, total: 3, other: { rank: 1, nickname: 'a' }, gap: 1000, leading: false });
  assert.deepEqual(gapInfo(list, 'a'), { rank: 1, total: 3, other: { rank: 3, nickname: 'c' }, gap: 1000, leading: true });
  // rank 가 없거나 모양이 어긋난 항목이 섞여도 죽지 않는다
  const odd = [null, { playerId: 'a', nickname: 'a', score: '900' }, 7, { playerId: 'b', score: 'x' }];
  assert.deepEqual(gapInfo(odd, 'b'), { rank: 2, total: 2, other: { rank: 1, nickname: 'a' }, gap: 900, leading: false });
  assert.deepEqual(gapInfo(odd, 'a'), { rank: 1, total: 2, other: { rank: 2, nickname: '' }, gap: 900, leading: true });
  // 입력을 고치지 않는다
  const copy = JSON.parse(JSON.stringify(list));
  gapInfo(list, 'c');
  assert.deepEqual(list, copy);
});

test('andParticle: 받침이 있으면 "과", 없으면 "와"', async () => {
  const { andParticle } = await load();
  assert.equal(andParticle('눈사람'), '과');
  assert.equal(andParticle('루돌프'), '와');
  assert.equal(andParticle('핫초코 '), '와');
  assert.equal(andParticle('참가자1'), '과');
  assert.equal(andParticle('참가자2'), '와');
  assert.equal(andParticle('Rudolph'), '와');
  assert.equal(andParticle(''), '와');
  assert.equal(andParticle(null), '와');
});
