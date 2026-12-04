'use strict';

// DEV-010 화면 버전: GET /version. 열려 있는 화면이 배포로 화면 코드가 바뀌었는지 확인하는 데 쓴다.
//  - 응답 형식·헤더, 인증 없이 열림, 게임 정보가 섞이지 않음
//  - public/ 내용이 같으면 재시작해도 같은 값, 내용이 다르면 다른 값

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ROOT, PASSWORD, SECRET, startInProcess, startProcess, tmpDir, seedQuiz, openGame, joinPlayer, phase,
} = require('./helpers');
const { CONTENT_SECURITY_POLICY } = require('../../server/app');

const HEX12 = /^[0-9a-f]{12}$/;

async function getVersion(base, init) {
  const res = await fetch(`${base}/version`, init);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* JSON이 아님 */ }
  return { res, text, data };
}

/** publicDir을 지정해 같은 프로세스에 앱을 띄운다(startInProcess는 publicDir을 받지 않는다). */
async function startWithPublic(t, publicDir) {
  const { createApp } = require('../../server/app');
  const { createFileStore } = require('../../server/store/file');
  const store = createFileStore(tmpDir(t));
  await store.init();
  const quiet = { log() {}, warn() {}, error() {} };
  const server = createApp({ store, publicDir, log: quiet, env: { ADMIN_PASSWORD: PASSWORD, SESSION_SECRET: SECRET } });
  const port = await server.start(0, '127.0.0.1');
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${port}` };
}

function publicCopy(t, files) {
  const dir = tmpDir(t, 'ypg-public-');
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

test('/version: 인증 없이 200 { version: 12자리 hex }, no-store, 공통 보안 헤더, 게임 중에도 값이 그대로', { timeout: 30000 }, async (t) => {
  const server = await startInProcess(t);
  const first = await getVersion(server.base);
  assert.equal(first.res.status, 200);
  assert.match(first.res.headers.get('content-type'), /^application\/json/);
  assert.equal(first.res.headers.get('cache-control'), 'no-store');
  assert.equal(first.res.headers.get('content-security-policy'), CONTENT_SECURITY_POLICY);
  assert.equal(first.res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(first.res.headers.get('x-frame-options'), 'DENY');
  assert.equal(first.res.headers.get('set-cookie'), null);
  assert.deepEqual(Object.keys(first.data), ['version']);
  assert.match(first.data.version, HEX12);

  // 쿼리(캐시 회피용)·쿠키가 있어도 같고, 다른 메서드는 받지 않는다.
  assert.deepEqual((await getVersion(`${server.base}`, { headers: { Cookie: 'admin_session=1.2.3' } })).data, first.data);
  const busted = await fetch(`${server.base}/version?t=${Date.now()}`);
  assert.deepEqual(await busted.json(), first.data);
  const post = await fetch(`${server.base}/version`, { method: 'POST' });
  assert.equal(post.status, 404);
  await post.arrayBuffer();
  // /api 아래에는 없다(어드민 라우터와 무관).
  const underApi = await fetch(`${server.base}/api/version`);
  assert.equal(underApi.status, 404);
  await underApi.arrayBuffer();

  // 게임을 만들고 문제를 열어도 값·형식이 그대로이고 게임 정보가 섞이지 않는다.
  const { cookie } = await server.login();
  await seedQuiz(server.base, cookie, [{ answerIndex: 0, timeLimitSec: 10 }]);
  const { host, code } = await openGame(t, server);
  const p = await joinPlayer(t, server, code, '버전확인');
  await host.emit('host:next', {});
  await p.waitState(phase('open', 0));
  const during = await getVersion(server.base);
  assert.deepEqual(during.data, first.data);
  assert.equal(during.text, JSON.stringify({ version: first.data.version }));
});

test('/version: publicDir 내용이 다르면 값이 다르고, 같으면 다른 폴더·다른 앱이어도 같다. 없는 폴더는 none', { timeout: 30000 }, async (t) => {
  const files = { 'index.html': '<p>a</p>', 'js/play.js': 'let a = 1;' };
  const a = await startWithPublic(t, publicCopy(t, files));
  const same = await startWithPublic(t, publicCopy(t, files));
  const changed = await startWithPublic(t, publicCopy(t, { ...files, 'js/play.js': 'let a = 2;' }));
  const missing = await startWithPublic(t, path.join(tmpDir(t), 'no-public'));

  const va = (await getVersion(a.base)).data.version;
  assert.match(va, HEX12);
  assert.equal((await getVersion(same.base)).data.version, va);
  const vc = (await getVersion(changed.base)).data.version;
  assert.match(vc, HEX12);
  assert.notEqual(vc, va);

  // public/이 없어도 서버는 뜨고 고정 값으로 응답한다.
  const none = await getVersion(missing.base);
  assert.equal(none.res.status, 200);
  assert.equal(none.res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(none.data, { version: 'none' });
});

test('/version: 실제 서버 프로세스를 다시 띄워도 public/ 내용이 같으면 같은 값', { timeout: 60000 }, async (t) => {
  // 다른 작업으로 public/이 테스트 도중 바뀌면 이 비교는 의미가 없으므로, 앞뒤로 직접 계산한 값이 같을 때만 비교한다.
  const { computeBuildVersion } = require('../../server/version');
  const publicDir = path.join(ROOT, 'public');
  const before = computeBuildVersion(publicDir);

  const first = await startProcess(t);
  const v1 = (await getVersion(first.base)).data.version;
  await first.stop('SIGKILL');
  const second = await startProcess(t, { dataDir: first.dataDir });
  const v2 = (await getVersion(second.base)).data.version;

  assert.match(v1, HEX12);
  assert.match(v2, HEX12);
  if (computeBuildVersion(publicDir) !== before) {
    t.diagnostic('테스트 도중 public/이 바뀌어 재시작 전후 비교를 건너뜀');
    return;
  }
  assert.equal(v1, before, '서버가 내려준 값은 public/ 내용 해시와 같다');
  assert.equal(v2, v1);
});
