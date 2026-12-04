'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sniffImage, normalizeQuestionInput, normalizeImportedQuiz } = require('../../server/admin');
const { startServer, fakeImage, sampleQuiz, stopItem, rpsItem } = require('./helpers');

/** 로그인된 어드민 클라이언트 */
async function admin(t, options) {
  const server = await startServer(t, options);
  const { cookie } = await server.login();
  const call = async (method, path, body, headers = {}) => {
    const init = { method, headers: { Cookie: cookie, ...headers } };
    if (body !== undefined) {
      if (Buffer.isBuffer(body)) init.body = body;
      else { init.body = JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
    }
    const res = await fetch(server.base + path, init);
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* 본문이 JSON이 아니면 그대로 */ }
    return { status: res.status, data, headers: res.headers };
  };
  const upload = (buf, mime) => call('POST', '/api/admin/images', buf, { 'Content-Type': mime });
  return { ...server, cookie, call, upload };
}

const textQuestion = (n, extra = {}) => ({
  body: { text: `문제 ${n}` },
  choices: [{ text: '가' }, { text: '나' }, { text: '다' }],
  answerIndex: 1,
  ...extra,
});

test('/healthz는 200 ok, public/이 없어도 서버가 뜬다', async (t) => {
  const server = await startServer(t, {});
  const res = await fetch(`${server.base}/healthz`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'ok');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('쿠키 없이는 어드민 API·QR 전부 401 UNAUTHORIZED', async (t) => {
  const server = await startServer(t, {});
  const routes = [
    ['GET', '/api/admin/session'], ['GET', '/api/admin/quiz'], ['PUT', '/api/admin/quiz/title'],
    ['POST', '/api/admin/questions'], ['PUT', '/api/admin/questions/x'], ['DELETE', '/api/admin/questions/x'],
    ['PUT', '/api/admin/questions/order'], ['POST', '/api/admin/images'], ['GET', '/api/admin/export'],
    ['POST', '/api/admin/import'], ['DELETE', '/api/admin/data'], ['GET', '/api/host/qr.svg'],
  ];
  for (const [method, path] of routes) {
    for (const headers of [{}, { Cookie: 'admin_session=forged.value.sig' }]) {
      const res = await fetch(server.base + path, { method, headers });
      assert.equal(res.status, 401, `${method} ${path}`);
      assert.equal((await res.json()).error, 'UNAUTHORIZED', `${method} ${path}`);
    }
  }
});

test('로그인·세션·로그아웃', async (t) => {
  const server = await startServer(t, {});
  const wrong = await server.login('nope');
  assert.equal(wrong.res.status, 401);
  assert.equal(wrong.cookie, null);

  const ok = await server.login();
  assert.equal(ok.res.status, 204);
  assert.match(ok.setCookie, /HttpOnly/);
  assert.match(ok.setCookie, /SameSite=Strict/);
  const session = await fetch(`${server.base}/api/admin/session`, { headers: { Cookie: ok.cookie } });
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { ok: true });

  const out = await fetch(`${server.base}/api/admin/logout`, { method: 'POST', headers: { Cookie: ok.cookie } });
  assert.equal(out.status, 204);
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
});

test('문제 추가·조회·수정·삭제·순서 변경·제목', async (t) => {
  const a = await admin(t);
  assert.deepEqual((await a.call('GET', '/api/admin/quiz')).data, { title: '', questions: [] });

  const created = await a.call('POST', '/api/admin/questions', textQuestion(1));
  assert.equal(created.status, 201);
  const q1 = created.data;
  assert.ok(q1.id);
  assert.equal(q1.choices.length, 3);
  assert.equal(new Set(q1.choices.map((c) => c.id)).size, 3);
  assert.equal(q1.answerChoiceId, q1.choices[1].id);
  assert.equal(q1.timeLimitSec, 20); // 기본값
  assert.deepEqual(q1.body, { text: '문제 1', imageId: null, imageUrl: null });

  const q2 = (await a.call('POST', '/api/admin/questions', textQuestion(2, { timeLimitSec: 5 }))).data;
  const q3 = (await a.call('POST', '/api/admin/questions', textQuestion(3, { timeLimitSec: 60 }))).data;

  // 수정: 기존 보기 id를 보내면 유지, 새 보기는 새 id
  const updated = await a.call('PUT', `/api/admin/questions/${q1.id}`, {
    body: { text: '고친 문제' },
    choices: [{ id: q1.choices[0].id, text: '가2' }, { text: '새 보기' }],
    answerIndex: 0,
    timeLimitSec: 30,
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.id, q1.id);
  assert.equal(updated.data.choices[0].id, q1.choices[0].id);
  assert.ok(!q1.choices.map((c) => c.id).includes(updated.data.choices[1].id));
  assert.equal(updated.data.answerChoiceId, q1.choices[0].id);
  assert.equal(updated.data.timeLimitSec, 30);
  assert.equal((await a.call('PUT', '/api/admin/questions/none', textQuestion(9))).status, 404);

  // 순서
  const reordered = await a.call('PUT', '/api/admin/questions/order', { ids: [q3.id, q1.id, q2.id] });
  assert.equal(reordered.status, 200);
  assert.deepEqual(reordered.data.questions.map((q) => q.id), [q3.id, q1.id, q2.id]);
  for (const ids of [[q1.id, q2.id], [q1.id, q2.id, q2.id], [q1.id, q2.id, 'zzz'], 'x', undefined]) {
    const res = await a.call('PUT', '/api/admin/questions/order', { ids });
    assert.equal(res.status, 400);
    assert.equal(res.data.error, 'VALIDATION');
  }

  const titled = await a.call('PUT', '/api/admin/quiz/title', { title: '  송년회 퀴즈  ' });
  assert.equal(titled.data.title, '송년회 퀴즈');

  assert.equal((await a.call('DELETE', `/api/admin/questions/${q2.id}`)).status, 204);
  assert.equal((await a.call('DELETE', `/api/admin/questions/${q2.id}`)).status, 404);
  const quiz = (await a.call('GET', '/api/admin/quiz')).data;
  assert.deepEqual(quiz.questions.map((q) => q.id), [q3.id, q1.id]);
  // 저장소에도 그대로 남는다(재시작 후 유지의 근거).
  assert.deepEqual((await a.store.loadQuiz()).questions.map((q) => q.id), [q3.id, q1.id]);
});

test('문제 입력 검증', async (t) => {
  const a = await admin(t);
  const invalid = [
    {},
    textQuestion(1, { choices: [{ text: '하나' }] }),
    textQuestion(1, { choices: [1, 2, 3, 4, 5].map((n) => ({ text: `${n}` })) }),
    textQuestion(1, { choices: [{ text: '가' }, { text: '' }] }),
    textQuestion(1, { body: { text: '' } }),
    textQuestion(1, { answerIndex: 3 }),
    textQuestion(1, { answerIndex: -1 }),
    textQuestion(1, { answerIndex: '1' }),
    textQuestion(1, { answerIndex: undefined }),
    textQuestion(1, { timeLimitSec: 4 }),
    textQuestion(1, { timeLimitSec: 61 }),
    textQuestion(1, { timeLimitSec: 10.5 }),
    textQuestion(1, { body: { text: 'x', imageId: 'AAAAAAAAAAAAAAAAAAAAAA' } }), // 없는 이미지
    textQuestion(1, { body: { text: '가'.repeat(501) } }),
  ];
  for (const body of invalid) {
    const res = await a.call('POST', '/api/admin/questions', body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(res.data.error, 'VALIDATION');
    assert.equal(typeof res.data.message, 'string');
  }
  assert.equal((await a.call('GET', '/api/admin/quiz')).data.questions.length, 0);
  const broken = await fetch(`${a.base}/api/admin/questions`, {
    method: 'POST', headers: { Cookie: a.cookie, 'Content-Type': 'application/json' }, body: '{nope',
  });
  assert.equal(broken.status, 400);
});

test('이미지 업로드: 형식 검증, 3MB 제한, 추측 불가 id, 응답 헤더', async (t) => {
  const a = await admin(t);
  for (const [kind, mime] of [['png', 'image/png'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'], ['webp', 'image/webp']]) {
    const res = await a.upload(fakeImage(kind), mime);
    assert.equal(res.status, 201, kind);
    assert.match(res.data.imageId, /^[A-Za-z0-9_-]{22}$/); // 128비트 난수의 base64url
    assert.equal(res.data.url, `/img/${res.data.imageId}`);
  }
  const ids = await a.store.listImageIds();
  assert.equal(new Set(ids).size, 4);

  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const rejected = [
    [svg, 'image/svg+xml'], // SVG 거부
    [svg, 'image/png'], // 위장: 선언은 png, 내용은 SVG
    [fakeImage('png'), 'image/jpeg'], // 선언과 실제 형식 불일치
    [fakeImage('png'), 'application/octet-stream'],
    [Buffer.from('not an image at all'), 'image/gif'],
    [Buffer.alloc(0), 'image/png'],
  ];
  for (const [buf, mime] of rejected) {
    const res = await a.upload(buf, mime);
    assert.equal(res.status, 400, mime);
    assert.equal(res.data.error, 'BAD_IMAGE');
  }
  assert.equal((await a.upload(fakeImage('png', 3 * 1024 * 1024), 'image/png')).status, 201);
  const tooBig = await a.upload(fakeImage('png', 3 * 1024 * 1024 + 1), 'image/png');
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.data.error, 'TOO_LARGE');

  // 서빙: 로그인 없이 URL만으로 열리고(기본 정책), 헤더가 붙는다.
  const up = await a.upload(fakeImage('webp', 500), 'image/webp');
  const img = await fetch(a.base + up.data.url);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/webp');
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(img.headers.get('x-robots-tag'), 'noindex');
  assert.equal(img.headers.get('cache-control'), 'private, no-cache');
  assert.ok(Buffer.from(await img.arrayBuffer()).equals(fakeImage('webp', 500)));
  for (const bad of ['AAAAAAAAAAAAAAAAAAAAAA', 'short', '..%2Fquiz']) {
    assert.equal((await fetch(`${a.base}/img/${bad}`)).status, 404);
  }
});

test('매직 바이트 판별', () => {
  assert.equal(sniffImage(fakeImage('png')), 'image/png');
  assert.equal(sniffImage(fakeImage('jpeg')), 'image/jpeg');
  assert.equal(sniffImage(fakeImage('gif')), 'image/gif');
  assert.equal(sniffImage(fakeImage('webp')), 'image/webp');
  assert.equal(sniffImage(Buffer.from('<?xml version="1.0"?><svg></svg>')), null);
  assert.equal(sniffImage(Buffer.from('RIFF0000WAVEfmt ')), null);
  assert.equal(sniffImage(Buffer.alloc(3)), null);
  assert.equal(sniffImage('GIF89a......'), null);
});

test('이미지 문제: imageUrl이 붙고, 미참조 + 1시간 지난 이미지만 정리된다', async (t) => {
  const a = await admin(t);
  const used = (await a.upload(fakeImage('png'), 'image/png')).data.imageId;
  const choiceImg = (await a.upload(fakeImage('jpeg'), 'image/jpeg')).data.imageId;
  const oldOrphan = (await a.upload(fakeImage('gif'), 'image/gif')).data.imageId;
  const freshOrphan = (await a.upload(fakeImage('gif'), 'image/gif')).data.imageId;
  const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
  for (const id of [used, choiceImg, oldOrphan]) a.store._setImageCreatedAt(id, twoHoursAgo);

  const created = await a.call('POST', '/api/admin/questions', {
    body: { text: '', imageId: used },
    choices: [{ imageId: choiceImg }, { text: '글자 보기' }],
    answerIndex: 0,
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.body.imageUrl, `/img/${used}`);
  assert.equal(created.data.choices[0].imageUrl, `/img/${choiceImg}`);
  assert.equal(created.data.choices[1].imageUrl, null);

  const left = new Set(await a.store.listImageIds());
  assert.ok(left.has(used) && left.has(choiceImg), '참조 중인 이미지는 오래돼도 남는다');
  assert.ok(left.has(freshOrphan), '방금 올린 이미지는 아직 문제에 안 붙었어도 남는다');
  assert.ok(!left.has(oldOrphan), '미참조 + 1시간 경과 이미지는 지운다');
});

test('내보내기 -> 전체 삭제 -> 가져오기 왕복이 동일하다', async (t) => {
  const a = await admin(t);
  const img = (await a.upload(fakeImage('png', 300), 'image/png')).data.imageId;
  await a.call('PUT', '/api/admin/quiz/title', { title: '왕복' });
  await a.call('POST', '/api/admin/questions', { body: { text: '사진 문제', imageId: img }, choices: [{ text: '가' }, { text: '나' }], answerIndex: 1, timeLimitSec: 15 });
  await a.call('POST', '/api/admin/questions', textQuestion(2));
  const before = (await a.call('GET', '/api/admin/quiz')).data;

  const exported = await a.call('GET', '/api/admin/export');
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-disposition'), /^attachment; filename="quiz-export-\d{8}\.json"$/);
  assert.equal(exported.data.version, 1);
  assert.deepEqual(exported.data.images.map((i) => [i.id, i.mime]), [[img, 'image/png']]);
  assert.ok(Buffer.from(exported.data.images[0].base64, 'base64').equals(fakeImage('png', 300)));

  assert.equal((await a.call('DELETE', '/api/admin/data')).status, 204);
  assert.deepEqual((await a.call('GET', '/api/admin/quiz')).data, { title: '', questions: [] });
  assert.deepEqual(await a.store.listImageIds(), []);
  assert.equal((await fetch(`${a.base}/img/${img}`)).status, 404);

  const imported = await a.call('POST', '/api/admin/import', exported.data);
  assert.equal(imported.status, 200);
  assert.deepEqual(imported.data, before);
  assert.deepEqual((await a.call('GET', '/api/admin/quiz')).data, before);
  assert.equal((await fetch(`${a.base}/img/${img}`)).status, 200);
  assert.deepEqual((await a.call('GET', '/api/admin/export')).data, exported.data);
});

test('가져오기: 전체 교체이고 잘못된 파일은 거부하며 기존 데이터를 건드리지 않는다', async (t) => {
  const a = await admin(t);
  const oldImg = (await a.upload(fakeImage('png'), 'image/png')).data.imageId;
  await a.call('POST', '/api/admin/questions', { body: { imageId: oldImg }, choices: [{ text: '가' }, { text: '나' }], answerIndex: 0 });
  const before = (await a.call('GET', '/api/admin/quiz')).data;

  const quiz = sampleQuiz(2);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64');
  const png = fakeImage('png').toString('base64');
  const withImage = (id) => ({ ...quiz, questions: [{ ...quiz.questions[0], body: { text: 'x', imageId: id } }] });
  const invalid = [
    { version: 2, quiz, images: [] },
    { version: 1, quiz, images: 'x' },
    { version: 1, quiz: { title: 't' }, images: [] },
    { version: 1, quiz: { ...quiz, questions: [{ ...quiz.questions[0], answerChoiceId: 'zzz' }] }, images: [] },
    { version: 1, quiz: { ...quiz, questions: [quiz.questions[0], quiz.questions[0]] }, images: [] }, // id 중복
    { version: 1, quiz, images: [{ id: '../../etc/passwd', mime: 'image/png', base64: png }] }, // 경로 탈출
    { version: 1, quiz, images: [{ id: 'AAAAAAAAAAAAAAAAAAAAAA', mime: 'image/svg+xml', base64: svg }] },
    { version: 1, quiz, images: [{ id: 'AAAAAAAAAAAAAAAAAAAAAA', mime: 'image/png', base64: svg }] }, // 위장
    { version: 1, quiz: withImage('BBBBBBBBBBBBBBBBBBBBBB'), images: [] }, // 파일에 없는 이미지 참조
  ];
  for (const body of invalid) {
    const res = await a.call('POST', '/api/admin/import', body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 90));
  }
  assert.deepEqual((await a.call('GET', '/api/admin/quiz')).data, before);
  assert.deepEqual(await a.store.listImageIds(), [oldImg]);

  const ok = await a.call('POST', '/api/admin/import', {
    version: 1, quiz: withImage('CCCCCCCCCCCCCCCCCCCCCC'), images: [{ id: 'CCCCCCCCCCCCCCCCCCCCCC', mime: 'image/png', base64: png }],
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.title, '테스트 퀴즈');
  assert.equal(ok.data.questions.length, 1);
  assert.deepEqual(await a.store.listImageIds(), ['CCCCCCCCCCCCCCCCCCCCCC']); // 옛 이미지는 지워진다
});

test('전체 삭제는 진행 중인 게임과 스냅샷도 지운다', async (t) => {
  const a = await admin(t);
  await a.call('POST', '/api/admin/questions', textQuestion(1));
  a.game.create(await a.store.loadQuiz());
  await a.game.flush();
  assert.ok(await a.store.loadSnapshot());
  assert.equal((await a.call('DELETE', '/api/admin/data')).status, 204);
  assert.equal(a.game.phase, 'idle');
  assert.equal(await a.store.loadSnapshot(), null);
  assert.equal(await a.store.loadQuiz(), null);
});

test('QR: 게임이 있으면 참가 URL의 SVG, 없으면 404 NO_GAME', async (t) => {
  const a = await admin(t, { env: { PUBLIC_ORIGIN: 'https://quiz.example.test/' } });
  const none = await a.call('GET', '/api/host/qr.svg');
  assert.equal(none.status, 404);
  assert.equal(none.data.error, 'NO_GAME');
  a.game.create(sampleQuiz(1));
  const qr = await a.call('GET', '/api/host/qr.svg');
  assert.equal(qr.status, 200);
  assert.match(qr.headers.get('content-type'), /^image\/svg\+xml/);
  assert.match(qr.data, /^<svg/);
  assert.equal(a.game.stateFor({ role: 'host', origin: 'https://quiz.example.test' }).joinUrl,
    `https://quiz.example.test/?code=${a.game.code}`);
});

test('없는 API는 JSON 404, 오류 형식은 {error, message}', async (t) => {
  const a = await admin(t);
  const res = await a.call('GET', '/api/nope');
  assert.equal(res.status, 404);
  assert.deepEqual(Object.keys(res.data).sort(), ['error', 'message']);
});

test('이미지 캐시: no-cache + ETag 재검증(304), 전체 삭제 뒤에는 재검증해도 404', async (t) => {
  const a = await admin(t);
  const up = await a.upload(fakeImage('png', 400), 'image/png');
  const url = a.base + up.data.url;
  const id = up.data.url.split('/').pop();

  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'private, no-cache');
  const etag = first.headers.get('etag');
  assert.equal(etag, `"${id}"`);
  await first.arrayBuffer();

  for (const value of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
    const again = await fetch(url, { headers: { 'If-None-Match': value } });
    assert.equal(again.status, 304, value);
    assert.equal(again.headers.get('etag'), etag);
    assert.equal(again.headers.get('cache-control'), 'private, no-cache');
    assert.equal((await again.arrayBuffer()).byteLength, 0);
  }
  const mismatch = await fetch(url, { headers: { 'If-None-Match': '"something-else"' } });
  assert.equal(mismatch.status, 200);
  assert.ok(Buffer.from(await mismatch.arrayBuffer()).equals(fakeImage('png', 400)));

  assert.equal((await a.call('DELETE', '/api/admin/data')).status, 204);
  for (const headers of [{}, { 'If-None-Match': etag }]) {
    const gone = await fetch(url, { headers });
    assert.equal(gone.status, 404);
    assert.equal((await gone.json()).error, 'NOT_FOUND');
  }
});

test('CSP 헤더: HTML 문서를 포함한 모든 응답에 붙고 CSP=off로 끌 수 있다', async (t) => {
  const expected = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; "
    + "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  const a = await admin(t);
  const up = await a.upload(fakeImage('png', 100), 'image/png');
  const paths = ['/', '/host', '/admin', '/healthz', '/common.css', '/js/common.js', up.data.url,
    '/img/AAAAAAAAAAAAAAAAAAAAAA', '/api/admin/quiz', '/api/nope', '/no-such-page'];
  for (const path of paths) {
    const res = await fetch(a.base + path);
    assert.equal(res.headers.get('content-security-policy'), expected, path);
    await res.arrayBuffer();
  }
  const html = await fetch(`${a.base}/host`);
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-type'), /^text\/html/);
  const withCookie = await a.call('GET', '/api/admin/quiz');
  assert.equal(withCookie.headers.get('content-security-policy'), expected);
  const notModified = await fetch(a.base + up.data.url, { headers: { 'If-None-Match': `"${up.data.url.split('/').pop()}"` } });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get('content-security-policy'), expected);

  for (const value of ['off', 'OFF']) {
    const off = await startServer(t, { env: { CSP: value } });
    for (const path of ['/', '/healthz', '/api/nope']) {
      const res = await fetch(off.base + path);
      assert.equal(res.headers.get('content-security-policy'), null, path);
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      await res.arrayBuffer();
    }
  }
  // off가 아닌 값은 끄지 않는다.
  const on = await startServer(t, { env: { CSP: '0' } });
  assert.equal((await fetch(`${on.base}/healthz`)).headers.get('content-security-policy'), expected);
});

// ------------------------------------------------------------------ 미니게임 항목

test('미니게임 항목: 추가·조회·수정·삭제·순서 변경, 저장 형식은 보기 없는 문제 골격', async (t) => {
  const a = await admin(t);
  const quizQ = (await a.call('POST', '/api/admin/questions', textQuestion(1))).data;
  assert.equal('type' in quizQ, false); // 일반 문제의 응답·저장 형식은 그대로

  // stop: targetMs만 받는다. 문구·제한 시간은 서버가 만든다.
  const stopRes = await a.call('POST', '/api/admin/questions', {
    type: 'stop', targetMs: 7770, body: { text: '무시되는 문구' }, timeLimitSec: 60, choices: [{ text: 'x' }], answerIndex: 0,
  });
  assert.equal(stopRes.status, 201);
  const stop = stopRes.data;
  assert.deepEqual(stop, {
    id: stop.id, type: 'stop', targetMs: 7770,
    body: { text: '7.77초 멈추기', imageId: null, imageUrl: null },
    choices: [], answerChoiceId: null, timeLimitSec: 13,
  });
  // 기본값
  const stopDefault = (await a.call('POST', '/api/admin/questions', { type: 'stop' })).data;
  assert.equal(stopDefault.targetMs, 7770);

  // rps: timeLimitSec만 받는다(기본 20).
  const rps = (await a.call('POST', '/api/admin/questions', { type: 'rps', timeLimitSec: 15, targetMs: 5000, body: { text: 'x' } })).data;
  assert.deepEqual(rps, {
    id: rps.id, type: 'rps',
    body: { text: '베팅 가위바위보', imageId: null, imageUrl: null },
    choices: [], answerChoiceId: null, timeLimitSec: 15,
  });
  assert.equal((await a.call('POST', '/api/admin/questions', { type: 'rps' })).data.timeLimitSec, 20);

  // 저장소에는 type·targetMs가 든 문제 골격으로 들어간다(이전 버전 서버도 읽을 수 있는 모양).
  const stored = (await a.store.loadQuiz()).questions;
  assert.deepEqual(stored[1], stopItem(stop.id, 7770));
  assert.deepEqual(stored[3], rpsItem(rps.id, 15));
  assert.equal('type' in stored[0], false);

  // 수정: id 유지, 파생값 다시 계산
  const edited = await a.call('PUT', `/api/admin/questions/${stop.id}`, { type: 'stop', targetMs: 3140 });
  assert.equal(edited.status, 200);
  assert.deepEqual([edited.data.id, edited.data.targetMs, edited.data.body.text, edited.data.timeLimitSec], [stop.id, 3140, '3.14초 멈추기', 9]);
  const editedRps = await a.call('PUT', `/api/admin/questions/${rps.id}`, { type: 'rps', timeLimitSec: 30 });
  assert.deepEqual([editedRps.data.id, editedRps.data.timeLimitSec], [rps.id, 30]);
  // 조회한 항목을 그대로 되돌려 보내도 된다.
  assert.deepEqual((await a.call('PUT', `/api/admin/questions/${stop.id}`, edited.data)).data, edited.data);

  // 순서 변경·삭제는 일반 문제와 같다.
  const ids = (await a.call('GET', '/api/admin/quiz')).data.questions.map((q) => q.id);
  const reordered = await a.call('PUT', '/api/admin/questions/order', { ids: [...ids].reverse() });
  assert.deepEqual(reordered.data.questions.map((q) => q.type || 'quiz'), ['rps', 'rps', 'stop', 'stop', 'quiz']);
  assert.equal((await a.call('DELETE', `/api/admin/questions/${stopDefault.id}`)).status, 204);
  const quiz = (await a.call('GET', '/api/admin/quiz')).data;
  assert.equal(quiz.questions.length, 4);
  assert.deepEqual(quiz.questions.find((q) => q.id === stop.id), edited.data);
});

test('미니게임 항목 입력 검증: 모르는 type, 범위 밖 값, type 변경은 400', async (t) => {
  const a = await admin(t);
  const quizQ = (await a.call('POST', '/api/admin/questions', textQuestion(1))).data;
  const stop = (await a.call('POST', '/api/admin/questions', { type: 'stop' })).data;
  const rps = (await a.call('POST', '/api/admin/questions', { type: 'rps' })).data;
  const invalid = [
    { type: 'dice' }, { type: 'STOP' }, { type: 7 }, { type: '' }, textQuestion(1, { type: 'bingo' }),
    { type: 'stop', targetMs: 999 }, { type: 'stop', targetMs: 20001 }, { type: 'stop', targetMs: 7770.5 },
    { type: 'stop', targetMs: '7770' }, { type: 'stop', targetMs: 7.77 },
    { type: 'rps', timeLimitSec: 4 }, { type: 'rps', timeLimitSec: 61 }, { type: 'rps', timeLimitSec: 10.5 },
  ];
  for (const body of invalid) {
    const res = await a.call('POST', '/api/admin/questions', body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(res.data.error, 'VALIDATION');
  }
  // 경계값은 받는다.
  for (const body of [{ type: 'stop', targetMs: 1000 }, { type: 'stop', targetMs: 20000 }, { type: 'rps', timeLimitSec: 5 }, { type: 'rps', timeLimitSec: 60 }]) {
    const res = await a.call('POST', '/api/admin/questions', body);
    assert.equal(res.status, 201, JSON.stringify(body));
    await a.call('DELETE', `/api/admin/questions/${res.data.id}`);
  }
  assert.equal((await a.call('POST', '/api/admin/questions', { type: 'stop', targetMs: 20000 })).data.timeLimitSec, 25);

  // 수정으로 type을 바꿀 수 없다(없는 type = quiz).
  const changes = [
    [stop.id, { type: 'rps' }], [stop.id, textQuestion(2)], [stop.id, textQuestion(2, { type: 'quiz' })],
    [rps.id, { type: 'stop', targetMs: 5000 }], [rps.id, textQuestion(2)],
    [quizQ.id, { type: 'stop' }], [quizQ.id, { type: 'rps' }],
  ];
  for (const [id, body] of changes) {
    const res = await a.call('PUT', `/api/admin/questions/${id}`, body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal(res.data.error, 'VALIDATION');
  }
  // 일반 문제는 type 없이도, type: 'quiz'로도 수정된다(저장에는 type을 남기지 않는다).
  const kept = await a.call('PUT', `/api/admin/questions/${quizQ.id}`, textQuestion(3, { type: 'quiz' }));
  assert.equal(kept.status, 200);
  assert.equal('type' in kept.data, false);
  const stored = (await a.store.loadQuiz()).questions;
  assert.deepEqual(stored.map((q) => q.type), [undefined, 'stop', 'rps', 'stop']);
  assert.deepEqual(stored[1], stopItem(stop.id, 7770));
});

test('미니게임 항목: 내보내기 -> 전체 삭제 -> 가져오기 왕복이 동일하고, 파일의 파생값은 다시 계산한다', async (t) => {
  const a = await admin(t);
  await a.call('POST', '/api/admin/questions', textQuestion(1));
  await a.call('POST', '/api/admin/questions', { type: 'stop', targetMs: 5550 });
  await a.call('POST', '/api/admin/questions', { type: 'rps', timeLimitSec: 25 });
  const before = (await a.call('GET', '/api/admin/quiz')).data;
  const exported = (await a.call('GET', '/api/admin/export')).data;
  assert.equal(exported.version, 1);
  assert.deepEqual(exported.quiz.questions.map((q) => [q.type, q.targetMs]), [[undefined, undefined], ['stop', 5550], ['rps', undefined]]);

  assert.equal((await a.call('DELETE', '/api/admin/data')).status, 204);
  const imported = await a.call('POST', '/api/admin/import', exported);
  assert.equal(imported.status, 200);
  assert.deepEqual(imported.data, before);
  assert.deepEqual((await a.call('GET', '/api/admin/export')).data, exported);

  // 손으로 고친 파일: 문구·보기·제한 시간이 달라도 targetMs에서 다시 만든다.
  const tampered = JSON.parse(JSON.stringify(exported));
  Object.assign(tampered.quiz.questions[1], {
    body: { text: '아무 문구', imageId: null }, timeLimitSec: 60, answerChoiceId: 'zzz',
    choices: [{ id: 'c1', text: '가', imageId: null }, { id: 'c2', text: '나', imageId: null }],
  });
  const fixed = await a.call('POST', '/api/admin/import', tampered);
  assert.equal(fixed.status, 200);
  assert.deepEqual(fixed.data, before);

  const invalid = [
    (q) => { q[1].type = 'dice'; },
    (q) => { q[1].targetMs = 500; },
    (q) => { q[2].timeLimitSec = 99; },
    (q) => { q[2].id = q[1].id; },
    (q) => { delete q[1].id; },
  ];
  for (const breakIt of invalid) {
    const file = JSON.parse(JSON.stringify(exported));
    breakIt(file.quiz.questions);
    assert.equal((await a.call('POST', '/api/admin/import', file)).status, 400);
  }
  assert.deepEqual((await a.call('GET', '/api/admin/quiz')).data, before);
});

test('호환: type 없는 옛 문제 데이터와 옛 내보내기 파일은 바뀌지 않고 읽힌다', async (t) => {
  const a = await admin(t);
  // 이 기능이 들어가기 전의 저장 형식(운영 DB의 기존 문제와 같은 모양)
  const old = sampleQuiz(3, 20);
  assert.ok(old.questions.every((q) => !('type' in q) && !('targetMs' in q)));
  const copy = JSON.parse(JSON.stringify(old));

  // 저장소에 그대로 있을 때: 조회·내보내기·게임 생성
  await a.store.saveQuiz(JSON.parse(JSON.stringify(old)));
  const listed = (await a.call('GET', '/api/admin/quiz')).data;
  assert.deepEqual(listed.questions.map((q) => Object.keys(q).sort()), old.questions.map(() => ['answerChoiceId', 'body', 'choices', 'id', 'timeLimitSec']));
  const exported = (await a.call('GET', '/api/admin/export')).data;
  assert.deepEqual(exported, { version: 1, quiz: copy, images: [] });
  assert.equal(a.game.create(await a.store.loadQuiz()).ok, true);
  assert.deepEqual(a.game.quiz.questions, copy.questions);
  a.game.end();

  // 옛 내보내기 파일 가져오기: 정리 결과가 입력과 같다(필드가 붙거나 빠지지 않는다).
  assert.deepEqual(normalizeImportedQuiz(JSON.parse(JSON.stringify(old)), new Set()), copy);
  const imported = await a.call('POST', '/api/admin/import', { version: 1, quiz: old, images: [] });
  assert.equal(imported.status, 200);
  assert.deepEqual(await a.store.loadQuiz(), copy);
  assert.deepEqual(imported.data, listed);

  // 옛 형식의 문제를 어드민에서 수정해도 type이 붙지 않는다.
  const q0 = old.questions[0];
  const edited = normalizeQuestionInput({ body: { text: '고침' }, choices: q0.choices, answerChoiceId: q0.answerChoiceId, timeLimitSec: 20 }, q0, new Set());
  assert.deepEqual(Object.keys(edited).sort(), ['answerChoiceId', 'body', 'choices', 'id', 'timeLimitSec']);
  assert.deepEqual(edited.choices, q0.choices);
});
