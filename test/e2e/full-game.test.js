'use strict';

// 항목 1·2: 20명이 동시에 12문제를 완주한다(파일 Store, 실소켓, intro만 40ms로 줄인 앱).
//  - 서버 점수·순위를 테스트가 따로 구현한 공식과 대조한다.
//  - reveal 전에 받은 모든 페이로드에 정답 정보가 없는지 허용 필드 목록으로 확인한다.

const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const {
  startInProcess, client, phase, adminApi, fakeImage, seedQuiz, openGame, joinPlayer,
  expectedScore, expectedOrder, findKeys, mulberry32, sleep,
} = require('./helpers');

const PLAYERS = 20;
const QUESTIONS = 12;
const DURATION_MS = 5000;
// 서버 수신 시각은 [보낸 시각, ack 받은 시각] 안에 있고, 서버가 문제를 연 시각은 open state를 받은 시각보다 조금 앞선다.
// 같은 기기 안이라 이 차이는 수 ms지만 20명이 한꺼번에 움직이므로 여유를 둔다.
const LATENCY_SLACK_MS = 150;

const FORBIDDEN = ['correctChoiceId', 'counts', 'answerChoiceId', 'answerIndex', 'correct', 'gained', 'ranking', 'revealed', 'rank', 'choiceId'];
const PRE_REVEAL = ['idle', 'lobby', 'intro', 'open'];
const COMMON_KEYS = ['phase', 'questionIndex', 'questionCount', 'playerCount', 'title'];
const ALLOWED = {
  host: {
    idle: [...COMMON_KEYS, 'code', 'joinUrl'],
    lobby: [...COMMON_KEYS, 'code', 'joinUrl'],
    intro: [...COMMON_KEYS, 'code', 'joinUrl', 'kind', 'remainingMs', 'preload'],
    open: [...COMMON_KEYS, 'code', 'joinUrl', 'kind', 'question', 'durationMs', 'remainingMs', 'progress'],
  },
  player: {
    idle: [...COMMON_KEYS, 'me'],
    lobby: [...COMMON_KEYS, 'me'],
    intro: [...COMMON_KEYS, 'me', 'kind', 'remainingMs', 'preload'],
    open: [...COMMON_KEYS, 'me', 'kind', 'question', 'durationMs', 'remainingMs'],
  },
};
const ME_KEYS = { idle: ['playerId', 'nickname', 'score'], lobby: ['playerId', 'nickname', 'score'], intro: ['playerId', 'nickname', 'score'], open: ['playerId', 'nickname', 'score', 'answeredChoiceId', 'canAnswer'] };

const onlyKeys = (obj, allowed, label) => {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  assert.deepEqual(extra, [], `${label}: 허용하지 않은 필드 ${extra.join(',')}`);
};

/** 한 소켓이 받은 전체 기록에서 reveal 전 페이로드를 검사한다. 검사한 페이로드 수를 돌려준다. */
function scanLog(c, label) {
  let current = null; // 마지막으로 받은 state의 단계
  let checked = 0;
  for (const { event, payload } of c.log) {
    if (event === 'state') {
      current = payload.phase;
      if (!PRE_REVEAL.includes(current)) continue;
      checked += 1;
      const where = `${label} state(${current}, 문제 ${payload.questionIndex})`;
      assert.deepEqual(findKeys(payload, FORBIDDEN), [], `${where}: 정답 관련 필드`);
      onlyKeys(payload, ALLOWED[c.role][current], where);
      if (payload.me) onlyKeys(payload.me, ME_KEYS[current], `${where}.me`);
      if (payload.question) {
        onlyKeys(payload.question, ['body', 'choices'], `${where}.question`);
        onlyKeys(payload.question.body, ['text', 'imageUrl'], `${where}.question.body`);
        for (const ch of payload.question.choices) onlyKeys(ch, ['id', 'text', 'imageUrl'], `${where}.choice`);
      }
      if (payload.progress) onlyKeys(payload.progress, ['answered', 'total'], `${where}.progress`);
    } else if (event === 'progress') {
      checked += 1;
      assert.equal(c.role, 'host', `${label}: progress는 진행자만 받는다`);
      onlyKeys(payload, ['answered', 'total'], `${label} progress`);
    } else if (event === 'players') {
      checked += 1;
      assert.equal(c.role, 'host', `${label}: players는 진행자만 받는다`);
      onlyKeys(payload, ['players'], `${label} players`);
      for (const p of payload.players) onlyKeys(p, ['playerId', 'nickname', 'connected'], `${label} players[]`);
    } else {
      assert.fail(`${label}: 예상하지 못한 이벤트 ${event} ${JSON.stringify(payload)}`);
    }
  }
  return checked;
}

test('20명 12문제 완주: 점수·순위가 공식과 일치하고 reveal 전에는 정답이 새지 않는다', { timeout: 120000 }, async (t) => {
  const server = await startInProcess(t);
  const { cookie } = await server.login();
  const call = adminApi(server.base, cookie);

  // 이미지가 있는 문제 2개(문제 이미지 1, 보기 이미지 4)
  const images = [];
  for (const [i, kind] of ['png', 'jpeg', 'gif', 'webp', 'png'].entries()) {
    const bytes = fakeImage(kind, 200 + i, 10 + i);
    const up = await call('POST', '/api/admin/images', bytes, { 'Content-Type': `image/${kind}` });
    assert.equal(up.status, 201);
    images.push({ id: up.data.imageId, url: up.data.url, bytes, mime: `image/${kind}` });
  }
  const specs = Array.from({ length: QUESTIONS }, (_, i) => ({
    choices: i === 2 ? 2 : i === 7 ? 3 : 4,
    answerIndex: (i * 3 + 1) % (i === 2 ? 2 : i === 7 ? 3 : 4),
    timeLimitSec: DURATION_MS / 1000,
  }));
  specs[1].bodyImageId = images[0].id;
  specs[5].choiceImageIds = images.slice(1).map((x) => x.id);
  const questions = await seedQuiz(server.base, cookie, specs);
  const answerOf = (q) => questions[q].answerChoiceId;
  const wrongOf = (q, n = 0) => questions[q].choices.filter((c) => c.id !== answerOf(q))[n % (questions[q].choices.length - 1)].id;

  const host = client(t, server, { role: 'host', cookie });
  await host.connected();
  // 입장하지 않고 지켜보기만 하는 참가자 소켓(웹소켓, 롱폴링)
  const lurker = client(t, server);
  const lurkerPolling = client(t, server, { transports: ['polling'] });
  await Promise.all([lurker.connected(), lurkerPolling.connected()]);

  const created = await host.emit('host:create', {});
  assert.equal(created.ok, true);
  assert.match(created.code, /^\d{4}$/);

  // 20명 동시 입장
  const players = await Promise.all(Array.from({ length: PLAYERS }, (_, i) => joinPlayer(t, server, created.code, `p${String(i + 1).padStart(2, '0')}`)));
  await host.waitState((s) => s.phase === 'lobby' && s.playerCount === PLAYERS);
  await sleep(50);
  const roster = host.log.filter((e) => e.event === 'players').pop().payload.players;
  assert.equal(roster.length, PLAYERS);
  const joinOrder = new Map(roster.map((p, i) => [p.playerId, i + 1]));
  assert.equal(new Set(players.map((p) => p.playerId)).size, PLAYERS);
  assert.equal(new Set(players.map((p) => p.token)).size, PLAYERS);

  // 답안 계획. 17~19번(끝 3명)은 한 번도 못 맞힌다 -> 0점 동점, 입장 순으로 갈려야 한다.
  // 14~16번은 딱 한 문제만 맞힌다 -> 최종 correctTimeMs로 점수 공식을 정확히 대조할 수 있다.
  // 문제 3, 8에서는 5번·11번이 답하지 않는다 -> 제한 시간 만료로 공개된다.
  const rand = mulberry32(20261203);
  const plan = players.map((_, p) => Array.from({ length: QUESTIONS }, (__, q) => {
    const delayMs = Math.floor(rand() * 400);
    if ((q === 3 || q === 8) && (p === 5 || p === 11)) return { kind: 'none' };
    if (p >= 17) return { kind: 'wrong', delayMs, pick: p + q };
    if (p >= 14) return { kind: q === p - 12 ? 'correct' : 'wrong', delayMs: 300 + (p - 14) * 400, pick: p + q };
    return { kind: rand() < 0.7 ? 'correct' : 'wrong', delayMs, pick: p + q };
  }));

  const tally = players.map(() => ({ score: 0, correctCount: 0, minTime: 0, maxTime: 0 }));
  let prevRanks = null;

  for (let q = 0; q < QUESTIONS; q++) {
    const sentAt = performance.now();
    const nextAck = await host.emit('host:next', {});
    assert.equal(nextAck.ok, true);
    const opens = await Promise.all(players.map((c) => c.waitState(phase('open', q), 4000)));
    const hostOpen = await host.waitState(phase('open', q), 4000);
    assert.equal(hostOpen.durationMs, DURATION_MS);
    assert.ok(hostOpen.remainingMs <= DURATION_MS && hostOpen.remainingMs > DURATION_MS - 500, `remainingMs=${hostOpen.remainingMs}`);
    assert.deepEqual(hostOpen.question.choices.map((c) => c.id), questions[q].choices.map((c) => c.id), '보기 순서는 등록한 순서');
    assert.ok(performance.now() - sentAt < 2000);

    // 계획대로 동시에 답한다.
    const sends = await Promise.all(players.map(async (c, p) => {
      const step = plan[p][q];
      if (step.kind === 'none') return null;
      const openAt = opens[p].__at;
      const wait = step.delayMs - (performance.now() - openAt);
      if (wait > 0) await sleep(wait);
      const choiceId = step.kind === 'correct' ? answerOf(q) : wrongOf(q, step.pick);
      const before = performance.now();
      const ack = await c.emit('player:answer', { questionIndex: q, choiceId });
      const after = performance.now();
      assert.deepEqual(ack, { ok: true }, `p${p} 문제 ${q} 답 ack`);
      return { choiceId, minElapsed: before - openAt, maxElapsed: after - openAt + LATENCY_SLACK_MS };
    }));

    const everyoneAnswers = plan.every((row) => row[q].kind !== 'none');
    const revealWait = everyoneAnswers ? 3000 : DURATION_MS + 2000;
    const hostReveal = await host.waitState(phase('reveal', q), revealWait);
    const reveals = await Promise.all(players.map((c) => c.waitState(phase('reveal', q), revealWait)));
    if (!everyoneAnswers) {
      const took = hostReveal.__at - hostOpen.__at;
      assert.ok(took >= DURATION_MS - 50 && took <= DURATION_MS + 600, `시간 초과 공개까지 ${took.toFixed(0)}ms`);
    }

    // 정답·보기별 응답 수
    assert.equal(hostReveal.correctChoiceId, answerOf(q));
    const expectedCounts = Object.fromEntries(questions[q].choices.map((c) => [c.id, 0]));
    for (const s of sends) if (s) expectedCounts[s.choiceId] += 1;
    assert.deepEqual(hostReveal.counts, expectedCounts);

    for (const [p, r] of reveals.entries()) {
      const step = plan[p][q];
      const s = sends[p];
      assert.equal(r.correctChoiceId, answerOf(q));
      assert.deepEqual(r.counts, expectedCounts);
      assert.equal(r.me.choiceId, s ? s.choiceId : null, `p${p} 문제 ${q} choiceId`);
      assert.equal(r.me.correct, step.kind === 'correct', `p${p} 문제 ${q} correct`);
      assert.equal(r.me.canAnswer, true);
      if (step.kind === 'correct') {
        const hi = expectedScore(true, s.minElapsed, DURATION_MS);
        const lo = expectedScore(true, s.maxElapsed, DURATION_MS);
        assert.ok(r.me.gained >= lo && r.me.gained <= hi, `p${p} 문제 ${q}: gained ${r.me.gained}가 공식 범위 [${lo}, ${hi}] 밖`);
        tally[p].correctCount += 1;
        tally[p].minTime += s.minElapsed;
        tally[p].maxTime += s.maxElapsed;
      } else {
        assert.equal(r.me.gained, 0, `p${p} 문제 ${q}: 오답·미응답은 0점`);
      }
      tally[p].score += r.me.gained;
      assert.equal(r.me.score, tally[p].score, `p${p} 문제 ${q}: 누적 점수`);
    }

    // 순위표
    await host.emit('host:next', {});
    const board = await host.waitState(phase('leaderboard', q));
    const boards = await Promise.all(players.map((c) => c.waitState(phase('leaderboard', q))));
    assert.equal(board.ranking.length, PLAYERS);
    assert.deepEqual(board.ranking.map((r) => r.rank), Array.from({ length: PLAYERS }, (_, i) => i + 1), '공동 순위 없이 1..20');
    assert.equal(new Set(board.ranking.map((r) => r.playerId)).size, PLAYERS);
    for (let i = 1; i < board.ranking.length; i++) {
      assert.ok(board.ranking[i - 1].score >= board.ranking[i].score, '점수 내림차순');
    }
    const ranks = new Map();
    for (const row of board.ranking) {
      const p = players.findIndex((c) => c.playerId === row.playerId);
      assert.ok(p >= 0);
      ranks.set(row.playerId, row.rank);
      assert.equal(row.nickname, players[p].nickname);
      assert.equal(row.score, tally[p].score);
      assert.equal(row.gained, reveals[p].me.gained);
      assert.equal(row.rankDelta, prevRanks ? prevRanks.get(row.playerId) - row.rank : 0, `문제 ${q} ${row.nickname} rankDelta`);
      assert.equal(boards[p].me.rank, row.rank);
      assert.equal(reveals[p].me.rank, row.rank, 'reveal의 me.rank는 순위표와 같다');
      assert.deepEqual(boards[p].ranking, board.ranking);
    }
    // 0점 3명은 입장 순서대로 맨 아래
    assert.deepEqual(board.ranking.slice(-3).map((r) => r.nickname), ['p18', 'p19', 'p20']);
    prevRanks = ranks;
  }

  // 시상대: 공개된 순위만 내려온다.
  const podium = [];
  for (let step = 0; step <= 3; step++) {
    await host.emit('host:next', {});
    const s = await host.waitState((x) => x.phase === 'podium' && x.step === step);
    const ps = await players[0].waitState((x) => x.phase === 'podium' && x.step === step);
    assert.deepEqual(ps.revealed, s.revealed);
    assert.equal(findKeys(s, ['ranking']).length, 0);
    podium.push(s.revealed);
  }
  assert.deepEqual(podium.map((r) => r.map((x) => x.rank)), [[], [3], [2, 3], [1, 2, 3]]);

  await host.emit('host:next', {});
  const final = await host.waitState(phase('final'));
  const finals = await Promise.all(players.map((c) => c.waitState(phase('final'))));
  assert.deepEqual((await host.emit('host:next', {})).phase, 'final', 'final에서 next는 그대로');

  // 최종 순위: 전원 포함, 공동 순위 없음
  assert.equal(final.ranking.length, PLAYERS);
  assert.deepEqual(final.ranking.map((r) => r.rank), Array.from({ length: PLAYERS }, (_, i) => i + 1));
  assert.deepEqual(new Set(final.ranking.map((r) => r.playerId)), new Set(players.map((c) => c.playerId)));
  assert.deepEqual(podium[3], final.ranking.slice(0, 3).map((r) => ({ rank: r.rank, nickname: r.nickname, score: r.score })));

  const rows = final.ranking.map((r) => ({ ...r, joinOrder: joinOrder.get(r.playerId) }));
  // 순위 규칙을 따로 구현한 정렬과 정확히 같아야 한다.
  assert.deepEqual(expectedOrder(rows).map((r) => r.playerId), final.ranking.map((r) => r.playerId), '총점 > 정답 수 > 누적 응답 시간 > 입장 순');
  for (const row of rows) {
    const p = players.findIndex((c) => c.playerId === row.playerId);
    assert.equal(row.score, tally[p].score, `${row.nickname} 총점 = 문제별 획득 점수의 합`);
    assert.equal(row.correctCount, tally[p].correctCount, `${row.nickname} 정답 수`);
    assert.equal(row.correctCount, plan[p].filter((s) => s.kind === 'correct').length);
    assert.ok(Number.isInteger(row.correctTimeMs));
    assert.ok(row.correctTimeMs >= Math.floor(tally[p].minTime) && row.correctTimeMs <= Math.ceil(tally[p].maxTime),
      `${row.nickname} 누적 응답 시간 ${row.correctTimeMs}가 측정 범위 [${tally[p].minTime.toFixed(0)}, ${tally[p].maxTime.toFixed(0)}] 밖`);
    // 모든 문제의 제한 시간이 같으므로 총점 = 1000×정답 수 − 누적 시간/10 (문제마다 반올림 오차 0.5 이내)
    const exact = 1000 * row.correctCount - (500 * row.correctTimeMs) / DURATION_MS;
    assert.ok(Math.abs(row.score - exact) <= 0.5 * row.correctCount + 1e-9, `${row.nickname}: 총점 ${row.score} vs 공식 ${exact}`);
    if (row.correctCount === 1) {
      assert.equal(row.score, expectedScore(true, row.correctTimeMs, DURATION_MS), `${row.nickname}: 한 문제만 맞힌 사람은 공식과 정확히 같다`);
    }
    if (row.correctCount === 0) assert.deepEqual([row.score, row.correctTimeMs], [0, 0]);
    assert.equal(finals[p].me.rank, row.rank);
    assert.equal(finals[p].me.score, row.score);
    assert.deepEqual(finals[p].ranking, final.ranking);
  }
  // 한 문제만 맞힌 3명(p15~p17)은 실제로 있었고, 0점 3명은 입장 순서대로 18~20위
  assert.equal(rows.filter((r) => r.correctCount === 1).length >= 3, true);
  assert.deepEqual(final.ranking.slice(-3).map((r) => [r.rank, r.nickname]), [[18, 'p18'], [19, 'p19'], [20, 'p20']]);

  // ---- 항목 2: 지금까지 받은 모든 페이로드를 검사한다.
  let checked = scanLog(host, 'host');
  for (const [i, c] of players.entries()) checked += scanLog(c, `player ${i}`);
  for (const [name, c] of [['lurker(ws)', lurker], ['lurker(polling)', lurkerPolling]]) {
    assert.ok(c.states.length >= QUESTIONS * 4, `${name}도 단계마다 state를 받았다`);
    for (const s of c.states) {
      assert.deepEqual(Object.keys(s).sort(), [...COMMON_KEYS].sort(), `${name}: 입장하지 않은 소켓은 공통 필드만 (${s.phase})`);
    }
    assert.ok(c.log.every((e) => e.event === 'state'));
  }
  t.diagnostic(`reveal 전 페이로드 ${checked}개 검사 (host 1 + player ${PLAYERS}), 미입장 소켓 state ${lurker.states.length + lurkerPolling.states.length}개`);
  assert.ok(checked > PLAYERS * QUESTIONS * 2);

  // 진행자가 open에서 받는 progress는 응답 수만 있다(보기별 수 없음).
  const progress = host.log.filter((e) => e.event === 'progress').map((e) => e.payload);
  assert.ok(progress.length >= PLAYERS * (QUESTIONS - 2));
  assert.ok(progress.every((p) => Number.isInteger(p.answered) && Number.isInteger(p.total) && p.answered <= p.total));

  // 이미지: intro의 preload에 그 문제 이미지가 섞여서 오고, /img는 올린 바이트만 그대로 준다.
  const intro5 = players[0].states.find(phase('intro', 5));
  assert.deepEqual([...intro5.preload].sort(), images.slice(1).map((x) => x.url).sort());
  const intro1 = players[0].states.find(phase('intro', 1));
  assert.deepEqual(intro1.preload, [images[0].url]);
  const open5 = players[0].states.find(phase('open', 5));
  assert.deepEqual(open5.question.choices.map((c) => c.imageUrl), images.slice(1).map((x) => x.url));
  for (const img of images) {
    const res = await fetch(server.base + img.url);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), img.mime);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(img.bytes));
    for (const [name, value] of res.headers) {
      for (const q of questions) assert.ok(!value.includes(q.answerChoiceId), `/img 헤더 ${name}`);
    }
  }
  assert.equal(server.logs().includes('전환 실패'), false);
  assert.equal(server.logs().includes('감시 타이머'), false);
});

test('참가자가 볼 수 있는 HTTP 응답에는 문제 진행 중 정답 정보가 없다', async (t) => {
  const server = await startInProcess(t, { introMs: 20 });
  const { cookie } = await server.login();
  const questions = await seedQuiz(server.base, cookie, [{ text: '비밀 문제', answerIndex: 2, timeLimitSec: 20 }, { answerIndex: 1 }]);
  const { host, code } = await openGame(t, server);
  const p = await joinPlayer(t, server, code, 'http확인');
  await host.emit('host:next', {});
  await p.waitState(phase('open', 0));

  const secretIds = questions.map((q) => q.answerChoiceId);
  const open = [
    '/', '/host', '/admin', '/healthz', '/js/play.js', '/js/host.js', '/js/common.js', '/js/admin.js', '/js/mock.js',
    '/common.css', '/socket.io/socket.io.js',
  ];
  const closed401 = ['/api/admin/quiz', '/api/admin/export', '/api/admin/session', '/api/host/qr.svg'];
  const closed404 = [
    '/api/quiz', '/api/state', '/api/game', '/api/questions', '/api/snapshot', '/quiz.json', '/snapshot.json',
    '/data/quiz.json', '/data/snapshot.json', '/server/game.js', '/package.json', '/.env', '/README.md',
    '/%2e%2e/data/quiz.json', '/..%2fdata%2fquiz.json', '/js/..%2f..%2fdata%2fquiz.json', '/img/quiz.json', '/img/..%2fquiz.json',
  ];
  for (const url of [...open, ...closed401, ...closed404]) {
    const res = await fetch(server.base + url);
    const body = await res.text();
    if (closed401.includes(url)) assert.equal(res.status, 401, url);
    if (closed404.includes(url)) assert.ok(res.status === 404 || res.status === 400 || res.status === 403, `${url} -> ${res.status}`);
    if (open.includes(url)) assert.equal(res.status, 200, url);
    assert.ok(!body.includes('answerChoiceId') || open.includes(url), `${url}: answerChoiceId`);
    for (const id of secretIds) assert.ok(!body.includes(id), `${url}: 정답 보기 id`);
    assert.ok(!body.includes('비밀 문제'), `${url}: 문제 문구`);
  }
  // 롱폴링 핸드셰이크 원문에도 없다.
  const poll = await (await fetch(`${server.base}/socket.io/?EIO=4&transport=polling`)).text();
  assert.ok(!secretIds.some((id) => poll.includes(id)));
  // 문제가 열려 있는 동안 스냅샷 파일(서버 내부)은 있지만 HTTP로는 닿지 않는다는 것을 위에서 확인했다.
  assert.equal(server.game.phase, 'open');
});
