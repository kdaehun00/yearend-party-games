'use strict';

// 항목 9: 실제 서버 프로세스(node server/index.js, 파일 Store)를 죽였다 같은 DATA_DIR로 다시 띄운다.
//  - 문제 세트·이미지가 남는지
//  - 게임 스냅샷이 복구되는지, open 중이었다면 직전 안정 단계로 돌아가는지

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  startProcess, tmpDir, client, phase, adminApi, fakeImage, seedQuiz, openGame, joinPlayer, sleep,
} = require('./helpers');

async function rejoin(t, server, code, old) {
  const c = client(t, server);
  await c.connected();
  const ack = await c.emit('player:join', { code, playerToken: old.token });
  return { c, ack };
}

test('재시작 복구(SIGKILL): 문제 세트·이미지 유지, open 중이면 직전 순위표로, 첫 문제 open 중이면 대기실로', { timeout: 120000 }, async (t) => {
  const dataDir = tmpDir(t);
  let server = await startProcess(t, { dataDir });
  assert.match(server.logs(), /\[store\] 로컬 파일/);
  assert.ok(server.logs().includes(dataDir));
  let { cookie } = await server.login();
  const call = adminApi(server.base, cookie);
  const image = fakeImage('png', 300, 9);
  const up = await call('POST', '/api/admin/images', image, { 'Content-Type': 'image/png' });
  const questions = await seedQuiz(server.base, cookie, [
    { answerIndex: 0, timeLimitSec: 5, bodyImageId: up.data.imageId },
    { answerIndex: 1, timeLimitSec: 20 },
    { answerIndex: 2, timeLimitSec: 5 },
  ], '재시작 퀴즈');
  const quizBefore = (await call('GET', '/api/admin/quiz')).data;

  let { host, code } = await openGame(t, server);
  const a = await joinPlayer(t, server, code, '가');
  const b = await joinPlayer(t, server, code, '나');
  const c = await joinPlayer(t, server, code, '다');

  // ---- 1) 첫 문제 open 중에 죽인다 -> 대기실로 돌아간다.
  await host.emit('host:next', {});
  await a.waitState(phase('open', 0), 6000);
  assert.deepEqual(await a.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[0].id }), { ok: true });
  await sleep(200);
  assert.deepEqual(await server.stop('SIGKILL'), { code: null, signal: 'SIGKILL' });

  server = await startProcess(t, { dataDir });
  assert.match(server.logs(), /저장된 게임을 복구했습니다 \(단계: lobby, 참가자 3명\)/);
  // 같은 SESSION_SECRET이면 재시작 전 쿠키가 그대로 통한다.
  assert.deepEqual((await adminApi(server.base, cookie)('GET', '/api/admin/quiz')).data, quizBefore, '문제 세트가 그대로');
  const img = await fetch(server.base + up.data.url);
  assert.equal(img.status, 200);
  assert.ok(Buffer.from(await img.arrayBuffer()).equals(image));

  host = client(t, server, { role: 'host', cookie });
  await host.connected();
  let s = await host.waitState(phase('lobby'));
  assert.deepEqual([s.code, s.questionIndex, s.playerCount, s.questionCount, s.title], [code, -1, 3, 3, '재시작 퀴즈']);
  await sleep(50);
  assert.deepEqual(host.log.find((e) => e.event === 'players').payload.players.map((p) => [p.nickname, p.connected]), [['가', false], ['나', false], ['다', false]]);
  let back = await Promise.all([a, b, c].map((p) => rejoin(t, server, code, p)));
  for (const [i, r] of back.entries()) {
    assert.deepEqual(r.ack, { ok: true, playerId: [a, b, c][i].playerId, playerToken: [a, b, c][i].token, nickname: ['가', '나', '다'][i] });
    assert.equal((await r.c.waitState(phase('lobby'))).me.score, 0);
  }
  let [a2, b2, c2] = back.map((r) => r.c);

  // 같은 문제를 다시 낸다. 죽기 전에 낸 답은 버려졌으므로 다시 답할 수 있다.
  await host.emit('host:next', {});
  await a2.waitState(phase('open', 0), 6000);
  assert.equal(a2.last().me.answeredChoiceId, null);
  assert.deepEqual(await a2.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[0].id }), { ok: true });
  assert.deepEqual(await b2.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[0].id }), { ok: true });
  assert.deepEqual(await c2.emit('player:answer', { questionIndex: 0, choiceId: questions[0].choices[1].id }), { ok: true });
  const reveal0 = await host.waitState(phase('reveal', 0));
  assert.equal(reveal0.correctChoiceId, questions[0].answerChoiceId);
  await host.emit('host:next', {});
  const board0 = await host.waitState(phase('leaderboard', 0));
  assert.deepEqual(board0.ranking.map((r) => r.nickname), ['가', '나', '다']);
  // 가·나가 같은 ms에 답해 동점이어도 입장 순으로 갈린다.
  assert.ok(board0.ranking[0].score >= board0.ranking[1].score && board0.ranking[1].score > 900 && board0.ranking[2].score === 0);

  // ---- 2) 둘째 문제 open 중(일부만 답함)에 죽인다 -> 문제 0의 순위표로 돌아가고 그 답은 버려진다.
  await host.emit('host:next', {});
  await a2.waitState(phase('open', 1), 6000);
  assert.deepEqual(await a2.emit('player:answer', { questionIndex: 1, choiceId: questions[1].choices[1].id }), { ok: true });
  assert.deepEqual(await c2.emit('player:answer', { questionIndex: 1, choiceId: questions[1].choices[1].id }), { ok: true });
  // 문제 중 늦은 입장자도 스냅샷에 남는다.
  const late = await joinPlayer(t, server, code, '늦은이');
  await sleep(200);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'snapshot.json'), 'utf8'));
  assert.deepEqual([onDisk.phase, onDisk.questionIndex, onDisk.players.length], ['leaderboard', 0, 4], 'open 중에는 직전 안정 단계로 저장된다');
  await server.stop('SIGKILL');

  server = await startProcess(t, { dataDir });
  assert.match(server.logs(), /저장된 게임을 복구했습니다 \(단계: leaderboard, 참가자 4명\)/);
  host = client(t, server, { role: 'host', cookie });
  await host.connected();
  s = await host.waitState(phase('leaderboard', 0));
  assert.deepEqual(s.ranking, board0.ranking.concat([{ rank: 4, playerId: late.playerId, nickname: '늦은이', score: 0, gained: 0, rankDelta: 0 }]), '점수·순위가 문제 0 결과 그대로');
  back = await Promise.all([a, b, c, late].map((p) => rejoin(t, server, code, p)));
  assert.ok(back.every((r) => r.ack.ok));
  [a2, b2, c2] = back.map((r) => r.c);
  const late2 = back[3].c;
  assert.equal((await a2.waitState(phase('leaderboard', 0))).me.score, board0.ranking[0].score);
  assert.equal(a2.last().me.rank, 1);

  // "다음"을 누르면 같은 문제(1)를 다시 낸다. 버려진 답 때문에 막히지 않고, 재시작 전 늦은 입장자도 이제 답할 수 있다.
  await host.emit('host:next', {});
  const open1 = await a2.waitState(phase('open', 1), 6000);
  assert.deepEqual([open1.me.answeredChoiceId, open1.me.canAnswer, open1.me.score], [null, true, board0.ranking[0].score]);
  assert.equal((await late2.waitState(phase('open', 1))).me.canAnswer, true);
  for (const p of [a2, b2, c2, late2]) {
    assert.deepEqual(await p.emit('player:answer', { questionIndex: 1, choiceId: questions[1].choices[0].id }), { ok: true });
  }
  const reveal1 = await a2.waitState(phase('reveal', 1));
  assert.deepEqual([reveal1.me.correct, reveal1.me.gained, reveal1.me.score], [false, 0, board0.ranking[0].score], '죽기 전의 정답 기록은 점수에 남지 않았다');

  // ---- 3) reveal(안정 단계)에서 정상 종료(SIGTERM) -> reveal 그대로 복구, 정답·응답 수 유지
  await sleep(200);
  assert.deepEqual(await server.stop('SIGTERM'), { code: 0, signal: null });
  assert.match(server.logs(), /SIGTERM 수신, 종료합니다/);
  server = await startProcess(t, { dataDir });
  assert.match(server.logs(), /단계: reveal, 참가자 4명/);
  host = client(t, server, { role: 'host', cookie });
  await host.connected();
  s = await host.waitState(phase('reveal', 1));
  assert.equal(s.correctChoiceId, questions[1].answerChoiceId);
  assert.equal(s.counts[questions[1].choices[0].id], 4);
  const { c: a3, ack } = await rejoin(t, server, code, a);
  assert.equal(ack.ok, true);
  const ra = await a3.waitState(phase('reveal', 1));
  assert.deepEqual([ra.me.choiceId, ra.me.correct, ra.me.gained, ra.me.rank], [questions[1].choices[0].id, false, 0, 1]);

  // 남은 문제를 끝까지 진행할 수 있다.
  await host.emit('host:next', {});
  await host.emit('host:next', {});
  await a3.waitState(phase('open', 2), 6000);
  await a3.emit('player:answer', { questionIndex: 2, choiceId: questions[2].choices[2].id });
  await host.waitState(phase('reveal', 2), 3000); // 접속 중인 사람은 a뿐이라 바로 공개
  for (let i = 0; i < 6; i++) await host.emit('host:next', {});
  const final = await host.waitState(phase('final'));
  assert.deepEqual(final.ranking.map((r) => [r.rank, r.nickname]), [[1, '가'], [2, '나'], [3, '다'], [4, '늦은이']]);

  // ---- 4) 게임을 끝내면 스냅샷이 지워지고 재시작해도 게임이 없다. 문제는 남는다.
  await host.emit('host:end', {});
  await sleep(200);
  assert.equal(fs.existsSync(path.join(dataDir, 'snapshot.json')), false);
  await server.stop('SIGTERM');
  server = await startProcess(t, { dataDir });
  assert.doesNotMatch(server.logs(), /저장된 게임을 복구/);
  ({ cookie } = await server.login());
  assert.deepEqual((await adminApi(server.base, cookie)('GET', '/api/admin/quiz')).data, quizBefore);
  const idle = client(t, server);
  await idle.connected();
  assert.equal((await idle.waitState(phase('idle'))).questionCount, 0);
  assert.doesNotMatch(server.logs(), /전환 실패|감시 타이머|스냅샷 복구 실패/);
  await server.stop('SIGTERM');
});

test('재시작 복구: SESSION_SECRET이 바뀌면 이전 쿠키는 거부된다', { timeout: 60000 }, async (t) => {
  const dataDir = tmpDir(t);
  let server = await startProcess(t, { dataDir });
  const { cookie } = await server.login();
  await seedQuiz(server.base, cookie, [{ answerIndex: 0 }]);
  await openGame(t, server);
  await sleep(200);
  await server.stop('SIGKILL');

  server = await startProcess(t, { dataDir, env: { SESSION_SECRET: 'another-secret-for-e2e-only' } });
  assert.equal((await adminApi(server.base, cookie)('GET', '/api/admin/session')).status, 401);
  const stale = client(t, server, { role: 'host', cookie });
  await assert.rejects(stale.connected(), /UNAUTHORIZED/);
  // 게임 자체는 복구되어 있고 새로 로그인하면 이어서 진행할 수 있다.
  const fresh = (await server.login()).cookie;
  const host = client(t, server, { role: 'host', cookie: fresh });
  await host.connected();
  assert.equal((await host.waitState(phase('lobby'))).questionCount, 1);
});

// QA 보고 D-1: 파일 Store의 snapshot.json이 깨져 있으면 서버가 "[boot] 기동 실패"로 뜨지 않던 결함.
// 깨진 스냅샷은 경고 후 버리고 게임 없이 뜬다.
test('깨진 snapshot.json이 있어도 서버는 뜬다(문제는 그대로, 게임만 버림)', { timeout: 60000 }, async (t) => {
  const dataDir = tmpDir(t);
  let server = await startProcess(t, { dataDir });
  const { cookie } = await server.login();
  await seedQuiz(server.base, cookie, [{ answerIndex: 0 }]);
  await server.stop('SIGKILL');

  fs.writeFileSync(path.join(dataDir, 'snapshot.json'), '{"version":1,"phase":"open","code":"12');
  let failed = null;
  try {
    server = await startProcess(t, { dataDir });
  } catch (err) {
    failed = err;
  }
  assert.equal(failed, null, `깨진 snapshot.json 때문에 서버가 뜨지 않음: ${failed && failed.message.split('\n').slice(0, 4).join(' | ')}`);
  assert.match(server.logs(), /\[store\] 경고: snapshot\.json이 깨져 있어 버립니다/);
  assert.doesNotMatch(server.logs(), /기동 실패|저장된 게임을 복구|문제 데이터 손상/);
  assert.equal(fs.existsSync(path.join(dataDir, 'snapshot.json')), false, '깨진 스냅샷은 지워진다');
  const fresh = (await server.login()).cookie;
  assert.equal((await adminApi(server.base, fresh)('GET', '/api/admin/quiz')).data.questions.length, 1);
  // 게임은 없고, 새 게임을 만들어 진행할 수 있다.
  const idle = client(t, server);
  await idle.connected();
  assert.equal((await idle.waitState(phase('idle'))).questionCount, 0);
  const { host, code } = await openGame(t, server);
  assert.match(code, /^\d{4}$/);
  assert.equal((await host.waitState(phase('lobby'))).questionCount, 1);
  await sleep(200);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'snapshot.json'), 'utf8')).phase, 'lobby', '새 스냅샷이 정상 저장된다');

  // 다시 띄우면 경고 없이 그 게임이 복구된다.
  await server.stop('SIGTERM');
  server = await startProcess(t, { dataDir });
  assert.match(server.logs(), /저장된 게임을 복구했습니다 \(단계: lobby, 참가자 0명\)/);
  assert.doesNotMatch(server.logs(), /깨져 있어/);
});

test('깨진 quiz.json이 있으면 quiz.json.broken-<시각>으로 보존하고 빈 퀴즈로 뜬다(가져오기로 복구)', { timeout: 60000 }, async (t) => {
  const dataDir = tmpDir(t);
  let server = await startProcess(t, { dataDir });
  let { cookie } = await server.login();
  await seedQuiz(server.base, cookie, [{ answerIndex: 0 }, { answerIndex: 1 }], '보존 퀴즈');
  const backup = (await adminApi(server.base, cookie)('GET', '/api/admin/export')).data;
  // 진행 중인 게임(문제 사본을 가진 스냅샷)도 하나 만들어 둔다.
  const { code } = await openGame(t, server);
  const p = await joinPlayer(t, server, code, '가');
  await sleep(200);
  await server.stop('SIGKILL');

  const original = fs.readFileSync(path.join(dataDir, 'quiz.json'), 'utf8');
  const truncated = original.slice(0, Math.floor(original.length / 2));
  fs.writeFileSync(path.join(dataDir, 'quiz.json'), truncated);

  server = await startProcess(t, { dataDir });
  const kept = fs.readdirSync(dataDir).filter((n) => n.startsWith('quiz.json.broken-'));
  assert.equal(kept.length, 1, fs.readdirSync(dataDir).join(','));
  assert.equal(fs.readFileSync(path.join(dataDir, kept[0]), 'utf8'), truncated, '깨진 파일이 그대로 보존된다');
  assert.equal(fs.existsSync(path.join(dataDir, 'quiz.json')), false);
  assert.match(server.logs(), /경고: 문제 데이터 손상/);
  assert.ok(server.logs().includes(path.join(dataDir, kept[0])), '보존 경로가 로그에 있다');
  assert.ok(server.logs().indexOf('문제 데이터 손상') < server.logs().indexOf('에서 실행 중'), '기동할 때 바로 알린다');
  assert.doesNotMatch(server.logs(), /기동 실패/);

  // 어드민은 500이 아니라 빈 퀴즈를 본다.
  ({ cookie } = await server.login());
  const call = adminApi(server.base, cookie);
  const empty = await call('GET', '/api/admin/quiz');
  assert.deepEqual([empty.status, empty.data], [200, { title: '', questions: [] }]);
  // 진행 중이던 게임은 스냅샷의 문제 사본으로 그대로 복구된다.
  assert.match(server.logs(), /저장된 게임을 복구했습니다 \(단계: lobby, 참가자 1명\)/);
  const back = await rejoin(t, server, code, p);
  assert.equal(back.ack.ok, true);
  assert.equal((await back.c.waitState(phase('lobby'))).questionCount, 2);

  // 가져오기로 복구한다. 보존 파일은 그대로 남는다.
  assert.equal((await call('POST', '/api/admin/import', backup)).status, 200);
  assert.deepEqual((await call('GET', '/api/admin/export')).data, backup);
  assert.equal(fs.readFileSync(path.join(dataDir, 'quiz.json'), 'utf8'), original);
  await server.stop('SIGTERM');
  server = await startProcess(t, { dataDir });
  assert.doesNotMatch(server.logs(), /문제 데이터 손상/);
  assert.deepEqual(fs.readdirSync(dataDir).filter((n) => n.startsWith('quiz.json.broken-')), kept);
});
