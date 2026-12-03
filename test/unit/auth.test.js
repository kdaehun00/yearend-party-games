'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAuth, parseCookies, COOKIE_NAME, SESSION_TTL_MS } = require('../../server/auth');
const { resolveSecrets } = require('../../server/app');

const quiet = { warn() {}, log() {}, error() {} };

test('비밀번호 비교', () => {
  const auth = createAuth({ password: 'test-pass', secret: 's' });
  assert.equal(auth.checkPassword('test-pass'), true);
  assert.equal(auth.checkPassword('test-pas'), false);
  assert.equal(auth.checkPassword('test-pass '), false);
  assert.equal(auth.checkPassword(''), false);
  assert.equal(auth.checkPassword(undefined), false);
  assert.equal(auth.checkPassword({ length: 9 }), false);
});

test('쿠키 토큰: 서명 검증, 변조·만료·다른 비밀키 거부', () => {
  let t = 1000;
  const auth = createAuth({ password: 'p', secret: 'secret-a', now: () => t });
  const token = auth.issueToken();
  assert.equal(auth.verifyToken(token), true);
  assert.equal(auth.verifyCookieHeader(`a=b; ${COOKIE_NAME}=${token}; c=d`), true);
  assert.equal(auth.verifyCookieHeader(undefined), false);
  assert.equal(auth.verifyCookieHeader(`${COOKIE_NAME}=`), false);

  // 만료 시각을 늘려 변조
  const [exp, nonce, sig] = token.split('.');
  assert.equal(auth.verifyToken(`${Number(exp) + 1}.${nonce}.${sig}`), false);
  assert.equal(auth.verifyToken(`${exp}.${nonce}.${sig.slice(0, -1)}x`), false);
  assert.equal(auth.verifyToken('garbage'), false);
  assert.equal(auth.verifyToken(null), false);

  const other = createAuth({ password: 'p', secret: 'secret-b', now: () => t });
  assert.equal(other.verifyToken(token), false);

  t += SESSION_TTL_MS - 1;
  assert.equal(auth.verifyToken(token), true);
  t += 1;
  assert.equal(auth.verifyToken(token), false);
});

test('쿠키 파싱', () => {
  assert.deepEqual(parseCookies('a=1; b=x=y;  c = 3 '), { a: '1', b: 'x=y', c: '3' });
  assert.deepEqual(parseCookies(undefined), {});
  // 같은 이름이 두 번 오면 첫 값을 쓴다.
  assert.deepEqual(parseCookies('a=1; a=2'), { a: '1' });
});

function fakeRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    set(k, v) { this.headers[k] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    end() { return this; },
  };
}

test('로그인: 성공 시 204와 쿠키 속성, 운영에서는 Secure', () => {
  for (const production of [false, true]) {
    const auth = createAuth({ password: 'p', secret: 's', production });
    const res = fakeRes();
    auth.loginHandler({ ip: '1.1.1.1', body: { password: 'p' } }, res);
    assert.equal(res.statusCode, 204);
    const cookie = res.headers['Set-Cookie'];
    assert.match(cookie, new RegExp(`^${COOKIE_NAME}=`));
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Max-Age=43200/);
    assert.equal(/; Secure/.test(cookie), production);
    assert.equal(auth.verifyCookieHeader(cookie.split(';')[0]), true);
  }
});

test('로그인 시도 제한: IP당 1분에 10회 실패하면 429, 1분 뒤 풀린다', () => {
  let t = 0;
  const auth = createAuth({ password: 'p', secret: 's', now: () => t });
  const attempt = (ip, password) => {
    const res = fakeRes();
    auth.loginHandler({ ip, body: { password } }, res);
    return res;
  };
  for (let i = 0; i < 10; i++) {
    const res = attempt('9.9.9.9', 'wrong');
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, 'UNAUTHORIZED');
  }
  // 한도를 넘으면 맞는 비밀번호여도 막는다.
  const limited = attempt('9.9.9.9', 'p');
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.body.error, 'RATE_LIMITED');
  // 다른 IP는 영향 없다.
  assert.equal(attempt('8.8.8.8', 'p').statusCode, 204);
  t += 60_001;
  assert.equal(attempt('9.9.9.9', 'p').statusCode, 204);
});

test('requireAdmin: 쿠키 없으면 401 UNAUTHORIZED', () => {
  const auth = createAuth({ password: 'p', secret: 's' });
  const res = fakeRes();
  let passed = false;
  auth.requireAdmin({ headers: {} }, res, () => { passed = true; });
  assert.equal(passed, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.error, 'UNAUTHORIZED');
  auth.requireAdmin({ headers: { cookie: `${COOKIE_NAME}=${auth.issueToken()}` } }, fakeRes(), () => { passed = true; });
  assert.equal(passed, true);
});

test('운영에서 ADMIN_PASSWORD가 없으면 기동을 거부한다', () => {
  assert.throws(() => resolveSecrets({ NODE_ENV: 'production', SESSION_SECRET: 'x' }, quiet), /ADMIN_PASSWORD/);
  assert.throws(() => resolveSecrets({ NODE_ENV: 'production', ADMIN_PASSWORD: '' }, quiet), /ADMIN_PASSWORD/);
  const ok = resolveSecrets({ NODE_ENV: 'production', ADMIN_PASSWORD: 'p', SESSION_SECRET: 'x' }, quiet);
  assert.deepEqual(ok, { production: true, password: 'p', secret: 'x' });
  // 개발에서는 임시 값을 만들어 뜬다.
  const dev = resolveSecrets({}, quiet);
  assert.equal(dev.production, false);
  assert.ok(dev.password.length >= 12);
  assert.ok(dev.secret.length >= 32);
});
