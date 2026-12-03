'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createStore, createMemoryStore, isValidImageId } = require('../../server/store');
const { createFileStore } = require('../../server/store/file');
const { resolveSsl } = require('../../server/store/pg');
const { sampleQuiz, fakeImage } = require('./helpers');

const newImageId = () => crypto.randomBytes(16).toString('base64url');

async function tmpDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quiz-store-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function contract(t, makeStore) {
  const store = await makeStore();
  await store.init();
  assert.equal(await store.loadQuiz(), null);
  assert.equal(await store.loadSnapshot(), null);
  assert.deepEqual(await store.listImageIds(), []);

  const quiz = sampleQuiz(3);
  await store.saveQuiz(quiz);
  assert.deepEqual(await store.loadQuiz(), quiz);

  const a = newImageId();
  const b = newImageId();
  await store.putImage(a, 'image/png', fakeImage('png'));
  await store.putImage(b, 'image/jpeg', fakeImage('jpeg', 2000));
  assert.deepEqual((await store.listImageIds()).sort(), [a, b].sort());
  const got = await store.getImage(b);
  assert.equal(got.mime, 'image/jpeg');
  assert.ok(got.data.equals(fakeImage('jpeg', 2000)));
  assert.equal(await store.getImage(newImageId()), null);
  const listed = await store.listImages();
  assert.ok(listed.every((i) => Math.abs(i.createdAt - Date.now()) < 60_000));

  await store.deleteImages([a, newImageId()]);
  assert.deepEqual(await store.listImageIds(), [b]);

  await store.saveSnapshot({ version: 1, phase: 'lobby' });
  assert.deepEqual(await store.loadSnapshot(), { version: 1, phase: 'lobby' });
  await store.saveSnapshot(null);
  assert.equal(await store.loadSnapshot(), null);

  await store.saveSnapshot({ version: 1 });
  await store.clearAll();
  assert.equal(await store.loadQuiz(), null);
  assert.equal(await store.loadSnapshot(), null);
  assert.deepEqual(await store.listImageIds(), []);
  await store.close();
  return store;
}

test('메모리 Store: 인터페이스 계약', (t) => contract(t, async () => createMemoryStore()));

test('파일 Store: 인터페이스 계약', async (t) => {
  const dir = await tmpDir(t);
  await contract(t, async () => createFileStore(dir));
});

test('파일 Store: 프로세스를 새로 띄워도(새 인스턴스) 데이터가 남는다', async (t) => {
  const dir = await tmpDir(t);
  const first = createFileStore(dir);
  await first.init();
  const id = newImageId();
  await first.saveQuiz(sampleQuiz(1));
  await first.putImage(id, 'image/gif', fakeImage('gif'));
  await first.saveSnapshot({ version: 1, code: '1234' });

  const second = createFileStore(dir);
  await second.init();
  assert.deepEqual(await second.loadQuiz(), sampleQuiz(1));
  assert.equal((await second.getImage(id)).mime, 'image/gif');
  assert.deepEqual(await second.loadSnapshot(), { version: 1, code: '1234' });
});

test('파일 Store: 형식에 맞지 않는 이미지 id는 경로로 쓰지 않는다', async (t) => {
  const dir = await tmpDir(t);
  const store = createFileStore(dir);
  await store.init();
  await fs.writeFile(path.join(dir, 'quiz.json'), '{"title":"t","questions":[]}');
  for (const id of ['../quiz', '..%2Fquiz', 'a/b', '', 'short', `${'a'.repeat(21)}/`, `${'a'.repeat(23)}`]) {
    assert.equal(isValidImageId(id), false);
    assert.equal(await store.getImage(id), null);
    await assert.rejects(() => store.putImage(id, 'image/png', fakeImage()));
  }
  await store.deleteImages(['../quiz']);
  assert.deepEqual(await store.loadQuiz(), { title: 't', questions: [] });
  assert.equal(isValidImageId(newImageId()), true);
});

function captureLog() {
  const lines = [];
  const push = (level) => (...args) => lines.push(`[${level}] ${args.join(' ')}`);
  return { log: push('log'), warn: push('warn'), error: push('error'), lines, text: () => lines.join('\n') };
}

test('파일 Store: 깨진 snapshot.json은 경고 후 지우고 null, 문제·이미지는 그대로', async (t) => {
  const dir = await tmpDir(t);
  const first = createFileStore(dir);
  await first.init();
  const id = newImageId();
  await first.saveQuiz(sampleQuiz(2));
  await first.putImage(id, 'image/png', fakeImage('png'));

  for (const broken of ['{"version":1,"phase":"open","code":"12', '', 'not json']) {
    await fs.writeFile(path.join(dir, 'snapshot.json'), broken);
    const log = captureLog();
    const store = createFileStore(dir, { log });
    await store.init();
    assert.equal(await store.loadSnapshot(), null, JSON.stringify(broken));
    assert.equal(log.lines.length, 1);
    assert.match(log.lines[0], /^\[warn\] \[store\] 경고: snapshot\.json이 깨져 있어 버립니다/);
    await assert.rejects(fs.access(path.join(dir, 'snapshot.json')), { code: 'ENOENT' });
    // 두 번째부터는 조용하다.
    assert.equal(await store.loadSnapshot(), null);
    assert.equal(log.lines.length, 1);
    assert.deepEqual(await store.loadQuiz(), sampleQuiz(2));
    assert.equal((await store.getImage(id)).mime, 'image/png');
    // 새 스냅샷은 다시 저장된다.
    await store.saveSnapshot({ version: 1, code: '0000' });
    assert.deepEqual(await store.loadSnapshot(), { version: 1, code: '0000' });
  }
});

test('파일 Store: 깨진 quiz.json은 지우지 않고 quiz.json.broken-<시각>으로 옮긴 뒤 빈 퀴즈로 뜬다', async (t) => {
  const cases = [
    ['잘린 JSON', JSON.stringify(sampleQuiz(3)).slice(0, 120), /JSON 해석 실패/],
    ['빈 파일', '', /JSON 해석 실패/],
    ['JSON이지만 퀴즈가 아님(배열)', '[1,2,3]', /퀴즈 형식이 아님/],
    ['questions가 배열이 아님', '{"title":"t","questions":"x"}', /퀴즈 형식이 아님/],
  ];
  for (const [label, content, reason] of cases) {
    const dir = await tmpDir(t);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'quiz.json'), content);
    await fs.writeFile(path.join(dir, 'snapshot.json'), JSON.stringify({ version: 1, code: '1234' }));
    const log = captureLog();
    const store = createFileStore(dir, { log });
    // 기동(init) 때 바로 드러난다.
    await store.init();
    const names = await fs.readdir(dir);
    const kept = names.filter((n) => n.startsWith('quiz.json.broken-'));
    assert.equal(kept.length, 1, `${label}: ${names}`);
    assert.match(kept[0], /^quiz\.json\.broken-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
    assert.equal(await fs.readFile(path.join(dir, kept[0]), 'utf8'), content, `${label}: 내용이 바이트 그대로 보존된다`);
    assert.equal(names.includes('quiz.json'), false);
    assert.equal(log.lines.length, 1, label);
    assert.match(log.lines[0], /^\[error\] .*경고: 문제 데이터 손상/);
    assert.match(log.lines[0], reason);
    assert.ok(log.lines[0].includes(path.join(dir, kept[0])), '보존한 경로를 로그에 적는다');
    assert.ok(!log.lines[0].includes('문제 0'), '문제 내용은 로그에 적지 않는다');

    assert.equal(await store.loadQuiz(), null);
    assert.equal(log.lines.length, 1, '한 번만 알린다');
    // 스냅샷은 건드리지 않는다.
    assert.deepEqual(await store.loadSnapshot(), { version: 1, code: '1234' });
    // 새로 저장하면 정상 동작하고 보존한 파일은 남는다. 전체 삭제도 보존 파일은 지우지 않는다.
    await store.saveQuiz(sampleQuiz(1));
    assert.deepEqual(await store.loadQuiz(), sampleQuiz(1));
    await store.clearAll();
    assert.equal(await fs.readFile(path.join(dir, kept[0]), 'utf8'), content);
  }
});

test('파일 Store: 실행 중에 quiz.json이 깨져도 loadQuiz가 보존 후 null을 돌려준다(동시 호출 포함)', async (t) => {
  const dir = await tmpDir(t);
  const log = captureLog();
  const store = createFileStore(dir, { log });
  await store.init();
  await store.saveQuiz(sampleQuiz(2));
  assert.equal(log.lines.length, 0);
  await fs.writeFile(path.join(dir, 'quiz.json'), '{"title":"t","questions":[{"id":');
  assert.deepEqual(await Promise.all([store.loadQuiz(), store.loadQuiz(), store.loadQuiz()]), [null, null, null]);
  const kept = (await fs.readdir(dir)).filter((n) => n.startsWith('quiz.json.broken-'));
  assert.equal(kept.length, 1);
  assert.equal(log.lines.length, 1);
});

test('파일 Store: 깨진 quiz.json을 옮길 수 없으면 빈 퀴즈로 넘어가지 않고 실패한다(덮어쓰기 방지)', async (t) => {
  if (process.platform === 'win32' || (process.getuid && process.getuid() === 0)) return t.skip('권한으로 rename을 막을 수 없는 환경');
  const dir = await tmpDir(t);
  await fs.mkdir(path.join(dir, 'images'));
  const content = '{"title":"t","questions":[';
  await fs.writeFile(path.join(dir, 'quiz.json'), content);
  await fs.chmod(dir, 0o500); // 디렉터리에 쓸 수 없으면 rename이 실패한다
  try {
    const store = createFileStore(dir, { log: captureLog() });
    await assert.rejects(store.init(), /깨진 quiz\.json을 .*옮기지 못했습니다/);
    await assert.rejects(store.loadQuiz(), /옮기지 못했습니다/);
    assert.equal(await fs.readFile(path.join(dir, 'quiz.json'), 'utf8'), content);
  } finally {
    await fs.chmod(dir, 0o700);
  }
});

test('createStore: DATABASE_URL이 없으면 파일 Store', async (t) => {
  const dir = await tmpDir(t);
  const store = createStore({ DATA_DIR: dir });
  assert.equal(store.kind, 'file');
  assert.equal(store.dir, dir);
});

test('createStore: 운영에서 DATABASE_URL이 없으면 거부하고 ALLOW_FILE_STORE=1일 때만 파일 Store', async (t) => {
  const dir = await tmpDir(t);
  for (const env of [
    { NODE_ENV: 'production', DATA_DIR: dir },
    { NODE_ENV: 'production', DATA_DIR: dir, DATABASE_URL: '' },
    { NODE_ENV: 'production', DATA_DIR: dir, ALLOW_FILE_STORE: '' },
    { NODE_ENV: 'production', DATA_DIR: dir, ALLOW_FILE_STORE: 'true' },
  ]) {
    assert.throws(() => createStore(env), /DATABASE_URL.*ALLOW_FILE_STORE=1/s, JSON.stringify(env));
  }
  const allowed = createStore({ NODE_ENV: 'production', DATA_DIR: dir, ALLOW_FILE_STORE: '1' });
  assert.equal(allowed.kind, 'file');
  // 운영이 아니면 지금처럼 파일 Store, DATABASE_URL이 있으면 운영에서도 Postgres
  assert.equal(createStore({ NODE_ENV: 'development', DATA_DIR: dir }).kind, 'file');
  const pg = createStore({ NODE_ENV: 'production', DATABASE_URL: 'postgres://u:p@localhost:5432/db' });
  assert.equal(pg.kind, 'pg');
  await pg.close();
});

test('Postgres TLS 설정: 자동 판단', () => {
  // 로컬·사설망 내부 호스트명은 TLS 없이
  assert.equal(resolveSsl('postgres://u:p@localhost:5432/db').ssl, false);
  assert.equal(resolveSsl('postgres://u:p@127.0.0.1/db').ssl, false);
  assert.equal(resolveSsl('postgres://u:p@internal-db-host/db').ssl, false);
  // 외부 호스트는 TLS(인증서 검증 없음)
  assert.deepEqual(resolveSsl('postgresql://u:p@db.example.com:5432/postgres').ssl, { rejectUnauthorized: false });
  assert.deepEqual(resolveSsl('postgresql://u.ref:p@pooler.example.com:6543/postgres').ssl, { rejectUnauthorized: false });
});

test('Postgres TLS 설정: URL의 sslmode, PGSSL 환경 변수가 우선', () => {
  const external = 'postgresql://u:p@db.example.com:5432/postgres';
  assert.equal(resolveSsl(`${external}?sslmode=disable`).ssl, false);
  assert.deepEqual(resolveSsl('postgres://u:p@localhost/db?sslmode=require').ssl, { rejectUnauthorized: false });
  assert.deepEqual(resolveSsl(`${external}?sslmode=verify-full`).ssl, { rejectUnauthorized: true });
  // PGSSL이 URL보다 우선
  assert.equal(resolveSsl(`${external}?sslmode=require`, { PGSSL: 'disable' }).ssl, false);
  assert.deepEqual(resolveSsl('postgres://u:p@localhost/db', { PGSSL: 'require' }).ssl, { rejectUnauthorized: false });
  assert.deepEqual(resolveSsl('postgres://u:p@localhost/db', { PGSSL: 'verify' }).ssl, { rejectUnauthorized: true });
  assert.throws(() => resolveSsl(external, { PGSSL: 'maybe' }), /PGSSL/);
});

test('Postgres TLS 설정: pg가 다시 해석하지 않도록 URL에서 ssl 파라미터를 떼어 낸다', () => {
  const r = resolveSsl('postgresql://u:p%40ss@db.example.com:5432/postgres?sslmode=require&application_name=quiz');
  assert.equal(r.connectionString, 'postgresql://u:p%40ss@db.example.com:5432/postgres?application_name=quiz');
  assert.equal(r.mode, 'require');
});

test('Postgres Store: 연결 없이 만들 수 있고 풀은 작게(기본 5) 잡는다', async () => {
  const { createPgStore } = require('../../server/store/pg');
  const store = createPgStore('postgres://u:p@localhost:1/db', {});
  assert.equal(store.kind, 'pg');
  assert.equal(store.sslMode, 'disable');
  assert.equal(store.poolMax, 5);
  await store.close();
  const tuned = createPgStore('postgres://u:p@localhost:1/db', { PG_POOL_MAX: '2' });
  assert.equal(tuned.poolMax, 2);
  await tuned.close();
});
