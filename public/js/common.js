// 세 화면(참가자·진행자·어드민) 공통 유틸.
// 사용자 입력은 전부 textContent / DOM 속성으로만 넣는다. innerHTML 은 쓰지 않는다.
import { decide } from './version.js';

export const params = new URLSearchParams(location.search);
/** `?mock=<phase>` 가 있으면 서버 없이 가짜 state / API 로 동작한다. */
export const MOCK = params.get('mock');
/** `?preview=1` 이 있으면 실제 소켓 대신 미리보기 소켓으로 등록된 문제를 넘겨 본다(어드민 전용). */
export const PREVIEW = params.has('preview');
export const LABELS = ['A', 'B', 'C', 'D'];

export const $ = (sel, root = document) => root.querySelector(sel);

/** DOM 생성 헬퍼. 문자열 자식은 텍스트 노드로만 들어간다. */
export function h(tag, attrs, ...kids) {
  const node = document.createElement(tag);
  let value;
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k === 'value') value = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (typeof v !== 'string' && k in node) node[k] = v;
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  if (value !== undefined) node.value = value;
  return node;
}

/** 같은 출처 경로(또는 mock/미리보기용 blob·data)만 이미지 주소로 허용한다. */
export function safeImg(url) {
  if (typeof url !== 'string' || !url) return null;
  if (/^\/(?!\/)/.test(url) || url.startsWith('blob:') || url.startsWith('data:image/')) return url;
  try {
    if (new URL(url).origin === location.origin) return url;
  } catch { /* 잘못된 주소는 버린다 */ }
  return null;
}

/**
 * 이미지 요소. 불러오지 못하면(삭제된 이미지의 404 등) 깨진 그림 대신 같은 자리에 안내 칸을 둔다.
 * 안내 칸은 원래 클래스를 그대로 가져가 자리 크기가 유지된다.
 */
export function imgEl(url, cls, alt = '') {
  const src = safeImg(url);
  if (!src) return null;
  const img = h('img', { class: cls, src, alt, draggable: false });
  img.addEventListener('error', () => {
    img.replaceWith(h('span', {
      class: `${cls || ''} img-missing`.trim(),
      role: 'img',
      'aria-label': `${alt || '이미지'} (불러오지 못함)`,
      text: '이미지를 불러오지 못했어요',
    }));
  }, { once: true });
  return img;
}

export function preloadImages(urls) {
  for (const u of Array.isArray(urls) ? urls : []) {
    const src = safeImg(u);
    if (src) new Image().src = src;
  }
}

export const fmt = (n) => (Number.isFinite(Number(n)) ? Number(n).toLocaleString('ko-KR') : '0');

/* ---------- HTTP ---------- */

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export const loadMock = () => import('./mock.js');
export const loadPreview = () => import('./preview.js');

export async function api(method, path, body) {
  if (MOCK) return (await loadMock()).mockApi(method, path, body);
  const init = { method, credentials: 'same-origin', headers: {} };
  if (body instanceof Blob) {
    init.body = body;
    init.headers['Content-Type'] = body.type;
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['Content-Type'] = 'application/json';
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(0, 'NETWORK', '서버에 연결할 수 없습니다.');
  }
  if (res.status === 204) return null;
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch { /* JSON 이 아닌 응답 */ }
  if (!res.ok) throw new ApiError(res.status, data?.error || `HTTP_${res.status}`, data?.message || '');
  return data;
}

const API_ERRORS = {
  UNAUTHORIZED: '로그인이 필요합니다.',
  NETWORK: '서버에 연결할 수 없습니다.',
  HTTP_413: '파일이 너무 큽니다.',
  HTTP_429: '시도가 너무 많습니다. 1분 뒤 다시 시도해 주세요.',
};

export function errText(e) {
  if (!(e instanceof ApiError) && e?.name !== 'ApiError') return e?.message || '알 수 없는 오류입니다.';
  return API_ERRORS[e.code] || (e.message && e.message !== e.code ? e.message : `오류가 발생했습니다. (${e.code})`);
}

/** 진행자·어드민 공용 로그인 폼. */
export function loginView({ heading, onSuccess }) {
  const pw = h('input', {
    type: 'password', autocomplete: 'current-password', required: true,
    placeholder: '비밀번호', 'aria-label': '비밀번호',
  });
  const msg = h('p', { class: 'form-msg', role: 'alert' });
  const btn = h('button', { class: 'btn primary', type: 'submit', text: '로그인' });
  const form = h('form', {
    class: 'card login-card',
    onsubmit: async (e) => {
      e.preventDefault();
      if (btn.disabled) return;
      btn.disabled = true;
      msg.textContent = '';
      try {
        await api('POST', '/api/admin/login', { password: pw.value });
        onSuccess();
      } catch (err) {
        if (err.status === 401) msg.textContent = '비밀번호가 올바르지 않습니다.';
        else if (err.status === 429) msg.textContent = API_ERRORS.HTTP_429;
        else msg.textContent = errText(err);
        btn.disabled = false;
        pw.select();
      }
    },
  }, h('h1', { text: heading }), h('p', { class: 'muted', text: '관리자 비밀번호를 입력하세요.' }), pw, btn, msg);
  queueMicrotask(() => pw.focus());
  return h('div', { class: 'login-wrap' }, form);
}

/* ---------- Socket.IO ---------- */

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`${src} 를 불러오지 못했습니다.`));
    document.head.append(s);
  });
}

/** role: 'player' | 'host'. 미리보기·mock 이면 가짜 소켓을 돌려준다. */
export async function openSocket(role) {
  if (PREVIEW) return (await loadPreview()).createPreviewSocket(role);
  if (MOCK) return (await loadMock()).createMockSocket(role);
  if (!window.io) await loadScript('/socket.io/socket.io.js');
  const socket = window.io({ auth: { role } });
  watchVersion(socket);
  return socket;
}

/* ---------- 화면 버전 감시 ---------- */

// 배포로 서버가 다시 뜨면 열려 있던 탭은 옛 화면 코드로 새 서버에 다시 붙는다.
// 서버의 화면 버전(GET /version)이 이 탭이 처음 받은 값과 달라지면 한 번만 새로고침한다.
// 실제 소켓 경로에서만 쓴다(미리보기·mock 은 여기까지 오지 않는다).
const VERSION_KEY = 'yp.reloadedFor'; // 이 탭이 새로고침한 버전(sessionStorage). 같은 버전으로 되풀이하지 않게 한다
let baseVersion = null;
let versionQueue = Promise.resolve();

/** 받지 못했으면 null(404·네트워크 오류·모르는 응답 모양). 옛 서버에는 이 경로가 없을 수 있다. */
async function fetchVersion() {
  try {
    const res = await fetch('/version', { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) return null;
    const v = (await res.json())?.version;
    // 'none' 은 서버가 버전을 계산하지 못했다는 뜻이다. 비교 대상으로 쓰지 않는다.
    return typeof v === 'string' && v && v !== 'none' ? v : null;
  } catch {
    return null;
  }
}

async function checkVersion() {
  const current = await fetchVersion();
  if (!current) return;
  if (!baseVersion) {
    baseVersion = current;
    return;
  }
  if (current === baseVersion) return;
  let reloadedFor = null;
  let canRemember = true;
  try {
    reloadedFor = sessionStorage.getItem(VERSION_KEY);
  } catch {
    canRemember = false;
  }
  let action = decide(baseVersion, current, reloadedFor, canRemember);
  if (action === 'reload') {
    try {
      sessionStorage.setItem(VERSION_KEY, current);
    } catch {
      action = 'warn'; // 기록하지 못하면 되풀이될 수 있으므로 새로고침하지 않는다
    }
  }
  if (action === 'reload') location.reload();
  else if (action === 'warn') setBanner('화면이 최신이 아닙니다. 새로고침해 주세요.');
}

function watchVersion(socket) {
  const check = () => {
    versionQueue = versionQueue.then(checkVersion).catch(() => {});
  };
  check(); // 기준 버전
  socket.on('connect', check); // 재연결 포함
}

/**
 * 소켓 이벤트 처리기를 감싼다. 처리 중 예외가 나면 console.error 로 남기고 삼킨다.
 * 한 이벤트의 처리 실패가 소켓 라이브러리 쪽으로 올라가지 않게 하고, 어느 이벤트에서 났는지 기록을 남긴다.
 */
export function guarded(label, fn) {
  return (...args) => {
    try {
      return fn(...args);
    } catch (err) {
      console.error(`[${label}] 이벤트 처리 중 오류:`, err);
      return undefined;
    }
  };
}

/**
 * 화면을 다시 그릴 필요가 있는지 가리는 state 지문.
 * 남은 시간·참가자 수·답변 진행처럼 숫자만 고치면 되는 값은 뺀다.
 */
export function stateSignature(s) {
  try {
    // autoNextMs(정답 공개 뒤 자동 전환까지 남은 시간)는 있고 없음만 본다. 값은 보낼 때마다 줄어든다.
    return JSON.stringify(s, (k, v) => (k === 'remainingMs' || k === 'playerCount' || k === 'progress' ? undefined : k === 'autoNextMs' ? true : v));
  } catch {
    return String(Math.random()); // 직렬화할 수 없으면 항상 다시 그린다
  }
}

/** ack 를 Promise 로. 응답이 없으면 `{ok:false, error:'TIMEOUT'}`. */
export function emitAck(socket, event, payload, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(res && typeof res === 'object' ? res : { ok: false, error: 'BAD_ACK' });
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'TIMEOUT' }), timeoutMs);
    socket.emit(event, payload, finish);
  });
}

/* ---------- 타이머 ---------- */

/**
 * performance.now() 기준 마감 시각까지 매 프레임 onTick(남은 ms).
 * state 수신 시각 + remainingMs 로 마감을 잡으므로 단말 시계와 무관하다.
 */
export function countdownTo(deadline, onTick, onDone) {
  let raf = 0;
  let stopped = false;
  const loop = () => {
    if (stopped) return;
    const left = Math.max(0, deadline - performance.now());
    onTick(left);
    if (left <= 0) {
      onDone?.();
      return;
    }
    raf = requestAnimationFrame(loop);
  };
  loop();
  return () => {
    stopped = true;
    cancelAnimationFrame(raf);
  };
}

/* ---------- 배너·토스트 ---------- */

let bannerEl = null;
export function setBanner(text) {
  if (!text) {
    bannerEl?.remove();
    bannerEl = null;
    return;
  }
  if (!bannerEl) {
    bannerEl = h('div', { class: 'banner', role: 'status' });
    document.body.append(bannerEl);
  }
  bannerEl.textContent = text;
}

let toastEl = null;
let toastTimer = 0;
export function toast(text, ms = 2600) {
  toastEl?.remove();
  clearTimeout(toastTimer);
  toastEl = h('div', { class: 'toast', role: 'status', text });
  document.body.append(toastEl);
  toastTimer = setTimeout(() => toastEl?.remove(), ms);
}

/* ---------- 색종이 ---------- */

let confettiStop = null;
export function confetti(durationMs = 6000) {
  confettiStop?.();
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const canvas = h('canvas', { class: 'confetti-canvas', 'aria-hidden': 'true' });
  document.body.append(canvas);
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    canvas.remove();
    return;
  }
  const colors = ['#f2c35b', '#fff6e0', '#e2604f', '#4fb38a', '#8f96ff'];
  let w = 0;
  let hgt = 0;
  const resize = () => {
    w = canvas.width = innerWidth;
    hgt = canvas.height = innerHeight;
  };
  resize();
  addEventListener('resize', resize);
  const unit = Math.max(6, Math.min(w, hgt) / 90);
  const pieces = Array.from({ length: 180 }, () => ({
    x: Math.random() * w,
    y: -Math.random() * hgt,
    vx: (Math.random() - 0.5) * 2,
    vy: 2 + Math.random() * 4,
    size: unit * (0.6 + Math.random()),
    rot: Math.random() * Math.PI,
    vr: (Math.random() - 0.5) * 0.3,
    color: colors[Math.floor(Math.random() * colors.length)],
  }));
  const start = performance.now();
  let raf = 0;
  const frame = (now) => {
    const t = now - start;
    ctx.clearRect(0, 0, w, hgt);
    ctx.globalAlpha = t > durationMs - 1000 ? Math.max(0, (durationMs - t) / 1000) : 1;
    for (const p of pieces) {
      p.x += p.vx;
      p.y += p.vy;
      p.rot += p.vr;
      if (p.y > hgt + 20) {
        p.y = -20;
        p.x = Math.random() * w;
      }
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
      ctx.restore();
    }
    if (t < durationMs) raf = requestAnimationFrame(frame);
    else stop();
  };
  const stop = () => {
    cancelAnimationFrame(raf);
    removeEventListener('resize', resize);
    canvas.remove();
    if (confettiStop === stop) confettiStop = null;
  };
  confettiStop = stop;
  raf = requestAnimationFrame(frame);
}

/* ---------- 효과음 (WebAudio 합성음만, 음원 파일 없음) ---------- */

const SFX_KEY = 'yp.sfx';
let audioCtx = null;

function tone(freq, startSec, durSec, type = 'triangle', gain = 0.12) {
  const t0 = audioCtx.currentTime + startSec;
  const osc = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(gain, t0 + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + durSec);
  osc.connect(g).connect(audioCtx.destination);
  osc.start(t0);
  osc.stop(t0 + durSec + 0.05);
}

export const sfx = {
  get enabled() {
    try {
      return localStorage.getItem(SFX_KEY) !== 'off';
    } catch {
      return true;
    }
  },
  set enabled(on) {
    try {
      localStorage.setItem(SFX_KEY, on ? 'on' : 'off');
    } catch { /* 저장 불가 환경 */ }
  },
  play(name) {
    // 미리보기에서는 소리를 내지 않는다(빠르게 넘겨 볼 때 시끄럽다).
    if (PREVIEW || !this.enabled) return;
    try {
      audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const seq = {
        tick: [[660, 0, 0.12]],
        go: [[880, 0, 0.25]],
        reveal: [[523, 0, 0.18], [784, 0.12, 0.3]],
        step: [[392, 0, 0.15], [523, 0.13, 0.15], [659, 0.26, 0.35]],
        fanfare: [[523, 0, 0.18], [659, 0.16, 0.18], [784, 0.32, 0.18], [1047, 0.48, 0.7], [784, 0.48, 0.7]],
      }[name];
      for (const [f, s, d] of seq || []) tone(f, s, d);
    } catch { /* 오디오를 못 쓰는 환경에서는 조용히 넘어간다 */ }
  },
};

/** mock 모드에서 화면 아래 phase 이동 막대를 붙인다. 미리보기면 그 대신 문제 이동 막대를 붙인다. */
export async function mountMock(role) {
  if (PREVIEW && role !== 'admin') return void (await loadPreview()).mountPreviewBar(role);
  if (!MOCK) return;
  (await loadMock()).mountMockBar(role);
}
