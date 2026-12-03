'use strict';

// 항목 5(HTTP)·6·7(문제 문구)·8: 어드민 API 권한, 로그인 시도 제한, 업로드 검증, 이미지 id, 내보내기·가져오기 왕복.
// 파일 Store를 임시 폴더에 두고 실제 HTTP로 확인한다.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {
  startInProcess, adminApi, fakeImage, seedQuiz, openGame, joinPlayer, phase, PASSWORD,
} = require('./helpers');

const ADMIN_ROUTES = [
  ['GET', '/api/admin/session'],
  ['GET', '/api/admin/quiz'],
  ['PUT', '/api/admin/quiz/title', { title: '탈취' }],
  ['POST', '/api/admin/questions', { body: { text: 'x' }, choices: [{ text: 'a' }, { text: 'b' }], answerIndex: 0 }],
  ['PUT', '/api/admin/questions/order', { ids: [] }],
  ['PUT', '/api/admin/questions/QID', { body: { text: 'x' }, choices: [{ text: 'a' }, { text: 'b' }], answerIndex: 0 }],
  ['DELETE', '/api/admin/questions/QID'],
  ['POST', '/api/admin/images'],
  ['GET', '/api/admin/export'],
  ['POST', '/api/admin/import', { version: 1, quiz: { title: '', questions: [] }, images: [] }],
  ['DELETE', '/api/admin/data'],
  ['GET', '/api/host/qr.svg'],
  // 등록되지 않은 경로도 /api/admin, /api/host 아래면 인증부터 본다.
  ['GET', '/api/admin/unknown'],
  ['GET', '/api/admin/images'],
  ['GET', '/api/host/state'],
];

test('쿠키 없이·위조 쿠키로는 /api/admin/* 전부와 QR이 401이고 데이터가 바뀌지 않는다', async (t) => {
  const server = await startInProcess(t);
  const { cookie } = await server.login();
  const [question] = await seedQuiz(server.base, cookie, [{ text: '원본 문제' }], '원본 제목');
  const authed = adminApi(server.base, cookie);
  const up = await authed('POST', '/api/admin/images', fakeImage('png'), { 'Content-Type': 'image/png' });
  await openGame(t, server); // QR이 404(NO_GAME)가 아니라 401로 막히는지 보려고 게임을 만들어 둔다.
  const before = (await authed('GET', '/api/admin/export')).text;
  const snapshotBefore = fs.readFileSync(path.join(server.dataDir, 'snapshot.json'), 'utf8');

  const [exp, rnd, sig] = cookie.split('=')[1].split('.');
  const badCookies = {
    없음: null,
    '임의 값': 'admin_session=1.2.3',
    '서명 한 글자 변조': `admin_session=${exp}.${rnd}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`,
    '만료 시각 변조': `admin_session=${Number(exp) + 1}.${rnd}.${sig}`,
    '서명 없음': `admin_session=${exp}.${rnd}`,
    '다른 쿠키 이름': `session=${cookie.split('=')[1]}`,
    '200자 초과': `admin_session=${'a'.repeat(300)}`,
  };
  let count = 0;
  for (const [name, bad] of Object.entries(badCookies)) {
    const call = adminApi(server.base, bad);
    for (const [method, url, body] of ADMIN_ROUTES) {
      const target = url.replace('QID', question.id);
      const res = method === 'POST' && url === '/api/admin/images'
        ? await call(method, target, fakeImage('png'), { 'Content-Type': 'image/png' })
        : await call(method, target, body);
      assert.equal(res.status, 401, `${method} ${target} (쿠키 ${name})`);
      assert.equal(res.data.error, 'UNAUTHORIZED');
      assert.ok(!res.text.includes(question.answerChoiceId));
      count += 1;
    }
  }
  // Authorization 헤더나 쿼리로 비밀번호를 줘도 통하지 않는다.
  for (const [url, headers] of [
    [`/api/admin/quiz?password=${encodeURIComponent(PASSWORD)}`, {}],
    ['/api/admin/quiz', { Authorization: `Bearer ${PASSWORD}` }],
    ['/api/admin/quiz', { Authorization: `Basic ${Buffer.from(`admin:${PASSWORD}`).toString('base64')}` }],
    ['/api/admin/quiz', { 'X-Admin-Password': PASSWORD }],
  ]) {
    assert.equal((await adminApi(server.base, null)('GET', url, undefined, headers)).status, 401, url);
    count += 1;
  }
  t.diagnostic(`401 확인 ${count}건`);

  // 아무것도 바뀌지 않았다.
  assert.equal((await authed('GET', '/api/admin/export')).text, before);
  assert.equal(fs.readFileSync(path.join(server.dataDir, 'snapshot.json'), 'utf8'), snapshotBefore);
  assert.equal((await fetch(server.base + up.data.url)).status, 200);
  assert.equal(server.game.phase, 'lobby');

  // 로그아웃은 쿠키만 지운다. 서버는 세션을 따로 갖지 않으므로 이미 발급된 쿠키 값은 만료(12시간) 전까지 유효하다.
  const out = await authed('POST', '/api/admin/logout');
  assert.equal(out.status, 204);
  assert.match(out.headers.get('set-cookie'), /^admin_session=; .*Max-Age=0/);
  const reuse = await authed('GET', '/api/admin/session');
  t.diagnostic(`로그아웃 뒤 같은 쿠키 값으로 /api/admin/session -> ${reuse.status}`);
});

test('로그인 시도 제한: 1분에 10번 틀리면 올바른 비밀번호도 429', async (t) => {
  const server = await startInProcess(t);
  // 틀린 비밀번호 형태 여러 가지(문자열이 아닌 값 포함)
  const wrongs = ['', 'x', `${PASSWORD} `, PASSWORD.toUpperCase(), PASSWORD.slice(0, -1)];
  const statuses = [];
  for (let i = 0; i < 10; i++) statuses.push((await server.login(wrongs[i % wrongs.length])).status);
  assert.deepEqual(statuses, Array(10).fill(401));
  const blocked = await server.login(PASSWORD);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.cookie, null);
  assert.equal(blocked.res.headers.get('retry-after'), '60');
  assert.equal((await blocked.res.json()).error, 'RATE_LIMITED');
  assert.equal((await server.login('또 틀림')).status, 429);
  // 이미 로그인한 세션은 영향이 없는지 확인할 수 있도록 서버에서 직접 토큰을 발급해 본다.
  const cookie = `admin_session=${server.auth.issueToken()}`;
  assert.equal((await adminApi(server.base, cookie)('GET', '/api/admin/session')).status, 200);
});

test('로그인: 성공은 실패 횟수로 세지 않고, 본문 형식이 이상해도 500이 나지 않는다', async (t) => {
  const server = await startInProcess(t);
  for (let i = 0; i < 12; i++) assert.equal((await server.login()).status, 204, `성공 ${i + 1}번째`);
  const ok = await server.login();
  const attrs = ok.res.headers.get('set-cookie');
  assert.match(attrs, /HttpOnly/);
  assert.match(attrs, /SameSite=Strict/);
  assert.match(attrs, /Max-Age=43200/);
  const raw = (body, type = 'application/json') => fetch(`${server.base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': type }, body });
  for (const [body, type] of [
    ['{"password":', 'application/json'], ['null', 'application/json'], ['[]', 'application/json'], ['"str"', 'application/json'],
    [JSON.stringify({ password: { $ne: null } }), 'application/json'], [JSON.stringify({ password: [PASSWORD] }), 'application/json'],
    [`password=${PASSWORD}`, 'application/x-www-form-urlencoded'], [PASSWORD, 'text/plain'],
  ]) {
    const res = await raw(body, type);
    assert.ok(res.status === 400 || res.status === 401, `${type} ${body.slice(0, 20)} -> ${res.status}`);
    assert.equal(res.headers.get('set-cookie'), null);
  }
});

test('업로드 검증: SVG, 위장 확장자·Content-Type 불일치, 3MB 초과, 이미지 id, 삭제 후 404', async (t) => {
  const server = await startInProcess(t);
  const { cookie } = await server.login();
  const call = adminApi(server.base, cookie);
  const upload = (buf, type, extra = {}) => call('POST', '/api/admin/images', buf, { ...(type ? { 'Content-Type': type } : {}), ...extra });
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>');
  const html = Buffer.from('<!doctype html><html><script>alert(1)</script></html>');
  const MB3 = 3 * 1024 * 1024;

  const rejected = [
    ['SVG(image/svg+xml)', svg, 'image/svg+xml', 400],
    ['SVG를 PNG라고 선언', svg, 'image/png', 400],
    ['SVG를 JPEG라고 선언', svg, 'image/jpeg', 400],
    ['HTML을 GIF라고 선언', html, 'image/gif', 400],
    ['PNG 바이트를 JPEG라고 선언', fakeImage('png'), 'image/jpeg', 400],
    ['JPEG 바이트를 PNG라고 선언', fakeImage('jpeg'), 'image/png', 400],
    ['GIF 바이트를 WebP라고 선언', fakeImage('gif'), 'image/webp', 400],
    ['WebP 바이트를 GIF라고 선언', fakeImage('webp'), 'image/gif', 400],
    ['RIFF지만 WEBP가 아님(WAV)', Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVEfmt '), Buffer.alloc(32)]), 'image/webp', 400],
    ['PNG 앞에 공백을 붙인 것', Buffer.concat([Buffer.from(' '), fakeImage('png')]), 'image/png', 400],
    ['매직 바이트만 있는 11바이트', fakeImage('png', 11), 'image/png', 400],
    ['빈 본문', Buffer.alloc(0), 'image/png', 400],
    ['Content-Type 없음', fakeImage('png'), null, 400],
    ['application/octet-stream', fakeImage('png'), 'application/octet-stream', 400],
    ['text/html', html, 'text/html', 400],
    ['image/bmp', Buffer.concat([Buffer.from('BM'), Buffer.alloc(40)]), 'image/bmp', 400],
    ['image/png 3MB+1', fakeImage('png', MB3 + 1), 'image/png', 413],
    ['image/jpeg 5MB', fakeImage('jpeg', 5 * 1024 * 1024), 'image/jpeg', 413],
  ];
  for (const [name, buf, type, status] of rejected) {
    const res = await upload(buf, type);
    assert.equal(res.status, status, `${name}: ${res.text}`);
    assert.equal(res.data.error, status === 413 ? 'TOO_LARGE' : 'BAD_IMAGE', name);
  }
  // 파일 이름·확장자를 헤더나 쿼리로 줘도 판정에 쓰이지 않는다.
  const disguised = await call('POST', '/api/admin/images?filename=photo.png', svg, { 'Content-Type': 'image/png', 'Content-Disposition': 'attachment; filename="photo.png"', 'X-File-Name': 'photo.png' });
  assert.equal(disguised.status, 400);
  // 거부된 것은 저장되지 않았다.
  assert.deepEqual(fs.readdirSync(path.join(server.dataDir, 'images')), []);

  // 허용: 4개 형식, 정확히 3MB, charset 파라미터가 붙은 Content-Type
  const accepted = [];
  for (const [kind, size, type] of [['png', 64, 'image/png'], ['jpeg', 64, 'image/jpeg'], ['gif', 64, 'image/gif'], ['webp', 64, 'image/webp'], ['png', MB3, 'image/png'], ['jpeg', 12, 'IMAGE/JPEG; charset=binary']]) {
    const bytes = fakeImage(kind, size);
    const res = await upload(bytes, type);
    assert.equal(res.status, 201, `${kind} ${size}B: ${res.text}`);
    assert.match(res.data.imageId, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(res.data.url, `/img/${res.data.imageId}`);
    accepted.push({ ...res.data, bytes, mime: `image/${kind}` });
  }
  assert.equal(new Set(accepted.map((a) => a.imageId)).size, accepted.length);
  for (const img of accepted) {
    const res = await fetch(server.base + img.url); // 로그인 없이 열린다(README에 적힌 동작)
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), img.mime, '선언이 아니라 실제 형식으로 응답');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'private, no-cache');
    assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(img.bytes));
  }
  // PNG 매직 바이트 뒤에 스크립트가 있어도 image/png + nosniff로만 나간다.
  const polyglot = Buffer.concat([fakeImage('png', 16), html]);
  const poly = await upload(polyglot, 'image/png');
  assert.equal(poly.status, 201);
  const polyRes = await fetch(server.base + poly.data.url);
  assert.deepEqual([polyRes.headers.get('content-type'), polyRes.headers.get('x-content-type-options')], ['image/png', 'nosniff']);

  // 이미지 id 형식·길이: 22자 base64url만. 나머지는 저장소를 보지 않고 404.
  const id = accepted[0].imageId;
  const badIds = [
    id.slice(0, 21), `${id}A`, `${id}.bin`, `${id}.json`, `${id}%00`, `${id}/x`, id.replace(/.$/, '.'), id.replace(/.$/, '%2f'),
    'a'.repeat(21), 'a'.repeat(23), 'a'.repeat(5000), '..%2f..%2fquiz', '..%2fquiz.json', '%2e%2e%2fsnapshot.json',
    '....................%2f', 'quiz.json', 'snapshot.json', '한글한글한글한글한글한글한글한글한글한글한글', `${id.slice(0, 21)}=`, `${id.slice(0, 21)}+`,
  ];
  for (const bad of badIds) {
    const res = await fetch(`${server.base}/img/${bad}`);
    const text = await res.text();
    assert.ok([404, 400, 414].includes(res.status), `/img/${bad.slice(0, 40)} -> ${res.status}`);
    assert.ok(!text.includes('answerChoiceId') && !text.includes('"questions"'), `/img/${bad.slice(0, 40)}: 내부 파일이 새면 안 된다`);
  }
  // fetch는 ..을 보내기 전에 정리하므로, 정리하지 않은 경로는 원시 HTTP 요청으로 보낸다.
  const rawGet = (rawPath) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.port, path: rawPath, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
  fs.writeFileSync(path.join(server.dataDir, 'quiz.json'), JSON.stringify({ title: 'LEAK-MARKER', questions: [] }));
  for (const rawPath of [
    '/img/../quiz.json', '/img/../../quiz.json', '/img/%2e%2e/quiz.json', '/img/..%2fquiz.json', '/img/..%5cquiz.json',
    '/../quiz.json', '/js/../../data/quiz.json', `/img/${id}/../../quiz.json`, '/img/....//quiz.json', '//img/../quiz.json',
    `/..${server.dataDir}/quiz.json`, `/js/..%2f..%2f..${server.dataDir}/quiz.json`,
  ]) {
    const res = await rawGet(rawPath);
    assert.ok(!res.body.includes('LEAK-MARKER'), `${rawPath}: 저장 파일이 새면 안 된다 (status ${res.status})`);
    assert.ok([400, 403, 404].includes(res.status), `${rawPath} -> ${res.status}`);
  }
  assert.equal((await fetch(`${server.base}/img/${'Z'.repeat(22)}`)).status, 404, '형식은 맞지만 없는 id');
  assert.equal((await fetch(`${server.base}/img/`)).status, 404);
  // 끝에 /가 붙은 주소는 같은 이미지로 열린다(Express 기본 라우팅, 해가 없다).
  assert.equal((await fetch(`${server.base}/img/${id}/`)).status, 200);

  // 문제에 없는 이미지 id·형식이 틀린 id를 문제에 넣을 수 없다.
  for (const imageId of ['Z'.repeat(22), '../quiz', 'x', 123, { id }]) {
    const res = await call('POST', '/api/admin/questions', { body: { text: 'q', imageId }, choices: [{ text: 'a' }, { text: 'b' }], answerIndex: 0 });
    assert.equal(res.status, 400, `imageId=${JSON.stringify(imageId)}`);
  }

  // 삭제 후 404: 전체 삭제 뒤에는 ETag 재검증으로도 304가 아니라 404
  const revalidate = await fetch(server.base + accepted[0].url, { headers: { 'If-None-Match': `"${id}"` } });
  assert.equal(revalidate.status, 304);
  assert.equal((await call('DELETE', '/api/admin/data')).status, 204);
  for (const img of [...accepted, poly.data]) {
    assert.equal((await fetch(server.base + img.url)).status, 404);
    assert.equal((await fetch(server.base + img.url, { headers: { 'If-None-Match': `"${img.imageId}"` } })).status, 404);
  }
  assert.deepEqual(fs.readdirSync(path.join(server.dataDir, 'images')), []);
});

test('가져오기로 교체되면 빠진 이미지는 404가 된다', async (t) => {
  const server = await startInProcess(t);
  const { cookie } = await server.login();
  const call = adminApi(server.base, cookie);
  const a = (await call('POST', '/api/admin/images', fakeImage('png', 40, 1), { 'Content-Type': 'image/png' })).data;
  const b = (await call('POST', '/api/admin/images', fakeImage('gif', 40, 2), { 'Content-Type': 'image/gif' })).data;
  await seedQuiz(server.base, cookie, [{ bodyImageId: a.imageId }, { bodyImageId: b.imageId }]);
  const exported = (await call('GET', '/api/admin/export')).data;
  assert.equal(exported.images.length, 2);
  // 문제 1개와 그 이미지만 남긴 파일을 가져온다.
  const trimmed = { version: 1, quiz: { ...exported.quiz, questions: [exported.quiz.questions[0]] }, images: exported.images.filter((i) => i.id === a.imageId) };
  assert.equal((await call('POST', '/api/admin/import', trimmed)).status, 200);
  assert.equal((await fetch(server.base + a.url)).status, 200);
  assert.equal((await fetch(server.base + b.url)).status, 404);
  // 가져오기 파일 안의 위장 이미지·잘못된 id·3MB 초과는 거부되고 기존 데이터는 그대로다.
  const base = (await call('GET', '/api/admin/export')).text;
  const svg64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
  for (const [name, images] of [
    ['SVG를 PNG로', [{ id: a.imageId, mime: 'image/png', base64: svg64 }]],
    ['image/svg+xml', [{ id: a.imageId, mime: 'image/svg+xml', base64: svg64 }]],
    ['경로 탈출 id', [{ id: '../../../../tmp/evil', mime: 'image/png', base64: fakeImage('png').toString('base64') }]],
    ['21자 id', [{ id: 'a'.repeat(21), mime: 'image/png', base64: fakeImage('png').toString('base64') }]],
    ['3MB 초과', [{ id: a.imageId, mime: 'image/png', base64: fakeImage('png', 3 * 1024 * 1024 + 1).toString('base64') }]],
  ]) {
    const res = await call('POST', '/api/admin/import', { ...trimmed, images });
    assert.equal(res.status, 400, `${name}: ${res.text.slice(0, 100)}`);
  }
  assert.equal((await call('GET', '/api/admin/export')).text, base);
});

test('문제 문구: <script> 등은 그대로 저장·전달, 길이·제어문자·제한 시간 규칙', { timeout: 30000 }, async (t) => {
  const server = await startInProcess(t);
  const { cookie } = await server.login();
  const call = adminApi(server.base, cookie);
  const xss = '<script>alert("문제")</script><img src=x onerror=alert(1)>';
  const choiceXss = ['<script>alert(1)</script>', '"><svg onload=alert(2)>', "'; DROP TABLE kv; --", '</textarea><b>&lt;&amp;'];
  const title = '<script>alert("제목")</script>';
  assert.equal((await call('PUT', '/api/admin/quiz/title', { title })).data.title, title);
  const created = await call('POST', '/api/admin/questions', { body: { text: xss }, choices: choiceXss.map((text) => ({ text })), answerIndex: 1, timeLimitSec: 5 });
  assert.equal(created.status, 201);
  assert.equal(created.data.body.text, xss);
  assert.deepEqual(created.data.choices.map((c) => c.text), choiceXss);
  // 응답은 JSON으로만 나간다(HTML로 해석될 Content-Type이 아니다).
  assert.match(created.headers.get('content-type'), /^application\/json/);
  // 파일에도 그대로 저장
  const saved = JSON.parse(fs.readFileSync(path.join(server.dataDir, 'quiz.json'), 'utf8'));
  assert.equal(saved.questions[0].body.text, xss);
  assert.equal(saved.title, title);

  // 길이 경계: 문제 500자, 보기 100자, 제목 100자(코드 포인트 기준)
  const q = (over) => ({ body: { text: 'x' }, choices: [{ text: 'a' }, { text: 'b' }], answerIndex: 0, ...over });
  assert.equal((await call('POST', '/api/admin/questions', q({ body: { text: '가'.repeat(500) } }))).status, 201);
  assert.equal((await call('POST', '/api/admin/questions', q({ body: { text: '😀'.repeat(500) } }))).status, 201);
  assert.equal((await call('POST', '/api/admin/questions', q({ body: { text: '가'.repeat(501) } }))).status, 400);
  assert.equal((await call('POST', '/api/admin/questions', q({ choices: [{ text: '나'.repeat(100) }, { text: 'b' }] }))).status, 201);
  assert.equal((await call('POST', '/api/admin/questions', q({ choices: [{ text: '나'.repeat(101) }, { text: 'b' }] }))).status, 400);
  assert.equal((await call('PUT', '/api/admin/quiz/title', { title: '다'.repeat(101) })).status, 400);
  // 제어문자는 지우고 줄바꿈·탭은 남긴다. 지운 뒤 비면 거부.
  const ctl = await call('POST', '/api/admin/questions', q({ body: { text: ' 첫 줄\u0000\u0007\n둘째\u001b 줄\t끝\u007f ' } }));
  assert.equal(ctl.data.body.text, '첫 줄\n둘째 줄\t끝');
  assert.equal((await call('POST', '/api/admin/questions', q({ body: { text: '\u0000\u0001 ' } }))).status, 400);
  // 제한 시간 5~60초 정수, 보기 2~4개, 정답 범위
  for (const [over, status] of [
    [{ timeLimitSec: 4 }, 400], [{ timeLimitSec: 61 }, 400], [{ timeLimitSec: 5.5 }, 400], [{ timeLimitSec: '10' }, 400], [{ timeLimitSec: 5 }, 201], [{ timeLimitSec: 60 }, 201],
    [{ choices: [{ text: 'a' }] }, 400], [{ choices: Array.from({ length: 5 }, () => ({ text: 'a' })) }, 400],
    [{ answerIndex: 2 }, 400], [{ answerIndex: -1 }, 400], [{ answerIndex: '0' }, 400], [{ answerIndex: null }, 400],
    [{ body: { text: 123 } }, 400], [{ choices: 'ab' }, 400],
  ]) {
    assert.equal((await call('POST', '/api/admin/questions', q(over))).status, status, JSON.stringify(over));
  }

  // 게임에서 참가자·진행자에게 그대로 전달된다(렌더링 안전은 화면 몫).
  const { host, code } = await openGame(t, server);
  const p = await joinPlayer(t, server, code, '<i>관객</i>');
  assert.equal(host.last().title, title);
  await host.emit('host:next', {});
  for (const c of [host, p]) {
    const open = await c.waitState(phase('open', 0));
    assert.equal(open.title, title);
    assert.equal(open.question.body.text, xss);
    assert.deepEqual(open.question.choices.map((x) => x.text), choiceXss);
  }
});

test('내보내기 -> 전체 삭제 -> 가져오기 왕복이 동일하다(이미지 포함, 재시작 뒤에도)', { timeout: 30000 }, async (t) => {
  const server = await startInProcess(t);
  const { cookie } = await server.login();
  const call = adminApi(server.base, cookie);
  const uploads = [];
  for (const [i, kind] of ['png', 'jpeg', 'gif', 'webp'].entries()) {
    const bytes = fakeImage(kind, 5000 + i * 777, 30 + i);
    for (let k = 20; k < bytes.length; k++) bytes[k] = (k * 31 + i * 7) & 0xff; // 모든 바이트 값이 섞이도록
    const up = await call('POST', '/api/admin/images', bytes, { 'Content-Type': `image/${kind}` });
    uploads.push({ ...up.data, bytes, mime: `image/${kind}` });
  }
  const unused = (await call('POST', '/api/admin/images', fakeImage('png', 30), { 'Content-Type': 'image/png' })).data;
  await seedQuiz(server.base, cookie, [
    { text: '사진 문제 <b>', bodyImageId: uploads[0].imageId, choiceImageIds: uploads.slice(1).map((u) => u.imageId), choices: 3, answerIndex: 2, timeLimitSec: 60 },
    { text: '글자만 "따옴표" \\ 역슬래시\n줄바꿈 😀', choices: 2, answerIndex: 1, timeLimitSec: 5 },
    { text: '', bodyImageId: uploads[0].imageId, choices: 4, answerIndex: 0, timeLimitSec: 20 },
  ], '왕복 <제목>');

  const first = await call('GET', '/api/admin/export');
  assert.equal(first.status, 200);
  assert.match(first.headers.get('content-disposition'), /^attachment; filename="quiz-export-\d{8}\.json"$/);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.equal(first.data.version, 1);
  assert.equal(first.data.quiz.questions.length, 3);
  assert.deepEqual(first.data.images.map((i) => i.id).sort(), uploads.map((u) => u.imageId).sort(), '참조된 이미지만 들어간다');
  const quizBefore = (await call('GET', '/api/admin/quiz')).data;

  // 전체 삭제
  assert.equal((await call('DELETE', '/api/admin/data')).status, 204);
  assert.deepEqual((await call('GET', '/api/admin/quiz')).data, { title: '', questions: [] });
  assert.deepEqual((await call('GET', '/api/admin/export')).data, { version: 1, quiz: { title: '', questions: [] }, images: [] });
  for (const u of [...uploads, unused]) assert.equal((await fetch(server.base + u.url)).status, 404);
  assert.equal(fs.existsSync(path.join(server.dataDir, 'quiz.json')), false);

  // 가져오기(내보낸 본문을 글자 그대로)
  const imported = await call('POST', '/api/admin/import', first.text, { 'Content-Type': 'application/json' });
  assert.equal(imported.status, 200, imported.text.slice(0, 200));
  const second = await call('GET', '/api/admin/export');
  const sortImages = (d) => ({ ...d, images: [...d.images].sort((a, b) => a.id.localeCompare(b.id)) });
  assert.deepEqual(sortImages(second.data), sortImages(first.data), '다시 내보낸 내용이 처음과 같다');
  assert.deepEqual((await call('GET', '/api/admin/quiz')).data, quizBefore, '문제 id·보기 id·정답·순서·제한 시간이 같다');
  for (const u of uploads) {
    const res = await fetch(server.base + u.url);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), u.mime);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(u.bytes), '이미지 바이트가 같다');
  }
  assert.equal((await fetch(server.base + unused.url)).status, 404, '문제에 없던 이미지는 내보내기에 없으므로 돌아오지 않는다');

  // 같은 폴더로 앱을 다시 띄워도(프로세스 재시작에 해당) 그대로다.
  await server.close();
  const again = await startInProcess(t, { dataDir: server.dataDir });
  const cookie2 = (await again.login()).cookie;
  const third = await adminApi(again.base, cookie2)('GET', '/api/admin/export');
  assert.deepEqual(sortImages(third.data), sortImages(first.data));
});
