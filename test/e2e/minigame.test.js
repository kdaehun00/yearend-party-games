'use strict';

// DEV-009 미니게임(7.77초 멈추기, 베팅 가위바위보) E2E. 실소켓으로 서버를 띄워 확인한다.
//  1) 일반 문제 + stop + rps가 섞인 게임 완주: 점수·순위가 테스트 쪽에서 따로 구현한 규칙과 일치, 공개 전 비노출
//  2) stop: 허용 오차 안팎, 조작 필드, 오류 코드
//  3) rps: 점수 비례 판돈(최소 판돈 상수 반영), 올인, 0%, 음수 방지, 0점자, 오류 코드
//  4) rps: 서버 손 분포(편향 없음)
//  5) open 중 재접속 복구
//  6) 프로세스 재시작(SIGKILL) 복구
//  7) 옛 quiz.json·옛 내보내기·옛 스냅샷 호환, 미니게임 포함 내보내기 왕복, 어드민 검증
//  8) stop 허용 오차를 이용한 기록 조작이 어디까지 되는지(현재 동작의 정량 기록)
//
// 규칙(배점·판돈·승패)의 계산식은 server/scoring.js를 가져다 쓰지 않고 아래에 따로 구현했다.
// 조정용 상수(배점 범위, 최소 판돈, 허용 오차)만 서버 값을 가져온다. 값 자체는 단위 테스트(scoring.test.js)가 고정한다.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const {
  STOP_TOLERANCE_EARLY_MS, STOP_TOLERANCE_LATE_MS, STOP_MAX_SCORE, STOP_MIN_SCORE, RPS_MIN_STAKE,
} = require('../../server/scoring');
const {
  startInProcess, startProcess, tmpDir, client, phase, adminApi, fakeImage, openGame, joinPlayer,
  expectedScore, findKeys, sleep,
} = require('./helpers');

// ------------------------------------------------------------------ 규칙의 독립 구현

const HANDS = ['rock', 'paper', 'scissors'];
const BEATS = { rock: 'scissors', scissors: 'paper', paper: 'rock' };
const BET_OPTIONS = [0, 25, 50, 100];
// 조정용 상수는 서버 값을 그대로 가져온다. 상수를 바꿔도 아래 기대값 계산이 따라간다.
const MIN_STAKE = RPS_MIN_STAKE; // 0이면 판돈은 점수 비례로만 정해진다
const STOP_MAX = STOP_MAX_SCORE;
const STOP_MIN = STOP_MIN_SCORE;
/** 멈추기: 기록자 n명 중 rank위의 점수 */
const stopPts = (rank, n) => (n === 1 ? STOP_MAX : Math.round(STOP_MAX - (STOP_MAX - STOP_MIN) * (rank - 1) / (n - 1)));
const TOL_EARLY_MS = STOP_TOLERANCE_EARLY_MS; // 서버 값 − 클라이언트 값 >= −TOL_EARLY_MS
const TOL_LATE_MS = STOP_TOLERANCE_LATE_MS; // 서버 값 − 클라이언트 값 <= TOL_LATE_MS
const STOP_EXTRA_MS = 5000;
const SLACK_MS = 60; // 같은 기기 안의 소켓 왕복·타이머 지연 여유

/** entries: [{ key, elapsedMs }] -> Map(key -> { rank, gained, errorMs, elapsedMs }) */
function expectStop(entries, targetMs) {
  const n = entries.length;
  return new Map(entries.map((e) => {
    const abs = Math.abs(e.elapsedMs - targetMs);
    const rank = 1 + entries.filter((o) => Math.abs(o.elapsedMs - targetMs) < abs).length;
    const gained = stopPts(rank, n);
    return [e.key, { rank, gained, errorMs: e.elapsedMs - targetMs, elapsedMs: e.elapsedMs }];
  }));
}

function expectRps(score, hand, betPct, house) {
  const stake = betPct === 0 ? 0 : Math.max(Math.floor(score * betPct / 100), MIN_STAKE);
  const outcome = hand === house ? 'tie' : (BEATS[hand] === house ? 'win' : 'lose');
  let delta = 0;
  if (outcome === 'win') delta = stake;
  if (outcome === 'lose') delta = 0 - Math.min(stake, score);
  return { stake, outcome, delta };
}

/**
 * 순위: 총점 -> 정답 수 -> 정답 누적 시간 -> 입장 순.
 * 정답 누적 시간은 서버만 정확히 알므로 테스트는 보낸 시각의 합(correctSentMs)으로 어림한다.
 * 그 차이가 너무 작아 순서를 장담할 수 없으면 테스트 설계 문제로 실패시킨다.
 */
function order(rows) {
  const sorted = [...rows].sort((a, b) => (b.score - a.score) || (b.correctCount - a.correctCount)
    || (a.correctSentMs - b.correctSentMs) || (a.joinOrder - b.joinOrder));
  for (let i = 1; i < sorted.length; i++) {
    const x = sorted[i - 1];
    const y = sorted[i];
    if (x.score !== y.score || x.correctCount !== y.correctCount || x.correctCount === 0) continue;
    assert.ok(Math.abs(x.correctSentMs - y.correctSentMs) >= 20, `테스트 설계 문제: ${x.name}·${y.name}의 정답 시간 차이가 너무 작다`);
  }
  return sorted;
}
const ranksOf = (rows) => new Map(order(rows).map((r, i) => [r.name, i + 1]));

// ------------------------------------------------------------------ 도구

const onlyKeys = (obj, allowed, label) => {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  assert.deepEqual(extra, [], `${label}: 허용하지 않은 필드 ${extra.join(',')}`);
};

async function seedItems(server, cookie, specs, title = '미니게임 E2E') {
  const call = adminApi(server.base, cookie);
  assert.equal((await call('PUT', '/api/admin/quiz/title', { title })).status, 200);
  const out = [];
  for (const [i, s] of specs.entries()) {
    let body;
    if (s.type === 'stop') body = { type: 'stop', targetMs: s.targetMs };
    else if (s.type === 'rps') body = { type: 'rps', timeLimitSec: s.timeLimitSec || 5 };
    else {
      body = {
        body: { text: `문제 ${i + 1}`, imageId: null },
        choices: [0, 1, 2, 3].map((c) => ({ text: `보기 ${i + 1}-${c + 1}`, imageId: null })),
        answerIndex: s.answerIndex || 0,
        timeLimitSec: s.timeLimitSec || 5,
      };
    }
    const res = await call('POST', '/api/admin/questions', body);
    assert.equal(res.status, 201, res.text);
    out.push(res.data);
  }
  return out;
}

/** 진행자를 idx번 항목의 open까지 넘긴다(lobby·reveal·leaderboard 어디서든). watchers도 open을 받을 때까지 기다린다. */
async function openItem(host, idx, watchers = [], ms = 12000) {
  if (host.last().phase === 'reveal') {
    await host.emit('host:next', {});
    await host.waitState(phase('leaderboard', idx - 1));
  }
  assert.deepEqual(await host.emit('host:next', {}), { ok: true, phase: 'intro' });
  await Promise.all([host, ...watchers].map((c) => c.waitState(phase('open', idx), ms)));
}

/** 실제 화면과 같은 방식의 시작 시각: open state를 처음 받은 순간 − (durationMs − remainingMs). */
function t0Of(c, idx) {
  // 입장 전에 받은 state에는 공통 필드만 있으므로 durationMs가 있는 첫 state를 쓴다.
  const s = c.states.find((x) => x.phase === 'open' && x.questionIndex === idx && typeof x.durationMs === 'number');
  assert.ok(s, `open(${idx}) state를 받지 못함`);
  return s.__at - (s.durationMs - s.remainingMs);
}

async function sleepUntil(at) {
  const wait = at - performance.now();
  if (wait > 0) await sleep(wait);
}

/** t0 기준 atMs에 player:stop을 보낸다. claim은 숫자 또는 (지금 경과 ms) => 값. */
async function sendStop(c, idx, atMs, claim, extra = {}) {
  const t0 = t0Of(c, idx);
  await sleepUntil(t0 + atMs);
  const sentMs = performance.now() - t0;
  const claimed = typeof claim === 'function' ? claim(Math.round(sentMs)) : claim;
  const ack = await c.emit('player:stop', { questionIndex: idx, elapsedMs: claimed, ...extra });
  return { ack, sentMs, ackMs: performance.now() - t0, claimed };
}

/** 진행자용 기록에서 lagMs만 뺀 사본(lagMs는 실제 전송 지연이라 값이 매번 다르다). */
const withoutLag = (records) => records.map(({ lagMs, ...rest }) => rest);

/**
 * 진행자용 기록의 lagMs(= 서버 측정 경과 − 채택한 기록)를 확인한다. sent는 sendStop의 반환값.
 * 서버 값을 쓴 기록은 0, 보낸 값을 쓴 기록은 허용 오차 안이고 (기록 + lagMs)가 실제 보낸 시각 근처다.
 */
function assertLag(record, sent, label) {
  assert.ok(Number.isInteger(record.lagMs), `${label}: lagMs는 정수(${record.lagMs})`);
  if (record.source === 'server') { assert.equal(record.lagMs, 0, `${label}: 서버 측정 기록의 lagMs는 0`); return; }
  assert.ok(record.lagMs >= -TOL_EARLY_MS && record.lagMs <= TOL_LATE_MS, `${label}: lagMs ${record.lagMs}는 허용 오차 안`);
  const serverMs = record.elapsedMs + record.lagMs;
  assert.ok(serverMs >= sent.sentMs - SLACK_MS && serverMs <= sent.ackMs + SLACK_MS,
    `${label}: 기록 + lagMs = ${serverMs}ms가 실제 보낸 시각(${Math.round(sent.sentMs)}~${Math.round(sent.ackMs)}ms) 근처여야 한다`);
}

async function answerQuiz(c, idx, choiceId, delayMs = 0) {
  const t0 = t0Of(c, idx);
  if (delayMs) await sleep(delayMs);
  const sentMs = performance.now() - t0;
  const ack = await c.emit('player:answer', { questionIndex: idx, choiceId });
  return { ack, sentMs, ackMs: performance.now() - t0 };
}

async function rejoin(t, server, code, old) {
  const c = client(t, server);
  await c.connected();
  const ack = await c.emit('player:join', { code, playerToken: old.token });
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal(ack.playerId, old.playerId);
  c.playerId = old.playerId;
  c.token = old.token;
  c.nickname = old.nickname;
  return c;
}

// ------------------------------------------------------------------ 공개 전 비노출 검사

const COMMON = ['phase', 'questionIndex', 'questionCount', 'playerCount', 'title'];
const PRE_REVEAL = ['idle', 'lobby', 'intro', 'open'];
// reveal 전 state의 어느 깊이에도 있으면 안 되는 이름.
const LEAK_KEYS = [
  'houseHand', 'records', 'movers', 'hands', 'outcomes', 'top', 'elapsedMs', 'errorMs', 'stopRank', 'source',
  'stake', 'outcome', 'gained', 'delta', 'rank', 'ranking', 'revealed', 'noRecordCount', 'recordCount',
  'correctChoiceId', 'counts', 'answerChoiceId', 'correct', 'choiceId',
];
const ME_BASE = ['playerId', 'nickname', 'score'];
const ME_OPEN = {
  quiz: [...ME_BASE, 'answeredChoiceId', 'canAnswer'],
  stop: [...ME_BASE, 'stopped', 'canAnswer'],
  rps: [...ME_BASE, 'hand', 'betPct', 'canAnswer'],
};
const MINI_KEYS = {
  intro: { stop: ['kind', 'targetMs'], rps: ['kind', 'betOptions', 'minStake'] },
  open: { stop: ['kind', 'targetMs', 'hideAfterMs'], rps: ['kind', 'betOptions', 'minStake'] },
};

/**
 * 한 소켓이 받은 전체 기록에서 reveal 전 페이로드를 허용 필드 목록으로 검사한다.
 *   kinds     항목별 종류
 *   own       { [questionIndex]: { hand, betPct } } 이 참가자가 낸 가위바위보(자기 것만 보여야 한다)
 *   unjoined  입장하지 않은 소켓이면 모든 단계에서 공통 필드만 받아야 한다
 * 반환: { checked, miniOpen } 검사한 페이로드 수와 그중 미니게임 open state 수
 */
function scanPreReveal(c, label, kinds, { own = {}, unjoined = false } = {}) {
  let checked = 0;
  let miniOpen = 0;
  for (const { event, payload } of c.log) {
    if (event === 'progress') {
      assert.equal(c.role, 'host', `${label}: progress는 진행자만 받는다`);
      onlyKeys(payload, ['answered', 'total'], `${label} progress`);
      checked += 1;
      continue;
    }
    if (event === 'players') {
      assert.equal(c.role, 'host', `${label}: players는 진행자만 받는다`);
      onlyKeys(payload, ['players'], `${label} players`);
      for (const p of payload.players) onlyKeys(p, ['playerId', 'nickname', 'connected'], `${label} players[]`);
      checked += 1;
      continue;
    }
    assert.equal(event, 'state', `${label}: 예상하지 못한 이벤트 ${event} ${JSON.stringify(payload)}`);
    const ph = payload.phase;
    const where = `${label} state(${ph}, 항목 ${payload.questionIndex})`;
    // 입장하지 않은 소켓(입장 전의 참가자 소켓 포함)은 어느 단계에서든 공통 필드만 받는다.
    const noMe = c.role !== 'host' && !payload.me;
    if (unjoined) assert.ok(noMe, `${where}: 입장하지 않았는데 me가 있음`);
    if (noMe) { onlyKeys(payload, COMMON, where); checked += PRE_REVEAL.includes(ph) ? 1 : 0; continue; }
    if (!PRE_REVEAL.includes(ph)) continue;
    checked += 1;
    assert.deepEqual(findKeys(payload, LEAK_KEYS), [], `${where}: 공개 전에 나가면 안 되는 필드`);
    const base = c.role === 'host' ? [...COMMON, 'code', 'joinUrl'] : [...COMMON, 'me'];
    if (ph === 'idle' || ph === 'lobby') {
      onlyKeys(payload, base, where);
      if (payload.me) onlyKeys(payload.me, ME_BASE, `${where}.me`);
      continue;
    }
    const kind = kinds[payload.questionIndex];
    assert.equal(payload.kind, kind, `${where}: kind`);
    const isMini = kind !== 'quiz';
    if (ph === 'intro') {
      onlyKeys(payload, [...base, 'kind', 'remainingMs', 'preload', ...(isMini ? ['mini'] : [])], where);
      if (payload.me) onlyKeys(payload.me, ME_BASE, `${where}.me`);
      if (isMini) onlyKeys(payload.mini, MINI_KEYS.intro[kind], `${where}.mini`);
      else assert.equal('mini' in payload, false, `${where}: 일반 문제에 mini`);
      continue;
    }
    // open
    onlyKeys(payload, [...base, 'kind', 'durationMs', 'remainingMs', isMini ? 'mini' : 'question', ...(c.role === 'host' ? ['progress'] : [])], where);
    if (payload.progress) onlyKeys(payload.progress, ['answered', 'total'], `${where}.progress`);
    if (payload.me) onlyKeys(payload.me, ME_OPEN[kind], `${where}.me`);
    if (!isMini) continue;
    miniOpen += 1;
    onlyKeys(payload.mini, MINI_KEYS.open[kind], `${where}.mini`);
    assert.equal(payload.mini.kind, kind);
    if (kind === 'rps') {
      assert.deepEqual(payload.mini.betOptions, BET_OPTIONS);
      assert.equal(payload.mini.minStake, MIN_STAKE);
      if (payload.me && payload.me.hand !== null) {
        const mine = own[payload.questionIndex];
        assert.ok(mine, `${where}: 내지 않았는데 me.hand가 있음`);
        assert.deepEqual([payload.me.hand, payload.me.betPct], [mine.hand, mine.betPct], `${where}: 본인 선택만 보여야 한다`);
      } else if (payload.me) {
        assert.equal(payload.me.betPct, null, `${where}: hand 없이 betPct`);
      }
    } else {
      assert.equal(payload.mini.hideAfterMs, 2000);
      if (payload.me) assert.equal(typeof payload.me.stopped, 'boolean');
    }
  }
  return { checked, miniOpen };
}

// ================================================================== 1) 혼합 게임 완주

test('혼합 게임 완주(일반 문제 + 멈추기 + 가위바위보): 점수·순위가 규칙과 일치하고 공개 전에는 아무것도 새지 않는다', { timeout: 120000 }, async (t) => {
  const server = await startInProcess(t);
  // 서버 손만 정해 둔다(뽑는 시점과 횟수는 실제 경로 그대로). 난수 경로 자체는 4)에서 본다.
  const houseQueue = ['rock', 'scissors', 'paper'];
  const draws = [];
  server.game.randomInt = (n) => {
    draws.push({ n, phase: server.game.phase, answered: server.game.round ? server.game.round.answers.size : null });
    return HANDS.indexOf(houseQueue.shift());
  };
  const { cookie } = await server.login();
  const T1 = 1000;
  const T5 = 1500;
  const items = await seedItems(server, cookie, [
    { type: 'quiz', answerIndex: 1 },
    { type: 'stop', targetMs: T1 },
    { type: 'rps', timeLimitSec: 5 },
    { type: 'quiz', answerIndex: 2 },
    { type: 'rps', timeLimitSec: 5 },
    { type: 'stop', targetMs: T5 },
    { type: 'rps', timeLimitSec: 5 },
  ]);
  const kinds = ['quiz', 'stop', 'rps', 'quiz', 'rps', 'stop', 'rps'];
  const answerOf = (i) => items[i].answerChoiceId;
  const wrongOf = (i) => items[i].choices.find((c) => c.id !== answerOf(i)).id;

  const host = client(t, server, { role: 'host', cookie });
  await host.connected();
  const lurker = client(t, server);
  const lurkerPolling = client(t, server, { transports: ['polling'] });
  await Promise.all([lurker.connected(), lurkerPolling.connected()]);
  const created = await host.emit('host:create', {});
  assert.equal(created.ok, true);
  const code = created.code;

  // 모델: 테스트가 따로 계산하는 점수판
  const model = new Map();
  const acks = []; // 미니게임 제출 ack 전부
  let joinSeq = 0;
  const add = async (name) => {
    const c = await joinPlayer(t, server, code, name);
    const row = { name, c, joinOrder: ++joinSeq, score: 0, correctCount: 0, correctSentMs: 0, here: true, own: {} };
    model.set(name, row);
    return row;
  };
  for (const name of ['A', 'B', 'C', 'D', 'E', 'F', 'H', 'G']) await add(name);
  const m = (name) => model.get(name);
  const live = () => [...model.values()].filter((r) => r.here);
  const liveClients = (names) => (names || live().map((r) => r.name)).map((n) => m(n).c);

  /** 순위표를 열고 진행자·참가자 state를 모델과 대조한다. before: 반영 전 순위, gained: 이름 -> 이번 증감 */
  async function checkLeaderboard(idx, before, gained) {
    await host.emit('host:next', {});
    const s = await host.waitState(phase('leaderboard', idx));
    const sorted = order([...model.values()]);
    const expected = sorted.map((r, i) => ({
      rank: i + 1,
      playerId: r.c.playerId,
      nickname: r.name,
      score: r.score,
      gained: gained.has(r.name) ? gained.get(r.name) : 0,
      rankDelta: idx === 0 || !before.has(r.name) ? 0 : before.get(r.name) - (i + 1),
    }));
    assert.deepEqual(s.ranking, expected, `항목 ${idx} 순위표`);
    assert.equal(s.kind, kinds[idx]);
    assert.ok(s.ranking.every((r) => r.score >= 0), '점수는 음수가 되지 않는다');
    for (const r of live()) {
      const ps = await r.c.waitState(phase('leaderboard', idx));
      assert.deepEqual(ps.ranking, expected, `${r.name}의 순위표`);
      assert.deepEqual(ps.me, { playerId: r.c.playerId, nickname: r.name, score: r.score, rank: sorted.indexOf(r) + 1 });
    }
    return s;
  }

  async function playQuiz(idx, plan) { // plan: 이름 -> 'correct' | 'wrong'
    const names = Object.keys(plan);
    await openItem(host, idx, liveClients());
    const sent = await Promise.all(names.map((n, i) => answerQuiz(m(n).c, idx, plan[n] === 'correct' ? answerOf(idx) : wrongOf(idx), i * 40)));
    for (const x of sent) assert.deepEqual(x.ack, { ok: true });
    const before = ranksOf([...model.values()]);
    const hs = await host.waitState(phase('reveal', idx));
    assert.equal(hs.kind, 'quiz');
    assert.equal(hs.correctChoiceId, answerOf(idx));
    assert.equal('mini' in hs, false, '일반 문제 reveal에는 mini가 없다');
    const gained = new Map();
    for (const [i, n] of names.entries()) {
      const s = await m(n).c.waitState(phase('reveal', idx));
      const correct = plan[n] === 'correct';
      const hi = expectedScore(correct, Math.max(0, sent[i].sentMs - SLACK_MS), 5000);
      const lo = expectedScore(correct, sent[i].ackMs + SLACK_MS, 5000);
      assert.equal(s.me.correct, correct);
      assert.ok(s.me.gained >= lo && s.me.gained <= hi, `${n} 문제 ${idx} 점수 ${s.me.gained} (예상 ${lo}~${hi})`);
      m(n).score += s.me.gained;
      if (correct) { m(n).correctCount += 1; m(n).correctSentMs += sent[i].sentMs; }
      gained.set(n, s.me.gained);
      assert.equal(s.me.score, m(n).score);
    }
    await checkLeaderboard(idx, before, gained);
  }

  /** plan: 이름 -> 보낼 값(ms). 모두 t0 + atMs에 보낸다(허용 오차 안이라 보낸 값이 그대로 기록이어야 한다). */
  async function playStop(idx, targetMs, atMs, plan, { duringOpen } = {}) {
    const names = Object.keys(plan);
    await openItem(host, idx, liveClients());
    const open = host.last();
    assert.deepEqual([open.kind, open.durationMs, open.mini], ['stop', targetMs + STOP_EXTRA_MS, { kind: 'stop', targetMs, hideAfterMs: 2000 }]);
    if (duringOpen) await duringOpen();
    const sent = await Promise.all(names.map((n) => sendStop(m(n).c, idx, atMs, plan[n])));
    for (const x of sent) { assert.deepEqual(x.ack, { ok: true }, 'ack에는 기록이 없다'); acks.push(x.ack); }
    const before = ranksOf([...model.values()]);
    const exp = expectStop(names.map((n) => ({ key: n, elapsedMs: plan[n] })), targetMs);

    const hs = await host.waitState(phase('reveal', idx));
    onlyKeys(hs, [...COMMON, 'code', 'joinUrl', 'kind', 'mini'], '진행자 stop reveal');
    // 오차 절댓값 순, 같으면 입장 순
    const expRecords = names
      .map((n) => ({ n, ...exp.get(n) }))
      .sort((a, b) => Math.abs(a.errorMs) - Math.abs(b.errorMs) || m(a.n).joinOrder - m(b.n).joinOrder)
      .map((r) => ({
        rank: r.rank, playerId: m(r.n).c.playerId, nickname: r.n, elapsedMs: r.elapsedMs, errorMs: r.errorMs, gained: r.gained, source: 'client',
      }));
    onlyKeys(hs.mini, ['kind', 'targetMs', 'records', 'noRecordCount'], '진행자 stop reveal.mini');
    // lagMs는 진행자 reveal의 records에만 허용한다(값은 실제 지연이라 따로 확인).
    for (const x of hs.mini.records) onlyKeys(x, ['rank', 'playerId', 'nickname', 'elapsedMs', 'errorMs', 'gained', 'source', 'lagMs'], '진행자 stop records[]');
    assert.deepEqual({ ...hs.mini, records: withoutLag(hs.mini.records) }, { kind: 'stop', targetMs, records: expRecords, noRecordCount: model.size - names.length });
    for (const x of hs.mini.records) assertLag(x, sent[names.indexOf(x.nickname)], `${x.nickname} stop`);

    const gained = new Map();
    for (const r of [...model.values()]) {
      const e = exp.get(r.name);
      if (e) { r.score += e.gained; gained.set(r.name, e.gained); }
    }
    const after = ranksOf([...model.values()]);
    for (const r of live()) {
      const s = await r.c.waitState(phase('reveal', idx));
      const e = exp.get(r.name);
      onlyKeys(s, [...COMMON, 'me', 'kind', 'mini'], `${r.name} stop reveal`);
      assert.deepEqual(s.mini, {
        kind: 'stop',
        targetMs,
        top: expRecords.slice(0, 3).map((x) => ({ rank: x.rank, nickname: x.nickname, elapsedMs: x.elapsedMs, errorMs: x.errorMs })),
        recordCount: names.length,
      }, `${r.name}의 stop 공개 화면`);
      assert.deepEqual(s.me, {
        playerId: r.c.playerId, nickname: r.name, score: r.score,
        elapsedMs: e ? e.elapsedMs : null, errorMs: e ? e.errorMs : null, stopRank: e ? e.rank : null,
        gained: e ? e.gained : 0, rank: after.get(r.name), canAnswer: r.lateFor !== idx,
      }, `${r.name}의 stop 결과`);
      assert.deepEqual(findKeys(s, ['lagMs']), [], `${r.name}: 참가자 state에는 lagMs가 없다`);
    }
    await checkLeaderboard(idx, before, gained);
    return { exp, hs };
  }

  /** plan: 이름 -> { hand, betPct } (없는 사람은 미제출). house: 정해 둔 서버 손. */
  async function playRps(idx, house, plan, { beforeLast } = {}) {
    const names = Object.keys(plan);
    await openItem(host, idx, liveClients());
    const open = host.last();
    assert.deepEqual([open.kind, open.durationMs, open.mini], ['rps', 5000, { kind: 'rps', betOptions: BET_OPTIONS, minStake: MIN_STAKE }]);
    const drawsBefore = draws.length;
    const submit = async (n) => {
      const ack = await m(n).c.emit('player:rps', { questionIndex: idx, ...plan[n] });
      assert.deepEqual(ack, { ok: true }, `${n} rps ack`);
      acks.push(ack);
      m(n).own[idx] = plan[n];
    };
    for (const n of names.slice(0, -1)) await submit(n);
    if (beforeLast) await beforeLast();
    assert.equal(draws.length, drawsBefore, '마지막 제출 전에는 서버 손을 뽑지 않는다');
    const waiting = live().filter((r) => r.lateFor !== idx && !plan[r.name]).length; // 접속 중인데 안 내는 사람
    await submit(names[names.length - 1]);

    const before = ranksOf([...model.values()]);
    const hs = await host.waitState(phase('reveal', idx), 9000);
    assert.equal(draws.length, drawsBefore + 1, '서버 손은 공개 때 한 번만 뽑는다');
    assert.deepEqual(draws[draws.length - 1], { n: 3, phase: 'open', answered: names.length });
    if (waiting > 0) {
      // 안 낸 사람이 있으면 제한 시간이 끝나야 공개된다.
      const elapsed = performance.now() - t0Of(host, idx);
      assert.ok(elapsed >= 5000 - SLACK_MS, `미제출자가 있는데 ${Math.round(elapsed)}ms에 공개됨`);
    }

    const hands = { rock: 0, paper: 0, scissors: 0 };
    const outcomes = { win: 0, lose: 0, tie: 0, none: model.size - names.length };
    const exp = new Map();
    const movers = [];
    for (const r of order([...model.values()]).sort((a, b) => a.joinOrder - b.joinOrder)) {
      const p = plan[r.name];
      if (!p) continue;
      const e = expectRps(r.score, p.hand, p.betPct, house);
      exp.set(r.name, { ...e, ...p });
      hands[p.hand] += 1;
      outcomes[e.outcome] += 1;
      if (e.delta !== 0) movers.push({ playerId: r.c.playerId, nickname: r.name, hand: p.hand, stake: e.stake, delta: e.delta });
    }
    movers.sort((a, b) => b.delta - a.delta); // 안정 정렬: 같으면 입장 순
    onlyKeys(hs, [...COMMON, 'code', 'joinUrl', 'kind', 'mini'], '진행자 rps reveal');
    assert.deepEqual(hs.mini, { kind: 'rps', houseHand: house, outcomes, hands, movers });

    const gained = new Map();
    for (const r of [...model.values()]) {
      const e = exp.get(r.name);
      if (e) { r.score += e.delta; gained.set(r.name, e.delta); }
    }
    const after = ranksOf([...model.values()]);
    for (const r of live()) {
      const s = await r.c.waitState(phase('reveal', idx));
      const e = exp.get(r.name);
      onlyKeys(s, [...COMMON, 'me', 'kind', 'mini'], `${r.name} rps reveal`);
      assert.deepEqual(s.mini, { kind: 'rps', houseHand: house, outcomes }, `${r.name}: 참가자에게는 hands·movers가 가지 않는다`);
      assert.deepEqual(s.me, {
        playerId: r.c.playerId, nickname: r.name, score: r.score,
        hand: e ? e.hand : null, betPct: e ? e.betPct : null, stake: e ? e.stake : 0, outcome: e ? e.outcome : null,
        gained: e ? e.delta : 0, rank: after.get(r.name), canAnswer: r.lateFor !== idx,
      }, `${r.name}의 rps 결과`);
    }
    await checkLeaderboard(idx, before, gained);
    return { exp, hs };
  }

  // ---- 항목 0: 일반 문제. A·B·D·F·G 정답, C·E·H 오답.
  await playQuiz(0, { A: 'correct', B: 'correct', D: 'correct', F: 'correct', G: 'correct', C: 'wrong', E: 'wrong', H: 'wrong' });

  // G는 여기서 접속이 끊긴다(순위표에는 남고, 이후 항목에서는 기다리지 않는다).
  m('G').c.socket.close();
  m('G').here = false;
  await sleep(80);

  // ---- 항목 1: 멈추기(목표 1.000초). 진행 중에 Z가 들어온다(참가 불가).
  const stop1 = await playStop(1, T1, 1070, { A: 1000, B: 1030, C: 960, D: 1100, E: 1050, F: 950, H: 1050 }, {
    duringOpen: async () => {
      await sleep(250);
      const z = await add('Z');
      z.lateFor = 1;
      const zs = await z.c.waitState(phase('open', 1));
      assert.deepEqual(zs.me, { playerId: z.c.playerId, nickname: 'Z', score: 0, stopped: false, canAnswer: false });
      const zAck = await z.c.emit('player:stop', { questionIndex: 1, elapsedMs: 1000 });
      assert.deepEqual(zAck, { ok: false, error: 'NOT_OPEN' }, '늦은 입장자는 참가할 수 없다');
      acks.push(zAck);
    },
  });
  // 손으로 매긴 순위와도 맞는지(오차 0, 30, 40, 50·50·50, 100 -> 1, 2, 3, 4·4·4, 7위. 600~300 배점이면 600, 550, 500, 450×3, 300)
  assert.deepEqual(['A', 'B', 'C', 'E', 'F', 'H', 'D'].map((n) => [stop1.exp.get(n).rank, stop1.exp.get(n).gained]),
    [1, 2, 3, 4, 4, 4, 7].map((rank) => [rank, stopPts(rank, 7)]));
  assert.deepEqual([stop1.exp.get('A').gained, stop1.exp.get('D').gained], [STOP_MAX, STOP_MIN]);
  assert.deepEqual(stop1.hs.mini.records.map((r) => r.nickname), ['A', 'B', 'C', 'E', 'F', 'H', 'D'], '동률은 입장 순');
  assert.equal(stop1.hs.mini.noRecordCount, 2, 'G(미접속)와 Z(늦은 입장)');

  // ---- 항목 2: 가위바위보(서버 손 바위).
  //   A 올인 승, B 올인 패, C 무, D 50% 승, E·F·H 올인 패(0점이 됨), Z 0점 올인 승(판돈은 최소 판돈뿐. 최소 판돈이 0이면 변동 없음)
  const scoreBeforeRps2 = new Map([...model.values()].map((r) => [r.name, r.score]));
  const rps2 = await playRps(2, 'rock', {
    A: { hand: 'paper', betPct: 100 },
    B: { hand: 'scissors', betPct: 100 },
    C: { hand: 'rock', betPct: 25 },
    D: { hand: 'paper', betPct: 50 },
    Z: { hand: 'paper', betPct: 100 },
    E: { hand: 'scissors', betPct: 100 },
    F: { hand: 'scissors', betPct: 100 },
    H: { hand: 'scissors', betPct: 100 },
  }, {
    beforeLast: async () => {
      // 일부가 낸 상태에서 W가 들어오면 전원에게 open state가 다시 나간다. 그 안에 남의 손이 없어야 한다(끝에서 전체 기록을 검사).
      const w = await add('W');
      w.lateFor = 2;
      const ws = await w.c.waitState(phase('open', 2));
      assert.deepEqual(ws.me, { playerId: w.c.playerId, nickname: 'W', score: 0, hand: null, betPct: null, canAnswer: false });
      const wAck = await w.c.emit('player:rps', { questionIndex: 2, hand: 'paper', betPct: 100 });
      assert.deepEqual(wAck, { ok: false, error: 'NOT_OPEN' });
      acks.push(wAck);
      const again = await m('A').c.waitState((s) => s.phase === 'open' && s.questionIndex === 2 && s.playerCount === model.size);
      assert.deepEqual([again.me.hand, again.me.betPct], ['paper', 100]);
      const notYet = await m('H').c.waitState((s) => s.phase === 'open' && s.questionIndex === 2 && s.playerCount === model.size);
      assert.deepEqual([notYet.me.hand, notYet.me.betPct], [null, null]);

      // 참가자가 쿠키 없이 부를 수 있는 HTTP: 어드민·진행자 API는 전부 401이고 오류 문구만 나온다.
      for (const url of ['/api/admin/quiz', '/api/admin/export', '/api/admin/session', '/api/host/qr.svg', '/api/admin/questions', '/api/game', '/api/state']) {
        const res = await fetch(server.base + url);
        const text = await res.text();
        assert.ok([401, 404].includes(res.status), `${url}: ${res.status}`);
        onlyKeys(JSON.parse(text), ['error', 'message'], `GET ${url}`);
        for (const word of ['houseHand', 'scissors', 'betPct', 'elapsedMs', 'movers', 'records']) assert.equal(text.includes(word), false, `${url}에 ${word}`);
      }
      // 디스크의 스냅샷도 직전 안정 단계이고 이번 판의 제출은 들어 있지 않다.
      await server.game.flush();
      const snap = JSON.parse(fs.readFileSync(path.join(server.dataDir, 'snapshot.json'), 'utf8'));
      assert.deepEqual([snap.phase, snap.questionIndex], ['leaderboard', 1]);
      assert.deepEqual(findKeys(snap, ['houseHand', 'hand', 'betPct', 'movers']), []);
      // 진행자에게는 제출 수만 간다.
      const prog = host.log.filter((e) => e.event === 'progress').pop().payload;
      assert.deepEqual(prog, { answered: 7, total: 8 });
    },
  });
  assert.deepEqual(rps2.exp.get('A'), { stake: scoreBeforeRps2.get('A'), outcome: 'win', delta: scoreBeforeRps2.get('A'), hand: 'paper', betPct: 100 }, '올인 승: 2배');
  assert.equal(m('A').score, scoreBeforeRps2.get('A') * 2);
  assert.equal(m('B').score, 0, '올인 패: 0점');
  // C는 멈추기 3위 점수만 가지고 있다. 판돈은 그 25%(내림)이고 최소 판돈이 있으면 그 이상. 비기면 변동 없음.
  const cBefore = scoreBeforeRps2.get('C');
  assert.equal(cBefore, stopPts(3, 7));
  assert.deepEqual([rps2.exp.get('C').stake, rps2.exp.get('C').delta, m('C').score], [Math.max(Math.floor(cBefore / 4), MIN_STAKE), 0, cBefore]);
  // 0점자가 올인으로 이기면 얻는 것은 최소 판돈뿐이다(최소 판돈이 0인 규칙에서는 판돈 0, 변동 없음).
  assert.equal(scoreBeforeRps2.get('Z'), 0);
  assert.deepEqual([rps2.exp.get('Z').stake, rps2.exp.get('Z').outcome, rps2.exp.get('Z').delta, m('Z').score], [MIN_STAKE, 'win', MIN_STAKE, MIN_STAKE]);
  assert.equal(rps2.hs.mini.movers.some((x) => x.nickname === 'Z'), MIN_STAKE > 0, '변동이 없으면 movers에 없다');
  for (const [n, e] of rps2.exp) {
    // 판돈이 보유 점수를 넘는 경우는 최소 판돈 때문일 때뿐이다(최소 판돈이 0이면 넘지 않는다).
    assert.ok(e.stake <= Math.max(scoreBeforeRps2.get(n), MIN_STAKE), `${n}: 판돈 ${e.stake}, 보유 점수 ${scoreBeforeRps2.get(n)}`);
  }
  assert.deepEqual(['E', 'F', 'H'].map((n) => m(n).score), [0, 0, 0]);
  // W는 공개 화면까지 보고 나간다.
  m('W').c.socket.close();
  m('W').here = false;
  await sleep(80);

  // ---- 항목 3: 일반 문제. A·B·Z 정답, 나머지 오답.
  await playQuiz(3, { A: 'correct', B: 'correct', Z: 'correct', C: 'wrong', D: 'wrong', E: 'wrong', F: 'wrong', H: 'wrong' });

  // ---- 항목 4: 가위바위보(서버 손 가위).
  //   A 25% 승, B 50% 패, C 0%로 이김(변동 없음), D 무, E·F·H 0점에서 25%(판돈은 최소 판돈) 패 -> 잃을 게 없어 0, Z 25% 패
  const rps4 = await playRps(4, 'scissors', {
    A: { hand: 'rock', betPct: 25 },
    B: { hand: 'paper', betPct: 50 },
    C: { hand: 'rock', betPct: 0 },
    D: { hand: 'scissors', betPct: 50 },
    E: { hand: 'paper', betPct: 25 },
    F: { hand: 'paper', betPct: 25 },
    H: { hand: 'paper', betPct: 25 },
    Z: { hand: 'paper', betPct: 25 },
  });
  assert.deepEqual([rps4.exp.get('C').stake, rps4.exp.get('C').outcome, rps4.exp.get('C').delta], [0, 'win', 0], 'betPct 0은 이겨도 변동 없음');
  for (const n of ['E', 'F', 'H']) {
    assert.deepEqual([rps4.exp.get(n).stake, rps4.exp.get(n).outcome, rps4.exp.get(n).delta, m(n).score], [MIN_STAKE, 'lose', 0, 0], `${n}: 0점자가 지면 변동 없음`);
  }
  assert.ok(rps4.exp.get('B').delta < 0 && rps4.exp.get('Z').delta < 0, '음수 변동이 있는 판');
  assert.equal(rps4.hs.mini.movers.some((x) => ['C', 'D', 'E', 'F', 'H'].includes(x.nickname)), false, '변동 0은 movers에 없다');

  // ---- 항목 5: 멈추기(목표 1.500초). E·F·H는 오차 절댓값이 같아 같은 점수를 받는다.
  const stop5 = await playStop(5, T5, 1570, { A: 1650, B: 1560, C: 1530, D: 1510, E: 1450, F: 1550, H: 1450, Z: 1500 });
  assert.deepEqual(['Z', 'D', 'C', 'E', 'F', 'H', 'B', 'A'].map((n) => [stop5.exp.get(n).rank, stop5.exp.get(n).gained]),
    [1, 2, 3, 4, 4, 4, 7, 8].map((rank) => [rank, stopPts(rank, 8)]));

  // ---- 항목 6: 가위바위보(서버 손 보). D는 접속 중인데 내지 않는다 -> 시간 종료 후 공개, 변동 없음.
  const dBefore = m('D').score;
  const rps6 = await playRps(6, 'paper', {
    A: { hand: 'scissors', betPct: 0 },
    B: { hand: 'rock', betPct: 100 },
    C: { hand: 'scissors', betPct: 100 },
    E: { hand: 'rock', betPct: 0 },
    F: { hand: 'rock', betPct: 0 },
    H: { hand: 'rock', betPct: 0 },
    Z: { hand: 'paper', betPct: 50 },
  });
  assert.equal(rps6.exp.has('D'), false);
  assert.equal(m('D').score, dBefore, '미제출자는 변동 없음');
  assert.equal(m('B').score, 0);
  assert.equal(rps6.hs.mini.outcomes.none, 3, 'D(미제출), G·W(미접속)');
  assert.deepEqual(houseQueue, []);
  assert.equal(draws.length, 3);

  // ---- 시상·최종 순위
  await host.emit('host:next', {});
  const podium0 = await host.waitState(phase('podium'));
  assert.deepEqual(podium0.revealed, []);
  for (let i = 0; i < 3; i++) await host.emit('host:next', {});
  const sorted = order([...model.values()]);
  const podium3 = await host.waitState((s) => s.phase === 'podium' && s.step === 3);
  assert.deepEqual(podium3.revealed, sorted.slice(0, 3).map((r, i) => ({ rank: i + 1, nickname: r.name, score: r.score })));
  await host.emit('host:next', {});
  const final = await host.waitState(phase('final'));
  assert.deepEqual(final.ranking.map((r) => [r.rank, r.nickname, r.score, r.correctCount]),
    sorted.map((r, i) => [i + 1, r.name, r.score, r.correctCount]), '최종 순위와 점수, 정답 수(미니게임은 정답 수를 건드리지 않는다)');
  // 동점 규칙: F·E·H는 총점이 같다. 정답 수가 많은 F가 먼저, 그다음은 입장 순(E, H).
  const tied = final.ranking.filter((r) => ['E', 'F', 'H'].includes(r.nickname));
  assert.deepEqual(tied.map((r) => [r.nickname, r.score, r.correctCount, r.correctTimeMs > 0]),
    [['F', stopPts(4, 8), 1, true], ['E', stopPts(4, 8), 0, false], ['H', stopPts(4, 8), 0, false]]);
  assert.deepEqual(tied.map((r) => r.rank), [tied[0].rank, tied[0].rank + 1, tied[0].rank + 2], '공동 순위 없이 연속');
  // 0점 동점(B: 정답 2, G가 아닌 W: 정답 0)도 정답 수로 갈린다.
  const zeros = final.ranking.filter((r) => r.score === 0).map((r) => r.nickname);
  assert.deepEqual(zeros, ['B', 'W']);
  // 오답·미응답·미니게임은 정답 누적 시간을 바꾸지 않는다.
  for (const r of final.ranking) assert.equal(r.correctTimeMs > 0, r.correctCount > 0, r.nickname);

  // ---- 받은 모든 페이로드에서 공개 전 비노출 확인
  await sleep(100);
  let miniOpen = 0;
  let checked = 0;
  const scan = (c, label, opts) => { const r = scanPreReveal(c, label, kinds, opts); miniOpen += r.miniOpen; checked += r.checked; };
  scan(host, '진행자');
  scan(lurker, '미입장(ws)', { unjoined: true });
  scan(lurkerPolling, '미입장(polling)', { unjoined: true });
  for (const r of model.values()) scan(r.c, r.name, { own: r.own });
  assert.ok(miniOpen >= 5 * 8, `미니게임 open state 검사 수: ${miniOpen}`);
  for (const ack of acks) onlyKeys(ack, ['ok', 'error'], '미니게임 ack');
  assert.equal(acks.filter((a) => a.ok).length, 7 + 8 + 8 + 8 + 7);
  assert.doesNotMatch(server.logs(), /전환 실패|감시 타이머|처리 오류/);
  t.diagnostic(`공개 전 페이로드 ${checked}건(미니게임 open state ${miniOpen}건), 미니게임 ack ${acks.length}건 검사`);
});

// ================================================================== 2) stop: 허용 오차·조작·오류 코드

test('멈추기: 허용 오차 안은 클라이언트 값, 밖은 서버 값. 조작 필드 무시, 오류 코드', { timeout: 60000 }, async (t) => {
  const server = await startInProcess(t, { introMs: 300 });
  const { cookie } = await server.login();
  const TARGET = 1000;
  const DURATION = TARGET + STOP_EXTRA_MS;
  const items = await seedItems(server, cookie, [{ type: 'stop', targetMs: TARGET }, { type: 'quiz' }]);
  const { host, code } = await openGame(t, server);
  const names = ['honest', 'lateEdge', 'earlyEdge', 'fraction', 'tooSmall', 'tooBig', 'negative', 'overDur', 'huge', 'forged', 'retry'];
  const p = {};
  for (const n of names) p[n] = await joinPlayer(t, server, code, n);
  const stranger = client(t, server);
  await stranger.connected();

  // intro 중에는 받지 않는다.
  await host.emit('host:next', {});
  await p.honest.waitState(phase('intro', 0));
  assert.deepEqual(await p.honest.emit('player:stop', { questionIndex: 0, elapsedMs: 0 }), { ok: false, error: 'NOT_OPEN' });
  await Promise.all([host, ...Object.values(p)].map((c) => c.waitState(phase('open', 0))));
  assert.deepEqual(await stranger.emit('player:stop', { questionIndex: 0, elapsedMs: 500 }), { ok: false, error: 'NOT_JOINED' });

  // 늦은 입장자
  const late = await joinPlayer(t, server, code, 'late');
  assert.equal((await late.waitState(phase('open', 0))).me.canAnswer, false);
  assert.deepEqual(await late.emit('player:stop', { questionIndex: 0, elapsedMs: 300 }), { ok: false, error: 'NOT_OPEN' });

  // retry: 잘못된 입력은 제출로 치지 않는다 -> 그 뒤 정상 제출이 된다. 종류가 다른 이벤트는 NOT_OPEN.
  const r = p.retry;
  for (const bad of ['1000', null, undefined, {}, [1000], true]) {
    assert.deepEqual(await r.emit('player:stop', { questionIndex: 0, elapsedMs: bad }), { ok: false, error: 'BAD_INPUT' }, `elapsedMs=${JSON.stringify(bad)}`);
  }
  assert.deepEqual(await r.emit('player:stop', { questionIndex: 0 }), { ok: false, error: 'BAD_INPUT' });
  assert.deepEqual(await r.emit('player:stop', 'not-an-object'), { ok: false, error: 'NOT_OPEN' }, '본문이 객체가 아니면 questionIndex가 없다');
  assert.deepEqual(await r.emit('player:stop', { questionIndex: 1, elapsedMs: 500 }), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(await r.emit('player:stop', { questionIndex: '0', elapsedMs: 500 }), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(await r.emit('player:answer', { questionIndex: 0, choiceId: items[1].choices[0].id }), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(await r.emit('player:answer', { questionIndex: 0 }), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(await r.emit('player:rps', { questionIndex: 0, hand: 'rock', betPct: 25 }), { ok: false, error: 'NOT_OPEN' });
  assert.equal(r.last().me.stopped, false);

  // 모두 t0 + 1700ms 무렵에 보낸다. now = 보내는 순간의 경과(ms).
  const AT = 1700;
  const claims = {
    honest: (now) => now, // 정상
    lateEdge: (now) => now - (TOL_LATE_MS - 150), // 서버 − 값 = 약 TOL_LATE − 150 (<= TOL_LATE) -> 클라이언트 값
    earlyEdge: (now) => now + (TOL_EARLY_MS - 40), // 서버 − 값 = 약 −(TOL_EARLY − 40) (>= −TOL_EARLY) -> 클라이언트 값
    fraction: (now) => now + 0.4, // 소수는 반올림한 정수로
    tooSmall: (now) => now - (TOL_LATE_MS + 150), // 너무 이른 값 -> 서버 값
    tooBig: (now) => now + (TOL_EARLY_MS + 200), // 너무 늦은 값 -> 서버 값
    negative: () => -5,
    overDur: () => DURATION + 1,
    huge: () => 1e15,
    forged: (now) => now,
    retry: (now) => now,
  };
  const sent = {};
  await Promise.all(names.map(async (n) => {
    sent[n] = await sendStop(p[n], 0, AT, claims[n], n === 'forged'
      ? { gained: 99999, stake: 99999, score: 99999, errorMs: 0, rank: 1, stopRank: 1, source: 'server', lagMs: -99999, targetMs: 1, playerId: p.honest.playerId }
      : {});
  }));
  for (const n of names) assert.deepEqual(sent[n].ack, { ok: true }, n);
  // 공개 전에는 본인 기록도 없다(마지막 제출 직후 바로 공개되므로 open state 전체를 본다).
  for (const n of names) {
    for (const s of p[n].states.filter((x) => x.phase === 'open')) assert.deepEqual(findKeys(s, LEAK_KEYS), [], n);
  }

  const hs = await host.waitState(phase('reveal', 0));
  const rec = Object.fromEntries(hs.mini.records.map((x) => [x.nickname, x]));
  assert.equal(hs.mini.records.length, names.length);
  assert.equal(hs.mini.noRecordCount, 1, '늦은 입장자');

  for (const n of ['honest', 'lateEdge', 'earlyEdge', 'forged', 'retry']) {
    assert.deepEqual([rec[n].source, rec[n].elapsedMs], ['client', sent[n].claimed], `${n}: 보낸 값이 기록`);
  }
  assert.deepEqual([rec.fraction.source, rec.fraction.elapsedMs], ['client', Math.round(sent.fraction.claimed)]);
  assert.ok(Number.isInteger(rec.fraction.elapsedMs));
  for (const n of ['tooSmall', 'tooBig', 'negative', 'overDur', 'huge']) {
    assert.equal(rec[n].source, 'server', `${n}: 서버 측정으로 대체`);
    assert.notEqual(rec[n].elapsedMs, sent[n].claimed);
    assert.ok(rec[n].elapsedMs >= sent[n].sentMs - SLACK_MS && rec[n].elapsedMs <= sent[n].ackMs + SLACK_MS,
      `${n}: 서버 값 ${rec[n].elapsedMs}ms가 실제 보낸 시각(${Math.round(sent[n].sentMs)}~${Math.round(sent[n].ackMs)}ms) 근처여야 한다`);
  }
  // lagMs = 서버 측정 − 채택한 기록. 보낸 값을 쓴 기록에서는 값을 얼마나 앞당겨(늦춰) 적었는지가 그대로 남는다.
  for (const n of names) assertLag(rec[n], sent[n], n);
  assert.ok(rec.lateEdge.lagMs >= TOL_LATE_MS - 150 - 5 && rec.lateEdge.lagMs <= TOL_LATE_MS, `lateEdge lagMs ${rec.lateEdge.lagMs}`);
  assert.ok(rec.earlyEdge.lagMs >= -TOL_EARLY_MS && rec.earlyEdge.lagMs <= -(TOL_EARLY_MS - 40) + SLACK_MS, `earlyEdge lagMs ${rec.earlyEdge.lagMs}`);
  assert.ok(rec.honest.lagMs >= -5 && rec.honest.lagMs <= SLACK_MS, `honest lagMs ${rec.honest.lagMs}`);
  // 조작 필드는 아무 효과가 없다: 순위·점수·오차는 기록만으로 정해진다.
  const exp = expectStop(hs.mini.records.map((x) => ({ key: x.nickname, elapsedMs: x.elapsedMs })), TARGET);
  for (const x of hs.mini.records) {
    const e = exp.get(x.nickname);
    assert.deepEqual([x.rank, x.gained, x.errorMs], [e.rank, e.gained, e.errorMs], x.nickname);
    assert.equal(x.playerId, p[x.nickname].playerId);
  }
  assert.ok(rec.forged.errorMs > 600 && rec.forged.gained < STOP_MAX && rec.forged.source === 'client');
  for (const n of names) {
    const s = await p[n].waitState(phase('reveal', 0));
    assert.deepEqual([s.me.elapsedMs, s.me.errorMs, s.me.stopRank, s.me.gained, s.me.score], [rec[n].elapsedMs, rec[n].errorMs, rec[n].rank, rec[n].gained, rec[n].gained], n);
    assert.equal('source' in s.me, false);
    assert.deepEqual(findKeys(s, ['lagMs']), [], `${n}: 참가자 state에는 lagMs가 없다`);
    assert.deepEqual(findKeys(s, ['records', 'playerId']).filter((k) => k !== '$.me.playerId'), [], `${n}: 참가자 화면에는 전원 기록·남의 id가 없다`);
  }
  const ls = await late.waitState(phase('reveal', 0));
  assert.deepEqual(ls.me, { playerId: late.playerId, nickname: 'late', score: 0, elapsedMs: null, errorMs: null, stopRank: null, gained: 0, rank: ls.me.rank, canAnswer: false });
  assert.deepEqual(findKeys(ls, ['lagMs']), []);

  // 공개 뒤에는 받지 않는다.
  assert.deepEqual(await p.honest.emit('player:stop', { questionIndex: 0, elapsedMs: 1000 }), { ok: false, error: 'NOT_OPEN' });

  // 일반 문제에 미니게임 이벤트를 보내면 NOT_OPEN이고, 그 뒤 정상 답은 된다.
  await openItem(host, 1, [p.honest]);
  assert.deepEqual(await p.honest.emit('player:stop', { questionIndex: 1, elapsedMs: 100 }), { ok: false, error: 'NOT_OPEN' });
  assert.deepEqual(await p.honest.emit('player:rps', { questionIndex: 1, hand: 'rock', betPct: 100 }), { ok: false, error: 'NOT_OPEN' });
  assert.equal(p.honest.last().me.answeredChoiceId, null);
  assert.deepEqual(await p.honest.emit('player:answer', { questionIndex: 1, choiceId: items[1].answerChoiceId }), { ok: true });
  assert.doesNotMatch(server.logs(), /전환 실패|처리 오류/);
});

test('멈추기: 중복 제출은 ALREADY_ANSWERED이고 첫 제출이 확정이다. 혼자 누르면 최고점, 시간이 끝나면 공개', { timeout: 60000 }, async (t) => {
  const server = await startInProcess(t);
  const { cookie } = await server.login();
  await seedItems(server, cookie, [{ type: 'stop', targetMs: 1000 }]);
  const { host, code } = await openGame(t, server);
  const a = await joinPlayer(t, server, code, '가');
  const b = await joinPlayer(t, server, code, '나'); // 끝까지 누르지 않는다
  await openItem(host, 0, [a, b]);
  const first = await sendStop(a, 0, 400, (now) => now);
  assert.deepEqual(first.ack, { ok: true });
  const st = await a.waitState((s) => s.phase === 'open' && s.me.stopped === true, 500).catch(() => null);
  assert.equal(st, null, '제출해도 state를 다시 보내지는 않는다(ack로만 안다)');
  assert.deepEqual(await a.emit('player:stop', { questionIndex: 0, elapsedMs: 1000 }), { ok: false, error: 'ALREADY_ANSWERED' });
  assert.deepEqual(await a.emit('player:stop', { questionIndex: 0, elapsedMs: 'x' }), { ok: false, error: 'ALREADY_ANSWERED' }, '판정 순서: ALREADY_ANSWERED가 BAD_INPUT보다 먼저');
  assert.deepEqual(host.log.filter((e) => e.event === 'progress').pop().payload, { answered: 1, total: 2 });
  // 나가 누르지 않으므로 6초(목표 + 5초)가 지나야 공개된다.
  const hs = await host.waitState(phase('reveal', 0), 8000);
  const elapsed = performance.now() - t0Of(host, 0);
  assert.ok(elapsed >= 6000 - SLACK_MS && elapsed < 6000 + 1500, `공개 시점 ${Math.round(elapsed)}ms`);
  assert.deepEqual(withoutLag(hs.mini.records), [{ rank: 1, playerId: a.playerId, nickname: '가', elapsedMs: first.claimed, errorMs: first.claimed - 1000, gained: STOP_MAX, source: 'client' }]);
  assertLag(hs.mini.records[0], first, '가');
  assert.equal(hs.mini.noRecordCount, 1);
  const bs = await b.waitState(phase('reveal', 0));
  assert.deepEqual([bs.me.elapsedMs, bs.me.stopRank, bs.me.gained, bs.me.score, bs.me.canAnswer, bs.me.rank], [null, null, 0, 0, true, 2]);
  assert.deepEqual(bs.mini.top, [{ rank: 1, nickname: '가', elapsedMs: first.claimed, errorMs: first.claimed - 1000 }]);
});

// ================================================================== 3) rps: 판돈·음수 방지·오류 코드

test('가위바위보: 판돈은 점수 비례(최소 판돈이 있으면 그 이상), 연패해도 음수가 되지 않음, 0점자는 최소 판돈만 얻음(0이면 변동 없음), 오류 코드와 조작 필드', { timeout: 60000 }, async (t) => {
  const server = await startInProcess(t, { introMs: 300 });
  server.game.randomInt = () => HANDS.indexOf('paper'); // 서버는 매번 보
  const { cookie } = await server.login();
  const ROUNDS = 5;
  const items = await seedItems(server, cookie, [{ type: 'quiz', answerIndex: 0 }, ...Array.from({ length: ROUNDS }, () => ({ type: 'rps', timeLimitSec: 5 }))]);
  const { host, code } = await openGame(t, server);
  const L = await joinPlayer(t, server, code, '연패'); // 바위만 낸다 -> 매번 짐
  const W = await joinPlayer(t, server, code, '추격'); // 0점에서 시작, 가위만 낸다 -> 매번 이김
  const T = await joinPlayer(t, server, code, '무승부'); // 보만 낸다
  const X = await joinPlayer(t, server, code, '조작'); // 첫 판은 조작 필드를 붙여 지고, 그 뒤로는 가위 50%로 매번 이긴다
  const N = await joinPlayer(t, server, code, '안냄'); // 문제 뒤 접속이 끊긴다
  const stranger = client(t, server);
  await stranger.connected();

  await openItem(host, 0, [L, W, T, X, N]);
  for (const c of [L, T, X, N]) assert.deepEqual(await c.emit('player:answer', { questionIndex: 0, choiceId: items[0].answerChoiceId }), { ok: true });
  assert.deepEqual(await W.emit('player:answer', { questionIndex: 0, choiceId: items[0].choices[1].id }), { ok: true });
  const score = {};
  for (const c of [L, W, T, X, N]) score[c.nickname] = (await c.waitState(phase('reveal', 0))).me.score;
  assert.equal(score['추격'], 0);
  N.socket.close();
  await sleep(80);

  const wBets = [25, 100, 50, 100, 0];
  const start = { ...score };
  const trail = []; // 판마다 연패·추격의 점수와 판돈
  let late = null;
  for (let round = 1; round <= ROUNDS; round++) {
    await host.emit('host:next', {});
    await host.waitState(phase('leaderboard', round - 1));
    await host.emit('host:next', {});
    if (round === 1) {
      await L.waitState(phase('intro', 1));
      assert.deepEqual(await L.emit('player:rps', { questionIndex: 1, hand: 'rock', betPct: 25 }), { ok: false, error: 'NOT_OPEN' }, 'intro 중에는 받지 않는다');
    }
    await Promise.all([host, L, W, T, X].map((c) => c.waitState(phase('open', round))));
    const open = L.last();
    assert.deepEqual(open.me, { playerId: L.playerId, nickname: '연패', score: score['연패'], hand: null, betPct: null, canAnswer: true });

    if (round === 1) {
      assert.deepEqual(await stranger.emit('player:rps', { questionIndex: 1, hand: 'rock', betPct: 25 }), { ok: false, error: 'NOT_JOINED' });
      late = await joinPlayer(t, server, code, '늦음');
      assert.deepEqual(await late.emit('player:rps', { questionIndex: 1, hand: 'scissors', betPct: 100 }), { ok: false, error: 'NOT_OPEN' });
      const badInputs = [
        { hand: 'lizard', betPct: 25 }, { hand: 'ROCK', betPct: 25 }, { betPct: 25 }, { hand: null, betPct: 25 }, { hand: ['rock'], betPct: 25 },
        { hand: 'rock' }, { hand: 'rock', betPct: 10 }, { hand: 'rock', betPct: '25' }, { hand: 'rock', betPct: 25.5 }, { hand: 'rock', betPct: -25 },
        { hand: 'rock', betPct: 200 }, { hand: 'rock', betPct: null }, { hand: 'rock', betPct: [25] },
      ];
      for (const bad of badInputs) {
        assert.deepEqual(await X.emit('player:rps', { questionIndex: 1, ...bad }), { ok: false, error: 'BAD_INPUT' }, JSON.stringify(bad));
      }
      assert.deepEqual(await X.emit('player:rps', { questionIndex: 2, hand: 'rock', betPct: 25 }), { ok: false, error: 'NOT_OPEN' });
      assert.deepEqual(await X.emit('player:stop', { questionIndex: 1, elapsedMs: 100 }), { ok: false, error: 'NOT_OPEN' });
      assert.deepEqual(await X.emit('player:answer', { questionIndex: 1, choiceId: items[0].choices[0].id }), { ok: false, error: 'NOT_OPEN' });
      // 조작 필드를 붙여 낸다(지는 손 + 50%). 첫 제출이 확정이고, 바꾸려는 두 번째 제출은 거절된다.
      assert.deepEqual(await X.emit('player:rps', {
        questionIndex: 1, hand: 'rock', betPct: 50, stake: 1, gained: 99999, delta: 99999, score: 99999, outcome: 'win', houseHand: 'scissors',
      }), { ok: true });
      assert.deepEqual(await X.emit('player:rps', { questionIndex: 1, hand: 'scissors', betPct: 100 }), { ok: false, error: 'ALREADY_ANSWERED' });
      assert.deepEqual(await X.emit('player:rps', { questionIndex: 1, hand: 'lizard', betPct: 1 }), { ok: false, error: 'ALREADY_ANSWERED' });
    } else {
      await late.waitState(phase('open', round));
      assert.deepEqual(await late.emit('player:rps', { questionIndex: round, hand: 'paper', betPct: 0 }), { ok: true });
      assert.deepEqual(await X.emit('player:rps', { questionIndex: round, hand: 'scissors', betPct: 50 }), { ok: true });
    }
    assert.deepEqual(await L.emit('player:rps', { questionIndex: round, hand: 'rock', betPct: 25 }), { ok: true });
    assert.deepEqual(await T.emit('player:rps', { questionIndex: round, hand: 'paper', betPct: 100 }), { ok: true });
    assert.deepEqual(await W.emit('player:rps', { questionIndex: round, hand: 'scissors', betPct: wBets[round - 1] }), { ok: true });

    const hs = await host.waitState(phase('reveal', round));
    assert.equal(hs.mini.houseHand, 'paper');
    const check = async (c, hand, betPct, canAnswer = true) => {
      const s = await c.waitState(phase('reveal', round));
      const before = score[c.nickname] || 0;
      const e = hand ? expectRps(before, hand, betPct, 'paper') : { stake: 0, outcome: null, delta: 0 };
      score[c.nickname] = before + e.delta;
      assert.deepEqual(
        [s.me.hand, s.me.betPct, s.me.stake, s.me.outcome, s.me.gained, s.me.score, s.me.canAnswer],
        [hand, hand ? betPct : null, e.stake, e.outcome, e.delta, score[c.nickname], canAnswer],
        `${round}판 ${c.nickname}`,
      );
      assert.ok(s.me.score >= 0);
      return e;
    };
    const el = await check(L, 'rock', 25);
    const ew = await check(W, 'scissors', wBets[round - 1]);
    await check(T, 'paper', 100);
    if (round === 1) {
      const ex = await check(X, 'rock', 50);
      assert.equal(ex.outcome, 'lose', '조작한 outcome·houseHand는 무시된다');
      await check(late, null, null, false);
    } else {
      const before = score['조작'];
      const ex = await check(X, 'scissors', 50);
      // 점수가 있는 사람이 이기면 가진 점수의 50%(내림)를 얻는다(최소 판돈이 있으면 그 이상).
      assert.deepEqual([ex.outcome, ex.delta], ['win', Math.max(Math.floor(before / 2), MIN_STAKE)]);
      await check(late, 'paper', 0);
    }
    assert.equal(el.outcome, 'lose');
    assert.equal(ew.outcome, 'win');
    trail.push({ L: score['연패'], W: score['추격'], lStake: el.stake, wStake: ew.stake });
    // 진행자 화면의 변동 목록: 많이 딴 순, 0은 제외
    const deltas = hs.mini.movers.map((x) => x.delta);
    assert.deepEqual(deltas, [...deltas].sort((x, y) => y - x));
    assert.ok(deltas.every((d) => d !== 0));
    assert.equal(hs.mini.outcomes.none, round === 1 ? 2 : 1);
    assert.deepEqual(await L.emit('player:rps', { questionIndex: round, hand: 'paper', betPct: 0 }), { ok: false, error: 'NOT_OPEN' }, '공개 뒤에는 받지 않는다');
  }
  // 연패: 매판 가진 점수의 25%(내림, 최소 판돈이 있으면 그 이상)를 걸고 진다. 가진 만큼만 잃으므로 음수가 되지 않는다.
  //   최소 판돈 0: 약 990 -> 743 -> 558 -> 419 -> 315 -> 237 (0이 되지 않는다)
  let l = start['연패'];
  for (let i = 0; i < ROUNDS; i++) {
    const stake = Math.max(Math.floor(l * 25 / 100), MIN_STAKE);
    assert.equal(trail[i].lStake, stake, `${i + 1}판 연패의 판돈`);
    l -= Math.min(stake, l);
    assert.equal(trail[i].L, l, `${i + 1}판 뒤 연패의 점수`);
  }
  assert.equal(score['연패'], l);
  assert.ok(l >= 0);
  // 추격: 0점에서 시작해 매판 이긴다. 0점자의 판돈은 최소 판돈뿐이므로 최소 판돈이 0이면 5판을 다 이겨도 0점 그대로다.
  //   최소 판돈 0: 0 -> 0 -> 0 -> 0 -> 0 -> 0 / (참고) 최소 판돈 300이던 때: 0 -> 300 -> 600 -> 900 -> 1800 -> 1800
  let w = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const stake = wBets[i] === 0 ? 0 : Math.max(Math.floor(w * wBets[i] / 100), MIN_STAKE);
    assert.equal(trail[i].wStake, stake, `${i + 1}판 추격의 판돈`);
    w += stake;
    assert.equal(trail[i].W, w, `${i + 1}판 뒤 추격의 점수`);
  }
  assert.equal(trail[0].W, MIN_STAKE, '0점자가 첫 판을 이겨 얻는 점수는 최소 판돈과 같다');
  assert.equal(score['추격'], w);
  assert.equal(score['늦음'], 0);
  await host.emit('host:next', {});
  const board = await host.waitState(phase('leaderboard', ROUNDS));
  assert.equal(board.ranking.find((r) => r.nickname === '추격').score, w);
  assert.equal(board.ranking.find((r) => r.nickname === '안냄').score, score['안냄'], '미접속·미제출자는 5판 내내 변동 없음');
  assert.ok(board.ranking.every((r) => r.score >= 0));
});

// ================================================================== 4) rps: 서버 손 분포

test('가위바위보: 서버 손이 150판에서 고르게 나오고(참가자 손과 무관), 판마다 증감이 규칙과 일치한다', { timeout: 120000 }, async (t) => {
  const ROUNDS = 150;
  const server = await startInProcess(t, { introMs: 5 }); // 난수는 실제 경로(crypto.randomInt) 그대로
  const { cookie } = await server.login();
  await seedItems(server, cookie, Array.from({ length: ROUNDS }, () => ({ type: 'rps', timeLimitSec: 5 })));
  const { host, code } = await openGame(t, server);
  const a = await joinPlayer(t, server, code, '바위만'); // 항상 바위
  const b = await joinPlayer(t, server, code, '돌려냄'); // 바위 -> 보 -> 가위 반복
  const seq = [];
  const score = { a: 0, b: 0 };
  const result = { a: { win: 0, lose: 0, tie: 0 }, b: { win: 0, lose: 0, tie: 0 } };
  // 일반 문제 없이 가위바위보만 150판을 하므로 판돈으로 걸 점수를 테스트가 넣어 준다(서버 객체를 직접 고친다).
  // 최소 판돈이 0이면 0점자는 변동이 없어, 올인으로 0점이 된 사람은 다음 판 전에 다시 채워야 증감 규칙을 계속 확인할 수 있다.
  const SEED = 1000;
  const ids = { a: a.playerId, b: b.playerId };
  let moved = 0;
  for (let i = 0; i < ROUNDS; i++) {
    for (const who of ['a', 'b']) {
      if (score[who] === 0) {
        server.game.players.get(ids[who]).score = SEED;
        score[who] = SEED;
      }
    }
    await openItem(host, i, [a, b]);
    assert.deepEqual([a.last().me.score, b.last().me.score], [score.a, score.b], `${i}판 시작 점수`);
    const bHand = HANDS[i % 3];
    const aBet = BET_OPTIONS[1 + (i % 3)];
    assert.deepEqual(await a.emit('player:rps', { questionIndex: i, hand: 'rock', betPct: aBet }), { ok: true });
    assert.deepEqual(await b.emit('player:rps', { questionIndex: i, hand: bHand, betPct: 100 }), { ok: true });
    const hs = await host.waitState(phase('reveal', i));
    const house = hs.mini.houseHand;
    assert.ok(HANDS.includes(house));
    seq.push(house);
    const ea = expectRps(score.a, 'rock', aBet, house);
    const eb = expectRps(score.b, bHand, 100, house);
    score.a += ea.delta;
    score.b += eb.delta;
    result.a[ea.outcome] += 1;
    result.b[eb.outcome] += 1;
    const sa = await a.waitState(phase('reveal', i));
    const sb = await b.waitState(phase('reveal', i));
    assert.deepEqual([sa.me.stake, sa.me.outcome, sa.me.gained, sa.me.score], [ea.stake, ea.outcome, ea.delta, score.a], `${i}판 바위만`);
    assert.deepEqual([sb.me.stake, sb.me.outcome, sb.me.gained, sb.me.score], [eb.stake, eb.outcome, eb.delta, score.b], `${i}판 돌려냄`);
    assert.ok(sa.me.score >= 0 && sb.me.score >= 0);
    if (ea.delta !== 0 || eb.delta !== 0) moved += 1;
  }
  assert.ok(moved >= ROUNDS / 2, `점수가 움직인 판이 너무 적다(${moved}/${ROUNDS}): 증감 규칙을 확인하지 못했다`);
  const counts = Object.fromEntries(HANDS.map((h) => [h, seq.filter((x) => x === h).length]));
  const chi2 = HANDS.reduce((sum, h) => sum + (counts[h] - ROUNDS / 3) ** 2 / (ROUNDS / 3), 0);
  const pairs = new Set(seq.slice(1).map((h, i) => `${seq[i]}>${h}`));
  t.diagnostic(`서버 손 ${ROUNDS}판: ${JSON.stringify(counts)}, 카이제곱 ${chi2.toFixed(2)} (자유도 2), 연속 쌍 ${pairs.size}/9종, 바위만 ${JSON.stringify(result.a)}, 돌려냄 ${JSON.stringify(result.b)}`);
  // 기대 50, 표준편차 5.8. 27~73은 ±4 표준편차로, 고른 난수라면 벗어날 확률이 1만 분의 1 수준이다.
  for (const h of HANDS) assert.ok(counts[h] >= 27 && counts[h] <= 73, `${h} ${counts[h]}회: 편향 의심`);
  assert.equal(pairs.size, 9, '직전 손 다음에 올 수 있는 손이 고정되어 있지 않다');
  // 손을 돌려 내는 사람에게 유리하거나 불리하지 않다(서버가 참가자 손을 보고 정하지 않는다).
  for (const who of ['a', 'b']) {
    for (const o of ['win', 'lose', 'tie']) assert.ok(result[who][o] >= 27 && result[who][o] <= 73, `${who} ${o} ${result[who][o]}회`);
  }
});

// ================================================================== 5) 재접속 복구

test('재접속: open 중에 돌아오면 멈추기 제출 여부, 가위바위보 본인 선택이 복구된다', { timeout: 60000 }, async (t) => {
  const server = await startInProcess(t);
  server.game.randomInt = () => HANDS.indexOf('rock');
  const { cookie } = await server.login();
  await seedItems(server, cookie, [{ type: 'stop', targetMs: 2000 }, { type: 'rps', timeLimitSec: 20 }]);
  const { host, code } = await openGame(t, server);
  let a = await joinPlayer(t, server, code, '가');
  let b = await joinPlayer(t, server, code, '나');

  // ---- 멈추기
  await openItem(host, 0, [a, b]);
  const sentA = await sendStop(a, 0, 300, (now) => now);
  assert.deepEqual(sentA.ack, { ok: true });
  a.socket.close();
  b.socket.close();
  await sleep(100);
  assert.equal(host.last().phase, 'open', '접속이 끊겨도 진행은 그대로');
  a = await rejoin(t, server, code, a);
  let s = await a.waitState((x) => x.phase === 'open' && !!x.me);
  assert.deepEqual(s.me, { playerId: a.playerId, nickname: '가', score: 0, stopped: true, canAnswer: true });
  assert.deepEqual(findKeys(s, LEAK_KEYS), [], '재접속해도 공개 전에는 본인 기록을 주지 않는다');
  assert.ok(s.remainingMs < s.durationMs && s.remainingMs > 0);
  assert.deepEqual(await a.emit('player:stop', { questionIndex: 0, elapsedMs: 2000 }), { ok: false, error: 'ALREADY_ANSWERED' }, '재전송은 ALREADY_ANSWERED');
  b = await rejoin(t, server, code, b);
  s = await b.waitState((x) => x.phase === 'open' && !!x.me);
  assert.deepEqual(s.me, { playerId: b.playerId, nickname: '나', score: 0, stopped: false, canAnswer: true });
  // 나는 재접속 뒤 받은 state로 시작 시각을 다시 잡아 누른다(화면과 같은 방식). 허용 오차 안이라 클라이언트 값이 쓰인다.
  const sentB = await sendStop(b, 0, 900, (now) => now);
  assert.deepEqual(sentB.ack, { ok: true });
  const hs = await host.waitState(phase('reveal', 0));
  assert.deepEqual(hs.mini.records.map((r) => [r.nickname, r.elapsedMs, r.source]).sort(), [['가', sentA.claimed, 'client'], ['나', sentB.claimed, 'client']].sort());
  // 공개 단계에서 다시 들어와도 본인 결과가 그대로다.
  const ra = await a.waitState(phase('reveal', 0));
  const a2 = await rejoin(t, server, code, a);
  await a.closed(); // 같은 토큰의 이전 소켓은 끊긴다
  const ra2 = await a2.waitState((x) => x.phase === 'reveal' && !!x.me);
  assert.deepEqual(ra2, ra);
  a = a2;

  // ---- 가위바위보
  await openItem(host, 1, [a, b]);
  assert.deepEqual(await a.emit('player:rps', { questionIndex: 1, hand: 'paper', betPct: 50 }), { ok: true });
  const scoreA = a.last().me.score;
  a.socket.close();
  b.socket.close();
  await sleep(100);
  a = await rejoin(t, server, code, a);
  s = await a.waitState((x) => x.phase === 'open' && x.questionIndex === 1 && !!x.me);
  assert.deepEqual(s.me, { playerId: a.playerId, nickname: '가', score: scoreA, hand: 'paper', betPct: 50, canAnswer: true });
  assert.deepEqual(await a.emit('player:rps', { questionIndex: 1, hand: 'rock', betPct: 0 }), { ok: false, error: 'ALREADY_ANSWERED' });
  b = await rejoin(t, server, code, b);
  s = await b.waitState((x) => x.phase === 'open' && x.questionIndex === 1 && !!x.me);
  assert.deepEqual([s.me.hand, s.me.betPct, s.me.canAnswer], [null, null, true], '남의 선택은 보이지 않고 본인은 아직 안 냄');
  assert.deepEqual(await b.emit('player:rps', { questionIndex: 1, hand: 'scissors', betPct: 25 }), { ok: true });
  const rs = await a.waitState(phase('reveal', 1));
  const ea = expectRps(scoreA, 'paper', 50, 'rock');
  assert.deepEqual([rs.me.hand, rs.me.betPct, rs.me.stake, rs.me.outcome, rs.me.gained, rs.me.score], ['paper', 50, ea.stake, 'win', ea.delta, scoreA + ea.delta]);
});

// ================================================================== 6) 프로세스 재시작

test('재시작(SIGKILL): 미니게임 reveal·leaderboard는 같은 결과로 복구, open 중이면 직전 순위표로 돌아가고 점수 변동 없음', { timeout: 180000 }, async (t) => {
  const dataDir = tmpDir(t);
  let server = await startProcess(t, { dataDir });
  const port = server.port; // 같은 포트로 다시 띄워 joinUrl까지 같은지 본다
  const { cookie } = await server.login();
  const items = await seedItems(server, cookie, [{ type: 'quiz', answerIndex: 0 }, { type: 'stop', targetMs: 1000 }, { type: 'rps', timeLimitSec: 5 }], '재시작 미니게임');
  let { host, code } = await openGame(t, server);
  const first = [await joinPlayer(t, server, code, '가'), await joinPlayer(t, server, code, '나'), await joinPlayer(t, server, code, '다')];
  let [a, b, c] = first;

  /** 죽이고 같은 DATA_DIR·포트로 다시 띄운 뒤 진행자와 참가자 셋을 다시 붙인다. */
  async function restart(expectPhase) {
    await sleep(250); // 스냅샷 저장 대기
    assert.deepEqual(await server.stop('SIGKILL'), { code: null, signal: 'SIGKILL' });
    server = await startProcess(t, { dataDir, port });
    assert.ok(server.logs().includes(`저장된 게임을 복구했습니다 (단계: ${expectPhase}, 참가자 3명)`), server.logs());
    host = client(t, server, { role: 'host', cookie });
    await host.connected();
    [a, b, c] = await Promise.all(first.map((p) => rejoin(t, server, code, p)));
  }
  const settled = async (name, idx) => {
    const hs = await host.waitState((s) => s.phase === name && s.questionIndex === idx);
    const ps = [];
    for (const p of [a, b, c]) ps.push(await p.waitState((s) => s.phase === name && s.questionIndex === idx && !!s.me));
    return { hs, ps };
  };

  // 항목 0: 일반 문제
  await openItem(host, 0, [a, b, c]);
  assert.deepEqual(await a.emit('player:answer', { questionIndex: 0, choiceId: items[0].answerChoiceId }), { ok: true });
  await sleep(60);
  assert.deepEqual(await b.emit('player:answer', { questionIndex: 0, choiceId: items[0].answerChoiceId }), { ok: true });
  assert.deepEqual(await c.emit('player:answer', { questionIndex: 0, choiceId: items[0].choices[1].id }), { ok: true });
  await host.waitState(phase('reveal', 0));
  await host.emit('host:next', {});
  const board0 = await settled('leaderboard', 0);

  // ---- 멈추기 open 중(가만 제출)에 죽인다 -> 항목 0의 순위표로.
  await openItem(host, 1, [a, b, c]);
  assert.deepEqual((await sendStop(a, 1, 300, (now) => now)).ack, { ok: true });
  await sleep(250);
  let disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'snapshot.json'), 'utf8'));
  assert.deepEqual([disk.phase, disk.questionIndex, disk.lastMini], ['leaderboard', 0, null]);
  assert.deepEqual(findKeys(disk, ['elapsedMs', 'errorMs', 'stopRank']), [], '진행 중인 제출은 저장되지 않는다');
  await restart('leaderboard');
  let now = await settled('leaderboard', 0);
  assert.deepEqual(now.hs, board0.hs, '진행자 순위표가 그대로');
  assert.deepEqual(now.ps, board0.ps, '참가자 순위표·점수가 그대로');

  // ---- 같은 항목을 다시 진행한다. 죽기 전 제출은 버려졌다.
  await openItem(host, 1, [a, b, c]);
  assert.equal(a.last().me.stopped, false);
  const stops = await Promise.all([sendStop(a, 1, 1060, 1000), sendStop(b, 1, 1060, 1040), sendStop(c, 1, 1060, 900)]);
  for (const s of stops) assert.deepEqual(s.ack, { ok: true });
  const reveal1 = await settled('reveal', 1);
  assert.deepEqual(reveal1.hs.mini.records.map((r) => [r.rank, r.nickname, r.elapsedMs, r.errorMs, r.gained, r.source]),
    [[1, '가', 1000, 0, STOP_MAX, 'client'], [2, '나', 1040, 40, stopPts(2, 3), 'client'], [3, '다', 900, -100, STOP_MIN, 'client']]);
  await restart('reveal');
  now = await settled('reveal', 1);
  assert.deepEqual(now.hs, reveal1.hs, '멈추기 공개 화면(진행자)이 그대로');
  assert.deepEqual(now.ps, reveal1.ps, '멈추기 공개 화면(참가자)이 그대로');

  await host.emit('host:next', {});
  const board1 = await settled('leaderboard', 1);
  assert.deepEqual(board1.hs.ranking.map((r) => r.gained).sort((x, y) => y - x), [STOP_MAX, stopPts(2, 3), STOP_MIN]);
  await restart('leaderboard');
  now = await settled('leaderboard', 1);
  assert.deepEqual(now.hs, board1.hs);
  assert.deepEqual(now.ps, board1.ps);

  // ---- 가위바위보 open 중(둘 제출)에 죽인다 -> 항목 1의 순위표로, 점수 변동 없음.
  await openItem(host, 2, [a, b, c]);
  assert.deepEqual(await a.emit('player:rps', { questionIndex: 2, hand: 'rock', betPct: 100 }), { ok: true });
  assert.deepEqual(await b.emit('player:rps', { questionIndex: 2, hand: 'paper', betPct: 25 }), { ok: true });
  await sleep(250);
  disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'snapshot.json'), 'utf8'));
  assert.deepEqual([disk.phase, disk.questionIndex, disk.lastMini.kind], ['leaderboard', 1, 'stop']);
  assert.deepEqual(findKeys(disk, ['houseHand', 'hand', 'betPct', 'stake']), [], '서버 손은 아직 없고 제출도 저장되지 않는다');
  await restart('leaderboard');
  now = await settled('leaderboard', 1);
  assert.deepEqual(now.hs, board1.hs, '점수·순위 변동 없음');
  assert.deepEqual(now.ps, board1.ps);

  // ---- 다시 진행해 공개한 뒤 죽인다 -> 서버 손과 결과가 그대로(다시 뽑지 않는다).
  await openItem(host, 2, [a, b, c]);
  assert.deepEqual([a.last().me.hand, a.last().me.betPct], [null, null]);
  const before = Object.fromEntries(board1.hs.ranking.map((r) => [r.nickname, r.score]));
  const plan = { 가: ['rock', 100], 나: ['paper', 25], 다: ['scissors', 0] };
  for (const p of [a, b, c]) {
    assert.deepEqual(await p.emit('player:rps', { questionIndex: 2, hand: plan[p.nickname][0], betPct: plan[p.nickname][1] }), { ok: true });
  }
  const reveal2 = await settled('reveal', 2);
  const house = reveal2.hs.mini.houseHand;
  assert.ok(HANDS.includes(house));
  for (const s of reveal2.ps) {
    const e = expectRps(before[s.me.nickname], ...plan[s.me.nickname], house);
    assert.deepEqual([s.me.stake, s.me.outcome, s.me.gained, s.me.score], [e.stake, e.outcome, e.delta, before[s.me.nickname] + e.delta], s.me.nickname);
  }
  await restart('reveal');
  now = await settled('reveal', 2);
  assert.equal(now.hs.mini.houseHand, house);
  assert.deepEqual(now.hs, reveal2.hs, '가위바위보 공개 화면(진행자)이 그대로');
  assert.deepEqual(now.ps, reveal2.ps, '가위바위보 공개 화면(참가자)이 그대로');

  await host.emit('host:next', {});
  const board2 = await settled('leaderboard', 2);
  await restart('leaderboard');
  now = await settled('leaderboard', 2);
  assert.deepEqual(now.hs, board2.hs);
  assert.deepEqual(now.ps, board2.ps);

  // 끝까지 진행된다.
  for (let i = 0; i < 5; i++) await host.emit('host:next', {});
  const final = await host.waitState(phase('final'));
  assert.deepEqual(final.ranking.map((r) => [r.rank, r.nickname, r.score]), board2.hs.ranking.map((r) => [r.rank, r.nickname, r.score]));
  assert.doesNotMatch(server.logs(), /전환 실패|감시 타이머|스냅샷 복구 실패|처리 오류/);
  await server.stop('SIGTERM');
});

// ================================================================== 7) 호환·내보내기 왕복·어드민 검증

const oldChoice = (id, text) => ({ id, text, imageId: null });
/** 미니게임 추가 전(type 필드가 없던 때)의 저장 형식 그대로. */
function oldQuiz(imageId = null) {
  return {
    title: '2026 송년회 퀴즈(옛 형식)',
    questions: [
      {
        id: 'a1b2c3d4e5f60718', body: { text: '첫째 문제\n둘째 줄', imageId },
        choices: [oldChoice('c0a1b2c3d4e5', '하나'), oldChoice('c1a1b2c3d4e5', '둘'), oldChoice('c2a1b2c3d4e5', '셋'), oldChoice('c3a1b2c3d4e5', '넷')],
        answerChoiceId: 'c1a1b2c3d4e5', timeLimitSec: 20,
      },
      {
        id: 'b1b2c3d4e5f60718', body: { text: 'OX 문제', imageId: null },
        choices: [oldChoice('d0a1b2c3d4e5', 'O'), oldChoice('d1a1b2c3d4e5', 'X')],
        answerChoiceId: 'd0a1b2c3d4e5', timeLimitSec: 5,
      },
    ],
  };
}

test('호환: type 없는 옛 quiz.json이 그대로 로드되어 진행되고, 옛 내보내기 파일이 그대로 가져와진다', { timeout: 60000 }, async (t) => {
  const dataDir = tmpDir(t);
  const quiz = oldQuiz();
  const raw = JSON.stringify(quiz);
  fs.writeFileSync(path.join(dataDir, 'quiz.json'), raw);
  const server = await startInProcess(t, { dataDir });
  const { cookie } = await server.login();
  const call = adminApi(server.base, cookie);

  const got = (await call('GET', '/api/admin/quiz')).data;
  assert.deepEqual(findKeys(got, ['type', 'targetMs']), [], '일반 문제에는 type이 붙지 않는다');
  assert.deepEqual(got.questions.map((q) => [q.id, q.body.text, q.answerChoiceId, q.timeLimitSec, q.choices.map((c) => c.id)]),
    quiz.questions.map((q) => [q.id, q.body.text, q.answerChoiceId, q.timeLimitSec, q.choices.map((c) => c.id)]));
  assert.deepEqual((await call('GET', '/api/admin/export')).data, { version: 1, quiz, images: [] });
  assert.equal(fs.readFileSync(path.join(dataDir, 'quiz.json'), 'utf8'), raw, '읽기만 해서는 파일이 바뀌지 않는다');

  // 그대로 게임이 된다. 일반 문제 state는 kind: 'quiz' 외에 미니게임 필드가 없다.
  const { host, code } = await openGame(t, server);
  const p = await joinPlayer(t, server, code, '가');
  await openItem(host, 0, [p]);
  const open = p.last();
  assert.equal(open.kind, 'quiz');
  assert.deepEqual(Object.keys(open).sort(), ['durationMs', 'kind', 'me', 'phase', 'playerCount', 'question', 'questionCount', 'questionIndex', 'remainingMs', 'title'].sort());
  assert.equal(open.question.body.text, '첫째 문제\n둘째 줄');
  assert.deepEqual(await p.emit('player:answer', { questionIndex: 0, choiceId: 'c1a1b2c3d4e5' }), { ok: true });
  const reveal = await p.waitState(phase('reveal', 0));
  assert.deepEqual([reveal.kind, reveal.correctChoiceId, reveal.me.correct, 'mini' in reveal], ['quiz', 'c1a1b2c3d4e5', true, false]);
  assert.deepEqual(Object.keys(reveal.me).sort(), ['canAnswer', 'choiceId', 'correct', 'gained', 'nickname', 'playerId', 'rank', 'score'].sort());
  const hostReveal = await host.waitState(phase('reveal', 0));
  assert.deepEqual(Object.keys(hostReveal).sort(), ['code', 'correctChoiceId', 'counts', 'joinUrl', 'kind', 'phase', 'playerCount', 'question', 'questionCount', 'questionIndex', 'title'].sort());
  await host.emit('host:end', {});

  // 옛 내보내기 파일(이미지 포함)을 가져오면 내보내기 결과가 파일과 같다.
  const imageId = crypto.randomBytes(16).toString('base64url');
  const bytes = fakeImage('png', 180, 3);
  const oldExport = { version: 1, quiz: oldQuiz(imageId), images: [{ id: imageId, mime: 'image/png', base64: bytes.toString('base64') }] };
  oldExport.quiz.title = '옛 내보내기';
  const imported = await call('POST', '/api/admin/import', oldExport);
  assert.equal(imported.status, 200, imported.text);
  assert.deepEqual(findKeys(imported.data, ['type', 'targetMs']), []);
  assert.deepEqual((await call('GET', '/api/admin/export')).data, oldExport, '내보내기 = 가져온 파일');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'quiz.json'), 'utf8')), oldExport.quiz, '저장 파일에도 type이 생기지 않는다');
  const img = await fetch(`${server.base}/img/${imageId}`);
  assert.ok(Buffer.from(await img.arrayBuffer()).equals(bytes));
});

test('호환: lastMini·kind가 없던 때의 스냅샷(순위표 단계)이 복구되어 끝까지 진행된다', { timeout: 60000 }, async (t) => {
  const dataDir = tmpDir(t);
  const quiz = oldQuiz();
  fs.writeFileSync(path.join(dataDir, 'quiz.json'), JSON.stringify(quiz));
  const tokens = [crypto.randomBytes(16).toString('base64url'), crypto.randomBytes(16).toString('base64url')];
  const ids = [crypto.randomBytes(8).toString('hex'), crypto.randomBytes(8).toString('hex')];
  // 미니게임 추가 전 서버가 쓰던 모양: lastMini, kickedNames, last.kind, last.canAnswer가 없다.
  fs.writeFileSync(path.join(dataDir, 'snapshot.json'), JSON.stringify({
    version: 1, savedAt: Date.now(), code: '4821', quiz, phase: 'leaderboard', questionIndex: 0, podiumStep: 0, joinSeq: 2,
    lastCounts: { c0a1b2c3d4e5: 1, c1a1b2c3d4e5: 1, c2a1b2c3d4e5: 0, c3a1b2c3d4e5: 0 },
    kickedTokens: [],
    players: [
      { playerId: ids[0], token: tokens[0], nickname: '가', joinOrder: 1, score: 0, correctCount: 0, correctTimeMs: 0, last: { questionIndex: 0, choiceId: 'c0a1b2c3d4e5', correct: false, gained: 0, prevRank: null } },
      { playerId: ids[1], token: tokens[1], nickname: '나', joinOrder: 2, score: 871, correctCount: 1, correctTimeMs: 2580, last: { questionIndex: 0, choiceId: 'c1a1b2c3d4e5', correct: true, gained: 871, prevRank: null } },
    ],
  }));
  const server = await startInProcess(t, { dataDir });
  assert.match(server.logs(), /저장된 게임을 복구했습니다 \(단계: leaderboard, 참가자 2명\)/);
  const { cookie } = await server.login();
  const host = client(t, server, { role: 'host', cookie });
  await host.connected();
  const board = await host.waitState(phase('leaderboard', 0));
  assert.equal(board.kind, 'quiz');
  assert.deepEqual(board.ranking, [
    { rank: 1, playerId: ids[1], nickname: '나', score: 871, gained: 871, rankDelta: 0 },
    { rank: 2, playerId: ids[0], nickname: '가', score: 0, gained: 0, rankDelta: 0 },
  ]);
  const a = await rejoin(t, server, '4821', { token: tokens[0], playerId: ids[0], nickname: '가' });
  const b = await rejoin(t, server, '4821', { token: tokens[1], playerId: ids[1], nickname: '나' });
  await openItem(host, 1, [a, b]);
  assert.deepEqual(await a.emit('player:answer', { questionIndex: 1, choiceId: 'd0a1b2c3d4e5' }), { ok: true });
  assert.deepEqual(await b.emit('player:answer', { questionIndex: 1, choiceId: 'd1a1b2c3d4e5' }), { ok: true });
  const reveal = await a.waitState(phase('reveal', 1));
  assert.deepEqual([reveal.kind, reveal.me.correct, reveal.me.gained > 900], ['quiz', true, true]);
  for (let i = 0; i < 6; i++) await host.emit('host:next', {});
  const final = await host.waitState(phase('final'));
  assert.deepEqual(final.ranking.map((r) => [r.rank, r.nickname, r.correctCount]), [[1, '가', 1], [2, '나', 1]]);
  assert.doesNotMatch(server.logs(), /전환 실패|스냅샷 복구 실패|처리 오류/);
});

test('어드민: 미니게임 추가·수정·순서·삭제와 입력 검증, 미니게임 포함 내보내기 -> 전체 삭제 -> 가져오기 왕복이 같다', { timeout: 60000 }, async (t) => {
  const server = await startInProcess(t);
  const { cookie } = await server.login();
  const call = adminApi(server.base, cookie);
  const up = await call('POST', '/api/admin/images', fakeImage('png', 150, 5), { 'Content-Type': 'image/png' });
  assert.equal(up.status, 201);
  assert.equal((await call('PUT', '/api/admin/quiz/title', { title: '왕복 퀴즈' })).status, 200);
  const quizBody = (text, extra = {}) => ({
    body: { text, imageId: null }, choices: [{ text: '가', imageId: null }, { text: '나', imageId: null }], answerIndex: 1, timeLimitSec: 10, ...extra,
  });
  const q1 = (await call('POST', '/api/admin/questions', quizBody('문제 하나', { body: { text: '문제 하나', imageId: up.data.imageId } }))).data;

  // 추가: stop
  const stop = await call('POST', '/api/admin/questions', { type: 'stop', targetMs: 7770 });
  assert.equal(stop.status, 201);
  assert.deepEqual(stop.data, {
    id: stop.data.id, type: 'stop', body: { text: '7.77초 멈추기', imageId: null, imageUrl: null }, choices: [], answerChoiceId: null, timeLimitSec: 13, targetMs: 7770,
  });
  // 목표 시간을 안 주면 기본 7770. 문구·보기·정답·제한 시간을 붙여 보내도 서버가 만든 값이 쓰인다.
  const stop2 = await call('POST', '/api/admin/questions', {
    type: 'stop', body: { text: '<b>가짜 문구</b>', imageId: up.data.imageId }, choices: [{ text: 'x' }, { text: 'y' }], answerIndex: 0, answerChoiceId: 'x', timeLimitSec: 60,
  });
  assert.equal(stop2.status, 201);
  assert.deepEqual([stop2.data.targetMs, stop2.data.body, stop2.data.choices, stop2.data.answerChoiceId, stop2.data.timeLimitSec],
    [7770, { text: '7.77초 멈추기', imageId: null, imageUrl: null }, [], null, 13]);
  // 추가: rps
  const rps = await call('POST', '/api/admin/questions', { type: 'rps' });
  assert.equal(rps.status, 201);
  assert.deepEqual(rps.data, { id: rps.data.id, type: 'rps', body: { text: '베팅 가위바위보', imageId: null, imageUrl: null }, choices: [], answerChoiceId: null, timeLimitSec: 20 });
  const q2 = (await call('POST', '/api/admin/questions', quizBody('문제 둘'))).data;
  assert.equal('type' in q2, false);

  // 검증
  const rejects = [
    { type: 'stop', targetMs: 999 }, { type: 'stop', targetMs: 20001 }, { type: 'stop', targetMs: 7770.5 }, { type: 'stop', targetMs: '7770' },
    { type: 'stop', targetMs: -1 }, { type: 'rps', timeLimitSec: 4 }, { type: 'rps', timeLimitSec: 61 }, { type: 'rps', timeLimitSec: 7.5 },
    { type: 'bomb' }, { type: 'STOP' }, { type: 7 }, { type: ['stop'] }, { type: '' },
  ];
  for (const body of rejects) {
    const res = await call('POST', '/api/admin/questions', body);
    assert.deepEqual([res.status, res.data && res.data.error], [400, 'VALIDATION'], JSON.stringify(body));
  }
  for (const [ms, text, sec] of [[1000, '1.00초 멈추기', 6], [20000, '20.00초 멈추기', 25], [3210, '3.21초 멈추기', 9]]) {
    const res = await call('PUT', `/api/admin/questions/${stop2.data.id}`, { type: 'stop', targetMs: ms });
    assert.deepEqual([res.status, res.data.id, res.data.targetMs, res.data.body.text, res.data.timeLimitSec], [200, stop2.data.id, ms, text, sec]);
  }
  for (const sec of [5, 60]) {
    const res = await call('PUT', `/api/admin/questions/${rps.data.id}`, { type: 'rps', timeLimitSec: sec });
    assert.deepEqual([res.status, res.data.timeLimitSec, res.data.id], [200, sec, rps.data.id]);
  }
  // 수정으로 종류를 바꿀 수 없다(미니게임 -> 일반, 일반 -> 미니게임, 미니게임끼리, type 생략).
  assert.equal((await call('PUT', `/api/admin/questions/${stop.data.id}`, quizBody('바꿔치기'))).status, 400);
  assert.equal((await call('PUT', `/api/admin/questions/${stop.data.id}`, { targetMs: 5000 })).status, 400);
  assert.equal((await call('PUT', `/api/admin/questions/${stop.data.id}`, { type: 'rps' })).status, 400);
  assert.equal((await call('PUT', `/api/admin/questions/${q2.id}`, { type: 'stop', targetMs: 5000 })).status, 400);
  assert.equal((await call('PUT', `/api/admin/questions/${q2.id}`, { type: 'quiz', ...quizBody('문제 둘(수정)') })).status, 200);

  // 순서 변경: 문제 -> 멈추기 -> 문제 -> 가위바위보 -> 멈추기
  const ids = [q1.id, stop.data.id, q2.id, rps.data.id, stop2.data.id];
  const ordered = await call('PUT', '/api/admin/questions/order', { ids });
  assert.equal(ordered.status, 200);
  assert.deepEqual(ordered.data.questions.map((q) => [q.id, q.type || 'quiz']), ids.map((id, i) => [id, ['quiz', 'stop', 'quiz', 'rps', 'stop'][i]]));

  // 쿠키 없이는 미니게임 설정도 볼 수 없다.
  assert.equal((await fetch(`${server.base}/api/admin/quiz`)).status, 401);

  // 내보내기 -> 전체 삭제 -> 가져오기
  const exported = (await call('GET', '/api/admin/export')).data;
  assert.deepEqual(exported.quiz.questions.map((q) => [q.type, q.targetMs]), [[undefined, undefined], ['stop', 7770], [undefined, undefined], ['rps', undefined], ['stop', 3210]]);
  assert.equal(exported.version, 1);
  const diskBefore = JSON.parse(fs.readFileSync(path.join(server.dataDir, 'quiz.json'), 'utf8'));
  assert.deepEqual(diskBefore, exported.quiz);
  const listBefore = (await call('GET', '/api/admin/quiz')).data;
  assert.equal((await call('DELETE', '/api/admin/data')).status, 204);
  assert.deepEqual((await call('GET', '/api/admin/quiz')).data, { title: '', questions: [] });
  const imported = await call('POST', '/api/admin/import', exported);
  assert.equal(imported.status, 200, imported.text);
  assert.deepEqual(imported.data, listBefore);
  assert.deepEqual((await call('GET', '/api/admin/export')).data, exported, '왕복 뒤 내보내기가 같다');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(server.dataDir, 'quiz.json'), 'utf8')), diskBefore, '저장 파일도 같다');
  assert.deepEqual((await call('GET', '/api/admin/quiz')).data, listBefore);

  // 가져오기 파일의 미니게임 항목도 같은 검증을 거친다. 실패하면 기존 데이터는 그대로다.
  const tamper = (fn) => { const copy = JSON.parse(JSON.stringify(exported)); fn(copy.quiz.questions); return copy; };
  for (const [label, file] of [
    ['목표 시간 범위 밖', tamper((qs) => { qs[1].targetMs = 500; })],
    ['모르는 type', tamper((qs) => { qs[3].type = 'bomb'; })],
    ['rps 제한 시간 범위 밖', tamper((qs) => { qs[3].timeLimitSec = 600; })],
  ]) {
    const res = await call('POST', '/api/admin/import', file);
    assert.deepEqual([res.status, res.data.error], [400, 'VALIDATION'], label);
  }
  assert.deepEqual((await call('GET', '/api/admin/export')).data, exported);
  // 문구·보기·정답을 손으로 고친 미니게임 항목은 서버가 만든 값으로 정리된다.
  const forged = tamper((qs) => {
    qs[1].body = { text: '<img src=x onerror=alert(1)>', imageId: null };
    qs[1].choices = [{ id: 'zz', text: '가짜', imageId: null }];
    qs[1].answerChoiceId = 'zz';
    qs[1].timeLimitSec = 999;
  });
  assert.equal((await call('POST', '/api/admin/import', forged)).status, 200);
  assert.deepEqual((await call('GET', '/api/admin/export')).data, exported);

  // 그대로 게임이 만들어지고 문항 수·종류가 맞다.
  const { host } = await openGame(t, server);
  assert.equal((await host.waitState(phase('lobby'))).questionCount, 5);
  await host.emit('host:end', {});

  // 삭제
  assert.equal((await call('DELETE', `/api/admin/questions/${stop.data.id}`)).status, 204);
  assert.equal((await call('DELETE', `/api/admin/questions/${rps.data.id}`)).status, 204);
  assert.deepEqual((await call('GET', '/api/admin/quiz')).data.questions.map((q) => q.type || 'quiz'), ['quiz', 'quiz', 'stop']);
});

// ================================================================== 8) 공정성: 허용 오차로 기록을 얼마나 고칠 수 있는가

// 현재 동작을 수치로 남기는 테스트다. 서버는 (서버 측정 − 보낸 값)이 −TOL_EARLY ~ +TOL_LATE(현재 −100 ~ +400ms)면 보낸 값을 믿는다.
// 그래서 화면을 고친 참가자는 목표 시각에 맞춰 누르지 않아도, 목표 100ms 전 ~ 400ms 후에 도착하도록만 보내면 오차 0이 된다.
// 경계는 서버 상수에서 계산한다. 다만 아래 고정 시나리오(±80ms, ±200ms, 1.4초 등)는 TOL_EARLY가 80~190ms,
// TOL_LATE가 200~1300ms 범위일 때만 뜻이 맞는다(범위를 벗어나면 맨 앞의 확인에서 실패한다).
test('공정성: 허용 오차 안에서 값만 고치면 실제로 누른 시각과 무관하게 오차 0이 된다(현재 동작 기록)', { timeout: 60000 }, async (t) => {
  assert.ok(TOL_EARLY_MS >= 80 && TOL_EARLY_MS <= 190 && TOL_LATE_MS >= 200 && TOL_LATE_MS <= 1300,
    `이 시나리오가 가정하는 허용 오차 범위를 벗어났다(${TOL_EARLY_MS}/${TOL_LATE_MS}). 시나리오를 다시 짜야 한다`);
  const server = await startInProcess(t);
  const { cookie } = await server.login();
  const TARGET = 1000;
  const IN_LATE = TOL_LATE_MS - 100; // 늦는 쪽 창 안(현재 +300ms)
  const SHAVE = TOL_LATE_MS - 50; // 늦게 누른 사람이 깎아 보는 양(현재 350ms)
  await seedItems(server, cookie, [{ type: 'stop', targetMs: TARGET }]);
  const { host, code } = await openGame(t, server);
  // [이름, 실제로 보내는 시각(ms), 보내는 값]
  const plan = [
    ['정직(+40ms)', TARGET + 40, (now) => now],
    ['80ms일찍+값조작', TARGET - 75, () => TARGET],
    ['창안늦게+값조작', TARGET + IN_LATE, () => TARGET],
    ['1.4초늦게+값조작', TARGET + 1400, () => TARGET],
    ['200ms일찍+값조작', TARGET - 200, () => TARGET],
    ['200ms일찍+깎기', TARGET - 200, (now) => now + (TOL_EARLY_MS - 10)],
    ['1.6초늦게+값조작', TARGET + 1600, () => TARGET],
    ['1.9초늦게+깎기', TARGET + 1900, (now) => now - SHAVE],
  ];
  const players = [];
  for (const [name] of plan) players.push(await joinPlayer(t, server, code, name.slice(0, 12)));
  await openItem(host, 0, players);
  const sent = await Promise.all(plan.map(([, at, claim], i) => sendStop(players[i], 0, at, claim)));
  for (const s of sent) assert.deepEqual(s.ack, { ok: true });
  const hs = await host.waitState(phase('reveal', 0));
  const rec = plan.map(([name], i) => hs.mini.records.find((r) => r.playerId === players[i].playerId));
  for (const [i, [name]] of plan.entries()) {
    t.diagnostic(`${name}: 실제 전송 ${Math.round(sent[i].sentMs)}ms, 보낸 값 ${sent[i].claimed}, 기록 ${rec[i].elapsedMs}ms(${rec[i].source}), 오차 ${rec[i].errorMs}, lagMs ${rec[i].lagMs}, ${rec[i].rank}위 ${rec[i].gained}점`);
    assertLag(rec[i], sent[i], name);
  }
  const [honest, early80, lateIn, late1400, early200, early200shave, late1600, late1900shave] = rec;
  // 정직한 참가자: 누른 시각이 그대로 기록
  assert.deepEqual([honest.source, honest.elapsedMs], ['client', sent[0].claimed]);
  assert.ok(honest.errorMs >= 35 && honest.errorMs <= 40 + SLACK_MS, `정직한 참가자 오차 ${honest.errorMs}`);
  // 오차 0 구간: 서버 도착이 목표 −TOL_EARLY ~ +TOL_LATE 사이면 값만 고쳐 오차 0, 1위 최고점
  for (const r of [early80, lateIn]) assert.deepEqual([r.source, r.elapsedMs, r.errorMs, r.rank, r.gained], ['client', TARGET, 0, 1, STOP_MAX]);
  assert.ok(sent[2].sentMs - TARGET >= IN_LATE - 10, `실제로는 목표보다 약 ${IN_LATE}ms 늦게 눌렀다(${Math.round(sent[2].sentMs - TARGET)}ms)`); // 타이머가 1ms쯤 일찍 깰 수 있다
  assert.equal(honest.rank, 3, '40ms 오차의 정직한 참가자가 3위로 밀린다');
  // 구간 밖에서 목표값을 보내면 서버 값으로 바뀐다. 1.4초 늦게 누르고 목표값을 적어도 이제는 서버 측정값이다.
  assert.equal(late1400.source, 'server');
  assert.ok(late1400.errorMs >= 1390 && late1400.errorMs <= 1400 + SLACK_MS, `1.4초 늦게 누른 서버 측정 오차 ${late1400.errorMs}`);
  assert.ok(late1400.rank > honest.rank && late1400.gained < honest.gained, '1.4초 늦게 누른 조작 기록은 정직한 참가자보다 아래다');
  assert.equal(early200.source, 'server');
  assert.ok(early200.errorMs >= -210 && early200.errorMs < -TOL_EARLY_MS, `일찍 누른 서버 측정 오차 ${early200.errorMs}`);
  assert.equal(late1600.source, 'server');
  assert.ok(late1600.errorMs >= 1590 && late1600.errorMs <= 1600 + SLACK_MS, `늦게 누른 서버 측정 오차 ${late1600.errorMs}`);
  // 구간 밖이어도 허용 오차만큼은 깎을 수 있다: 일찍 누르면 최대 TOL_EARLY, 늦게 누르면 최대 TOL_LATE.
  assert.equal(early200shave.source, 'client');
  assert.ok(Math.abs(early200shave.errorMs) < Math.abs(early200.errorMs) - 50, `일찍: ${early200.errorMs} -> ${early200shave.errorMs}`);
  assert.equal(late1900shave.source, 'client');
  assert.ok(late1900shave.errorMs >= 1900 - SHAVE - 5 && late1900shave.errorMs <= 1900 - SHAVE + SLACK_MS, `늦게: 실제 +1900ms가 ${late1900shave.errorMs}ms로`);
  // 진행자 화면에서 조작한 기록과 정직한 기록은 source로 구분되지 않는다(둘 다 client).
  assert.deepEqual([early80.source, lateIn.source, honest.source], ['client', 'client', 'client']);
  // lagMs에는 값을 얼마나 당겨 적었는지가 남는다(늦게 누르고 조작한 쪽은 크다). 화면은 아직 쓰지 않는다.
  // 일찍 누르고 조작한 기록의 lagMs는 음수로, 시계가 조금 빠른 정직한 기기와 값만으로는 구분되지 않는다.
  assert.ok(honest.lagMs >= -5 && honest.lagMs <= SLACK_MS, `정직한 참가자 lagMs ${honest.lagMs}`);
  assert.ok(lateIn.lagMs >= IN_LATE - 10 && lateIn.lagMs <= TOL_LATE_MS, `창 안에서 늦게 누른 조작 기록 lagMs ${lateIn.lagMs}`);
  assert.ok(late1900shave.lagMs >= SHAVE - 5 && late1900shave.lagMs <= TOL_LATE_MS, `깎은 기록 lagMs ${late1900shave.lagMs}`);
  assert.ok(early80.lagMs >= -TOL_EARLY_MS && early80.lagMs < 0, `일찍 누른 조작 기록 lagMs ${early80.lagMs}`);
  t.diagnostic(`오차 0을 만들 수 있는 도착 구간의 폭: ${TOL_EARLY_MS + TOL_LATE_MS}ms (목표 −${TOL_EARLY_MS}ms ~ +${TOL_LATE_MS}ms)`);
});
