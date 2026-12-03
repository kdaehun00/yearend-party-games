'use strict';

// 어드민 로그인: 비밀번호 비교, HMAC 서명 쿠키, 로그인 시도 제한.

const crypto = require('node:crypto');

const COOKIE_NAME = 'admin_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 10;

function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    if (!name || name in out) continue;
    out[name] = part.slice(i + 1).trim();
  }
  return out;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

/**
 * options: { password, secret, production, now }
 *   password  ADMIN_PASSWORD
 *   secret    SESSION_SECRET
 */
function createAuth({ password, secret, production = false, now = Date.now }) {
  if (!password) throw new Error('ADMIN_PASSWORD가 필요합니다');
  if (!secret) throw new Error('SESSION_SECRET이 필요합니다');
  const passwordDigest = sha256(password);
  const attempts = new Map(); // ip -> 실패 시각 목록

  function checkPassword(input) {
    if (typeof input !== 'string') return false;
    // 길이가 달라도 비교 시간이 같도록 해시끼리 비교한다.
    return crypto.timingSafeEqual(sha256(input), passwordDigest);
  }

  function sign(payload) {
    return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  }

  function issueToken() {
    const payload = `${now() + SESSION_TTL_MS}.${crypto.randomBytes(9).toString('base64url')}`;
    return `${payload}.${sign(payload)}`;
  }

  function verifyToken(token) {
    if (typeof token !== 'string' || token.length > 200) return false;
    const i = token.lastIndexOf('.');
    if (i < 0) return false;
    const payload = token.slice(0, i);
    const given = Buffer.from(token.slice(i + 1));
    const expected = Buffer.from(sign(payload));
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return false;
    const exp = Number(payload.split('.')[0]);
    return Number.isFinite(exp) && exp > now();
  }

  function verifyCookieHeader(header) {
    return verifyToken(parseCookies(header)[COOKIE_NAME]);
  }

  function cookieAttributes(maxAgeSec) {
    const attrs = ['Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSec}`];
    if (production) attrs.push('Secure');
    return attrs.join('; ');
  }

  // 실패한 시도만 센다. 창(1분) 안에 RATE_MAX회 실패하면 그 뒤 시도는 비밀번호와 무관하게 429.
  function recentFailures(ip) {
    const cutoff = now() - RATE_WINDOW_MS;
    const list = (attempts.get(ip) || []).filter((t) => t > cutoff);
    if (list.length) attempts.set(ip, list); else attempts.delete(ip);
    return list;
  }
  function isLimited(ip) { return recentFailures(ip).length >= RATE_MAX; }
  function recordFailure(ip) {
    const list = recentFailures(ip);
    list.push(now());
    attempts.set(ip, list);
    if (attempts.size > 5000) { // 메모리 상한
      for (const key of attempts.keys()) { attempts.delete(key); if (attempts.size <= 2500) break; }
    }
  }

  function sendError(res, status, error, message) {
    res.status(status).json({ error, message });
  }

  function loginHandler(req, res) {
    const ip = req.ip || 'unknown';
    if (isLimited(ip)) {
      res.set('Retry-After', '60');
      return sendError(res, 429, 'RATE_LIMITED', '로그인 시도가 너무 많습니다. 1분 뒤에 다시 시도하세요.');
    }
    if (!checkPassword(req.body && req.body.password)) {
      recordFailure(ip);
      return sendError(res, 401, 'UNAUTHORIZED', '비밀번호가 올바르지 않습니다.');
    }
    res.set('Set-Cookie', `${COOKIE_NAME}=${issueToken()}; ${cookieAttributes(SESSION_TTL_MS / 1000)}`);
    res.status(204).end();
  }

  function logoutHandler(req, res) {
    res.set('Set-Cookie', `${COOKIE_NAME}=; ${cookieAttributes(0)}`);
    res.status(204).end();
  }

  function requireAdmin(req, res, next) {
    if (verifyCookieHeader(req.headers.cookie)) return next();
    sendError(res, 401, 'UNAUTHORIZED', '로그인이 필요합니다.');
  }

  return {
    checkPassword, issueToken, verifyToken, verifyCookieHeader,
    loginHandler, logoutHandler, requireAdmin,
    _isLimited: isLimited, _recordFailure: recordFailure,
  };
}

module.exports = { createAuth, parseCookies, COOKIE_NAME, SESSION_TTL_MS, RATE_MAX, RATE_WINDOW_MS };
