'use strict';

// 항목 11: Postgres Store를 실제 DB에 붙여 확인한다.
// E2E_DATABASE_URL이 있을 때만 돈다(없으면 skip). 반드시 버려도 되는 빈 DB를 지정할 것: 테스트가 kv·images 테이블을 비운다.
//   E2E_DATABASE_URL=postgres://postgres:pw@localhost:5432/quiz_e2e npm run test:e2e

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  startProcess, client, phase, adminApi, fakeImage, seedQuiz, openGame, joinPlayer, sleep,
} = require('./helpers');

const DATABASE_URL = process.env.E2E_DATABASE_URL;
const skip = DATABASE_URL ? false : 'E2E_DATABASE_URL이 없어 건너뜀(실제 Postgres 필요)';

test('Postgres Store: 테이블 생성, bytea 이미지 저장·조회, 재시작 뒤 문제·이미지·게임 스냅샷 유지', { skip, timeout: 120000 }, async (t) => {
  const { Client } = require('pg');
  const db = new Client({ connectionString: DATABASE_URL });
  await db.connect();
  t.after(() => db.end());
  await db.query('DROP TABLE IF EXISTS kv');
  await db.query('DROP TABLE IF EXISTS images');

  let server = await startProcess(t, { env: { DATABASE_URL } });
  assert.match(server.logs(), /\[store\] Postgres \(TLS: /);
  const tables = await db.query("SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_name IN ('kv','images') ORDER BY table_name, ordinal_position");
  assert.deepEqual(tables.rows.map((r) => `${r.table_name}.${r.column_name}:${r.data_type}`), [
    'images.id:text', 'images.mime:text', 'images.data:bytea', 'images.created_at:timestamp with time zone',
    'kv.key:text', 'kv.value:jsonb',
  ]);

  const { cookie } = await server.login();
  const call = adminApi(server.base, cookie);
  // 모든 바이트 값(0x00 포함)이 든 이미지와 3MB 이미지
  const bytes = fakeImage('png', 4096);
  for (let i = 16; i < bytes.length; i++) bytes[i] = i & 0xff;
  const big = fakeImage('jpeg', 3 * 1024 * 1024, 0);
  const up = await call('POST', '/api/admin/images', bytes, { 'Content-Type': 'image/png' });
  const upBig = await call('POST', '/api/admin/images', big, { 'Content-Type': 'image/jpeg' });
  assert.deepEqual([up.status, upBig.status], [201, 201]);
  const row = await db.query('SELECT mime, data, octet_length(data) AS n FROM images WHERE id = $1', [up.data.imageId]);
  assert.deepEqual([row.rows[0].mime, row.rows[0].n], ['image/png', 4096]);
  assert.ok(row.rows[0].data.equals(bytes));

  const questions = await seedQuiz(server.base, cookie, [
    { text: "작은따옴표 ' 큰따옴표 \" 역슬래시 \\ 😀 <b>", bodyImageId: up.data.imageId, choiceImageIds: [upBig.data.imageId], answerIndex: 1, timeLimitSec: 5 },
    { answerIndex: 0, timeLimitSec: 5 },
  ], 'PG 왕복');
  const quizBefore = (await call('GET', '/api/admin/quiz')).data;
  const exportBefore = (await call('GET', '/api/admin/export')).data;

  const { host, code } = await openGame(t, server);
  const p = await joinPlayer(t, server, code, 'pg참가자');
  await host.emit('host:next', {});
  await p.waitState(phase('open', 0), 6000);
  await p.emit('player:answer', { questionIndex: 0, choiceId: questions[0].answerChoiceId });
  const reveal = await p.waitState(phase('reveal', 0));
  await host.emit('host:next', {});
  await host.waitState(phase('leaderboard', 0));
  await host.emit('host:next', {});
  await p.waitState(phase('open', 1), 6000); // open 중에 죽인다
  await sleep(300);
  await server.stop('SIGKILL');

  server = await startProcess(t, { env: { DATABASE_URL } });
  assert.match(server.logs(), /저장된 게임을 복구했습니다 \(단계: leaderboard, 참가자 1명\)/);
  const call2 = adminApi(server.base, cookie);
  assert.deepEqual((await call2('GET', '/api/admin/quiz')).data, quizBefore);
  const sortImages = (d) => ({ ...d, images: [...d.images].sort((a, b) => a.id.localeCompare(b.id)) });
  assert.deepEqual(sortImages((await call2('GET', '/api/admin/export')).data), sortImages(exportBefore));
  for (const [u, want, mime] of [[up, bytes, 'image/png'], [upBig, big, 'image/jpeg']]) {
    const res = await fetch(server.base + u.data.url);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), mime);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(want));
  }
  const p2 = client(t, server);
  await p2.connected();
  assert.equal((await p2.emit('player:join', { code, playerToken: p.token })).ok, true);
  const s = await p2.waitState(phase('leaderboard', 0));
  assert.deepEqual([s.me.score, s.me.rank], [reveal.me.score, 1]);

  // 전체 삭제 -> 두 테이블이 비고 이미지는 404, 가져오기로 복구
  assert.equal((await call2('DELETE', '/api/admin/data')).status, 204);
  assert.deepEqual((await db.query('SELECT (SELECT count(*) FROM kv)::int AS kv, (SELECT count(*) FROM images)::int AS images')).rows[0], { kv: 0, images: 0 });
  assert.equal((await fetch(server.base + up.data.url)).status, 404);
  assert.equal((await call2('POST', '/api/admin/import', exportBefore)).status, 200);
  assert.deepEqual(sortImages((await call2('GET', '/api/admin/export')).data), sortImages(exportBefore));
  assert.doesNotMatch(server.logs(), /스냅샷 저장 실패|유휴 연결 오류|처리 중 오류/);

  await call2('DELETE', '/api/admin/data');
  await server.stop('SIGTERM');
});
