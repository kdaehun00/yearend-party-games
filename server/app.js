'use strict';

// Express + Socket.IO 조립. index.js(실행)와 테스트가 같이 쓴다.

const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const { Server } = require('socket.io');

const { createAuth } = require('./auth');
const { createAdminRouter, HttpError } = require('./admin');
const { Game } = require('./game');
const { attachSockets } = require('./sockets');
const { isValidImageId } = require('./store');
const { computeBuildVersion, NO_VERSION } = require('./version');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

// 화면(public/)은 같은 출처의 스크립트·스타일·소켓만 쓴다. 이미지는 미리보기용 data:/blob:까지 허용한다.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** 환경 변수에서 비밀 값을 읽는다. 운영에서 ADMIN_PASSWORD가 없으면 기동을 거부한다. */
function resolveSecrets(env, log = console) {
  const production = env.NODE_ENV === 'production';
  let password = env.ADMIN_PASSWORD;
  if (!password) {
    if (production) throw new Error('운영(NODE_ENV=production)에서는 ADMIN_PASSWORD 환경 변수가 반드시 필요합니다.');
    password = crypto.randomBytes(9).toString('base64url');
    log.warn(`[auth] ADMIN_PASSWORD가 없어 이번 실행에만 쓰는 임시 비밀번호를 만들었습니다: ${password}`);
  }
  let secret = env.SESSION_SECRET;
  if (!secret) {
    secret = crypto.randomBytes(32).toString('base64url');
    log.warn('[auth] SESSION_SECRET이 없어 임시 값을 씁니다. 재시작하면 로그인 세션이 모두 풀립니다.');
  }
  return { production, password, secret };
}

/** If-None-Match 헤더가 주어진 ETag와 맞는지(약한 비교, 목록과 * 지원). */
function matchesEtag(header, etag) {
  if (typeof header !== 'string' || !header) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((part) => part.trim().replace(/^W\//, '') === etag);
}

const REVEAL_AUTO_DEFAULT_MS = 2000;
const REVEAL_AUTO_MIN_MS = 500;
const REVEAL_AUTO_MAX_MS = 30000;

/**
 * 일반 문제의 정답 공개 뒤 순위표로 자동으로 넘어가기까지의 시간(ms).
 * createApp 옵션 > 환경 변수 REVEAL_AUTO_MS > 기본 2000. 0이면 끔, 그 밖에는 500~30000의 정수만 받는다.
 * 허용 범위 밖이면 기본값을 쓰고 경고를 남긴다.
 */
function resolveRevealAutoMs(option, env, log = console) {
  const fromOption = option !== undefined && option !== null;
  const raw = fromOption ? option : env.REVEAL_AUTO_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return REVEAL_AUTO_DEFAULT_MS;
  const value = typeof raw === 'number' ? raw : (/^\d+$/.test(String(raw).trim()) ? Number(String(raw).trim()) : NaN);
  if (Number.isInteger(value) && (value === 0 || (value >= REVEAL_AUTO_MIN_MS && value <= REVEAL_AUTO_MAX_MS))) return value;
  log.warn(`[game] ${fromOption ? 'revealAutoMs 옵션' : 'REVEAL_AUTO_MS'} 값(${JSON.stringify(raw)})이 허용 범위(0 또는 ${REVEAL_AUTO_MIN_MS}~${REVEAL_AUTO_MAX_MS}의 정수)가 아니어서 기본값 ${REVEAL_AUTO_DEFAULT_MS}ms를 씁니다.`);
  return REVEAL_AUTO_DEFAULT_MS;
}

function normalizeOrigin(value) {
  if (!value) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * options
 *   store      Store 구현(이미 init된 것)
 *   env        환경 변수 객체(기본 process.env)
 *   introMs    준비 카운트다운 길이. 테스트에서만 줄인다.
 *   revealAutoMs  정답 공개 뒤 순위표 자동 전환 시간(ms). 없으면 env REVEAL_AUTO_MS, 그것도 없으면 2000. 0이면 끔.
 *   publicDir  정적 파일 디렉터리(기본 ../public). 없어도 서버는 뜬다.
 */
function createApp({ store, env = process.env, introMs, revealAutoMs, publicDir = PUBLIC_DIR, log = console } = {}) {
  if (!store) throw new Error('store가 필요합니다');
  const { production, password, secret } = resolveSecrets(env, log);
  const publicOrigin = normalizeOrigin(env.PUBLIC_ORIGIN);

  const auth = createAuth({ password, secret, production });
  const game = new Game({ store, introMs, revealAutoMs: resolveRevealAutoMs(revealAutoMs, env, log), log });
  // CSP=off 로만 끌 수 있다(같은 출처 wss가 막히는 브라우저가 있을 때의 비상용).
  const cspEnabled = String(env.CSP || '').trim().toLowerCase() !== 'off';
  if (!cspEnabled) log.warn('[http] CSP=off: Content-Security-Policy 헤더를 보내지 않습니다.');
  // 화면 버전(public/ 내용 해시). 읽다가 실패해도 서버는 뜬다(이때는 자동 새로고침만 동작하지 않는다).
  let buildVersion = NO_VERSION;
  try {
    buildVersion = computeBuildVersion(publicDir);
  } catch (err) {
    log.warn(`[http] 화면 버전을 계산하지 못했습니다(/version은 '${NO_VERSION}'): ${err.message}`);
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer'); // 참가 코드·이미지 주소가 외부로 새지 않게
    res.set('X-Frame-Options', 'DENY');
    if (cspEnabled) res.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    next();
  });

  app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));

  // 열려 있는 화면이 배포로 화면 코드가 바뀌었는지 확인하는 용도. 값은 기동할 때 정해져 실행 중에는 바뀌지 않는다.
  app.get('/version', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ version: buildVersion });
  });

  app.get('/img/:id', async (req, res) => {
    const image = isValidImageId(req.params.id) ? await store.getImage(req.params.id) : null;
    if (!image) return res.status(404).json({ error: 'NOT_FOUND', message: '이미지를 찾을 수 없습니다.' });
    res.set('Content-Type', image.mime);
    res.set('X-Robots-Tag', 'noindex');
    // 이미지 내용은 id가 같으면 바뀌지 않으므로 id를 ETag로 쓴다.
    // no-cache라 브라우저는 쓸 때마다 재검증하고, 삭제된 뒤에는 위에서 404가 나간다.
    res.set('Cache-Control', 'private, no-cache');
    const etag = `"${req.params.id}"`;
    res.set('ETag', etag);
    if (matchesEtag(req.headers['if-none-match'], etag)) return res.status(304).end();
    return res.send(image.data);
  });

  app.use('/api', createAdminRouter({ store, auth, game, publicOrigin }));
  app.use('/api', (req, res) => res.status(404).json({ error: 'NOT_FOUND', message: '없는 API입니다.' }));

  // ---- 화면(정적 파일). public/은 프런트 담당이 만든다. 없으면 안내 문구로 404.
  const page = (file) => (req, res) => {
    const full = path.join(publicDir, file);
    if (!fs.existsSync(full)) {
      return res.status(404).type('text/plain').send(`화면 파일이 아직 없습니다: public/${file}`);
    }
    res.set('Cache-Control', 'no-cache');
    return res.sendFile(full);
  };
  app.get('/', page('index.html'));
  app.get('/host', page('host.html'));
  app.get('/admin', page('admin.html'));
  app.use(express.static(publicDir, {
    index: false,
    setHeaders: (res) => res.set('Cache-Control', 'no-cache'),
  }));
  app.use((req, res) => res.status(404).type('text/plain').send('Not Found'));

  // ---- 오류 형식 통일: { error: CODE, message }
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return res.end();
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.code, message: err.message });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'TOO_LARGE', message: '요청 본문이 너무 큽니다.' });
    }
    if (err && (err.type === 'entity.parse.failed' || err.type === 'encoding.unsupported' || err.type === 'charset.unsupported')) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: '요청 본문을 해석할 수 없습니다.' });
    }
    if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
      return res.status(err.status).json({ error: 'BAD_REQUEST', message: '잘못된 요청입니다.' });
    }
    log.error('[http] 처리 중 오류:', err);
    return res.status(500).json({ error: 'INTERNAL', message: '서버 오류가 발생했습니다.' });
  });

  const httpServer = http.createServer(app);
  const io = new Server(httpServer, {
    maxHttpBufferSize: 16 * 1024, // 참가자 메시지는 아주 작다
    serveClient: true,
  });
  attachSockets(io, { game, auth, store, publicOrigin });

  async function start(port = 0, host) {
    if (await game.restoreFromStore()) {
      log.log(`[game] 저장된 게임을 복구했습니다 (단계: ${game.phase}, 참가자 ${game.players.size}명)`);
    }
    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(port, host, resolve);
    });
    return httpServer.address().port;
  }

  async function close() {
    game.stop();
    await game.flush();
    await new Promise((resolve) => io.close(() => resolve()));
    if (httpServer.listening) await new Promise((resolve) => httpServer.close(() => resolve()));
  }

  return { app, httpServer, io, game, auth, start, close };
}

module.exports = { createApp, resolveSecrets, resolveRevealAutoMs, CONTENT_SECURITY_POLICY };
