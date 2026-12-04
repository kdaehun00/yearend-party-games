'use strict';

// E2E 공용 도구. 실제 문제·사진·비밀번호는 쓰지 않는다.
// 데이터는 전부 코드로 만든 가짜이고 임시 폴더(os.tmpdir)에만 저장하며 테스트가 끝나면 지운다.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { io: connect } = require('socket.io-client');

const ROOT = path.join(__dirname, '..', '..');
// 실행할 때마다 새로 만드는 값이라 레포에 남지 않는다.
const PASSWORD = `e2e-${crypto.randomBytes(9).toString('base64url')}`;
const SECRET = crypto.randomBytes(24).toString('base64url');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tmpDir(t, prefix = 'ypg-e2e-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (t) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function makeLogin(base) {
  return async function login(password = PASSWORD, headers = {}) {
    const res = await fetch(`${base}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ password }),
    });
    const setCookie = res.headers.get('set-cookie');
    return { res, status: res.status, cookie: setCookie ? setCookie.split(';')[0] : null };
  };
}

/** 앱을 같은 프로세스에서 임시 포트·임시 DATA_DIR(파일 Store)로 띄운다. intro만 짧게 줄이고, 정답 공개 뒤 자동 전환은 기본으로 끈다. */
async function startInProcess(t, { introMs = 40, revealAutoMs = 0, dataDir, env = {} } = {}) {
  const { createApp } = require('../../server/app');
  const { createFileStore } = require('../../server/store/file');
  const dir = dataDir || tmpDir(t);
  const lines = [];
  const capture = (level) => (...args) => lines.push(`[${level}] ${args.map((a) => (a instanceof Error ? a.stack : String(a))).join(' ')}`);
  const log = { log: capture('log'), warn: capture('warn'), error: capture('error') };
  const store = createFileStore(dir);
  await store.init();
  const server = createApp({
    store,
    introMs,
    revealAutoMs,
    log,
    env: { ADMIN_PASSWORD: PASSWORD, SESSION_SECRET: SECRET, ...env },
  });
  const port = await server.start(0, '127.0.0.1');
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await server.close(); } };
  t.after(close);
  const base = `http://127.0.0.1:${port}`;
  return { ...server, store, dataDir: dir, base, port, login: makeLogin(base), logs: () => lines.join('\n'), close };
}

/** 실제 서버 프로세스(node server/index.js)를 임시 포트·임시 DATA_DIR로 띄운다. 정답 공개 뒤 자동 전환은 기본으로 끈다(env로 덮어쓸 수 있다). */
async function startProcess(t, { dataDir, port, env = {} } = {}) {
  const dir = dataDir || tmpDir(t);
  const usePort = port || await freePort();
  const childEnv = { ...process.env };
  for (const key of ['DATABASE_URL', 'NODE_ENV', 'PUBLIC_ORIGIN', 'CSP', 'PGSSL', 'PGSSL_CA', 'ALLOW_FILE_STORE', 'NODE_TEST_CONTEXT']) delete childEnv[key];
  Object.assign(childEnv, {
    PORT: String(usePort), DATA_DIR: dir, ADMIN_PASSWORD: PASSWORD, SESSION_SECRET: SECRET, REVEAL_AUTO_MS: '0',
  }, env);
  const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`서버 기동 시간 초과:\n${output}`)), 15000);
    const onData = (chunk) => {
      output += chunk.toString('utf8');
      if (output.includes('에서 실행 중')) { clearTimeout(timer); resolve(); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    exited.then((e) => { clearTimeout(timer); reject(new Error(`서버가 기동 중 종료됨 (${JSON.stringify(e)}):\n${output}`)); });
  });
  const stop = async (signal = 'SIGTERM') => {
    if (child.exitCode == null && child.signalCode == null) child.kill(signal);
    return exited;
  };
  if (t) t.after(() => stop('SIGKILL'));
  const base = `http://127.0.0.1:${usePort}`;
  return { child, base, port: usePort, dataDir: dir, login: makeLogin(base), logs: () => output, stop, exited };
}

/** 소켓 클라이언트. 받은 모든 이벤트를 수신 시각과 함께 기록한다. */
function client(t, server, { role = 'player', cookie, transports = ['websocket'], auth } = {}) {
  const socket = connect(server.base, {
    auth: auth === undefined ? { role } : auth,
    transports,
    reconnection: false,
    extraHeaders: cookie ? { Cookie: cookie } : undefined,
  });
  if (t) t.after(() => socket.close());
  const log = [];
  const states = [];
  const waiters = [];
  socket.onAny((event, payload) => {
    const at = performance.now();
    log.push({ event, payload, at });
    if (event !== 'state') return;
    payload.__at = at;
    Object.defineProperty(payload, '__at', { enumerable: false });
    states.push(payload);
    for (const w of [...waiters]) {
      if (w.test(payload)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(payload); }
    }
  });
  const api = {
    socket,
    log,
    states,
    role,
    last: () => states[states.length - 1],
    emit: (event, payload, ms = 3000) => socket.timeout(ms).emitWithAck(event, payload),
    connected: () => new Promise((resolve, reject) => {
      if (socket.connected) return resolve();
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    }),
    /** 조건에 맞는 state가 마지막으로 와 있거나 올 때까지 기다린다. */
    waitState: (testFn, ms = 5000) => {
      const lastState = states[states.length - 1];
      if (lastState && testFn(lastState)) return Promise.resolve(lastState);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`state 대기 시간 초과 ${ms}ms (마지막: ${JSON.stringify(states[states.length - 1])})`)), ms);
        waiters.push({ test: testFn, resolve: (s) => { clearTimeout(timer); resolve(s); } });
      });
    },
    waitEvent: (event, ms = 3000) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${event} 대기 시간 초과`)), ms);
      socket.once(event, (payload) => { clearTimeout(timer); resolve(payload); });
    }),
    closed: () => new Promise((resolve) => {
      if (socket.disconnected) return resolve();
      socket.once('disconnect', resolve);
    }),
  };
  return api;
}

const phase = (name, index) => (s) => s.phase === name && (index === undefined || s.questionIndex === index);

/** 쿠키를 붙이는 어드민 API 호출 도구. */
function adminApi(base, cookie) {
  return async function call(method, url, body, headers = {}) {
    const init = { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers } };
    if (Buffer.isBuffer(body) || typeof body === 'string') {
      init.body = body;
    } else if (body !== undefined) {
      init.headers['Content-Type'] = init.headers['Content-Type'] || 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(base + url, init);
    const buf = Buffer.from(await res.arrayBuffer());
    let data = null;
    try { data = JSON.parse(buf.toString('utf8')); } catch { /* JSON이 아님 */ }
    return { status: res.status, headers: res.headers, data, buf, text: buf.toString('utf8') };
  };
}

// 형식별 매직 바이트로 시작하는 가짜 이미지 바이트(실제 그림이 아니다).
function fakeImage(kind = 'png', size = 64, fill = 7) {
  const heads = {
    png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    jpeg: [0xff, 0xd8, 0xff, 0xe0],
    gif: [...Buffer.from('GIF89a')],
    webp: [...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WEBP')],
  };
  const buf = Buffer.alloc(size, fill);
  Buffer.from(heads[kind]).copy(buf);
  return buf;
}

/** 어드민 API로 문제를 등록한다. specs: [{ text, choices: n, answerIndex, timeLimitSec, bodyImageId, choiceImageIds }] */
async function seedQuiz(base, cookie, specs, title = 'E2E 퀴즈') {
  const call = adminApi(base, cookie);
  const t = await call('PUT', '/api/admin/quiz/title', { title });
  if (t.status !== 200) throw new Error(`제목 저장 실패: ${t.status} ${t.text}`);
  const questions = [];
  for (const [i, spec] of specs.entries()) {
    const n = spec.choices || 4;
    const res = await call('POST', '/api/admin/questions', {
      body: { text: spec.text == null ? `문제 ${i + 1}` : spec.text, imageId: spec.bodyImageId || null },
      choices: Array.from({ length: n }, (_, c) => ({
        text: `보기 ${i + 1}-${c + 1}`,
        imageId: (spec.choiceImageIds && spec.choiceImageIds[c]) || null,
      })),
      answerIndex: spec.answerIndex == null ? i % n : spec.answerIndex,
      timeLimitSec: spec.timeLimitSec || 5,
    });
    if (res.status !== 201) throw new Error(`문제 등록 실패: ${res.status} ${res.text}`);
    questions.push(res.data);
  }
  return questions;
}

/** 진행자 로그인 + 소켓 연결 + 게임 생성까지. */
async function openGame(t, server) {
  const { cookie } = await server.login();
  const host = client(t, server, { role: 'host', cookie });
  await host.connected();
  const created = await host.emit('host:create', {});
  if (!created.ok) throw new Error(`게임 생성 실패: ${JSON.stringify(created)}`);
  return { cookie, host, code: created.code };
}

async function joinPlayer(t, server, code, nickname, extra = {}) {
  const c = client(t, server);
  await c.connected();
  const ack = await c.emit('player:join', { code, nickname, ...extra });
  if (!ack.ok) throw new Error(`입장 실패(${nickname}): ${JSON.stringify(ack)}`);
  c.ack = ack;
  c.playerId = ack.playerId;
  c.token = ack.playerToken;
  c.nickname = ack.nickname;
  return c;
}

/** 점수 공식을 테스트 쪽에서 따로 구현한 것(server/scoring.js를 가져다 쓰지 않는다). */
function expectedScore(correct, elapsedMs, durationMs) {
  if (!correct) return 0;
  const e = Math.min(Math.max(elapsedMs, 0), durationMs);
  return Math.round(500 + 500 * (1 - e / durationMs));
}

/** 순위 규칙을 테스트 쪽에서 따로 구현한 것. */
function expectedOrder(rows) {
  return [...rows].sort((a, b) => (b.score - a.score)
    || (b.correctCount - a.correctCount)
    || (a.correctTimeMs - b.correctTimeMs)
    || (a.joinOrder - b.joinOrder));
}

/** 객체를 깊이 훑어 주어진 키 이름이 있으면 그 경로를 모두 돌려준다. */
function findKeys(value, names, at = '$', out = []) {
  if (!value || typeof value !== 'object') return out;
  for (const [k, v] of Object.entries(value)) {
    if (names.includes(k)) out.push(`${at}.${k}`);
    findKeys(v, names, `${at}.${k}`, out);
  }
  return out;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

module.exports = {
  ROOT, PASSWORD, SECRET, sleep, tmpDir, freePort, startInProcess, startProcess, client, phase,
  adminApi, fakeImage, seedQuiz, openGame, joinPlayer, expectedScore, expectedOrder, findKeys, mulberry32,
};
