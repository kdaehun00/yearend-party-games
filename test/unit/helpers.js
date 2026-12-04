'use strict';

// 단위 테스트 공용 도구. 실제 문제·사진은 쓰지 않고 전부 코드로 만든 가짜 데이터다.

/** 가짜 시계: advance(ms)로 시간을 흘리면 그 사이에 걸린 타이머가 순서대로 실행된다. */
class FakeClock {
  constructor(start = 1_000_000) {
    this.t = start;
    this.timers = [];
    this.seq = 0;
    this.now = () => this.t;
    this.setTimer = (fn, ms) => {
      const timer = { id: ++this.seq, at: this.t + ms, fn };
      this.timers.push(timer);
      return timer.id;
    };
    this.clearTimer = (id) => { this.timers = this.timers.filter((x) => x.id !== id); };
  }

  advance(ms) {
    const target = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = due.at;
      due.fn();
    }
    this.t = target;
  }
}

/** 문제 n개짜리 퀴즈. 정답은 항상 보기 a. */
function sampleQuiz(n = 2, timeLimitSec = 10) {
  return {
    title: '테스트 퀴즈',
    questions: Array.from({ length: n }, (_, i) => ({
      id: `q${i}`,
      body: { text: `문제 ${i}`, imageId: null },
      choices: [
        { id: `q${i}a`, text: '가', imageId: null },
        { id: `q${i}b`, text: '나', imageId: null },
        { id: `q${i}c`, text: '다', imageId: null },
      ],
      answerChoiceId: `q${i}a`,
      timeLimitSec,
    })),
  };
}

/** 저장 형식의 미니게임 항목(어드민이 만드는 것과 같은 모양). */
function stopItem(id = 'stop0', targetMs = 7770) {
  return {
    id,
    type: 'stop',
    targetMs,
    body: { text: `${(targetMs / 1000).toFixed(2)}초 멈추기`, imageId: null },
    choices: [],
    answerChoiceId: null,
    timeLimitSec: Math.ceil(targetMs / 1000) + 5,
  };
}

function rpsItem(id = 'rps0', timeLimitSec = 20) {
  return { id, type: 'rps', body: { text: '베팅 가위바위보', imageId: null }, choices: [], answerChoiceId: null, timeLimitSec };
}

// 형식별 매직 바이트로 시작하는 가짜 이미지 바이트(실제 그림이 아니다).
function fakeImage(kind = 'png', size = 64) {
  const heads = {
    png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    jpeg: [0xff, 0xd8, 0xff, 0xe0],
    gif: [...Buffer.from('GIF89a')],
    webp: [...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WEBP')],
  };
  const buf = Buffer.alloc(size, 7);
  Buffer.from(heads[kind]).copy(buf);
  return buf;
}

/** 객체를 깊이 훑어 주어진 키 이름이 하나라도 있으면 그 경로를 돌려준다. */
function findKey(value, names, path = '$') {
  if (!value || typeof value !== 'object') return null;
  for (const [k, v] of Object.entries(value)) {
    if (names.includes(k)) return `${path}.${k}`;
    const found = findKey(v, names, `${path}.${k}`);
    if (found) return found;
  }
  return null;
}

const TEST_PASSWORD = 'unit-test-only';

/** 메모리 Store로 실제 서버를 임의 포트에 띄운다. 테스트가 끝나면 닫는다. 정답 공개 뒤 자동 전환은 기본으로 꺼 둔다. */
async function startServer(t, { store, introMs = 30, revealAutoMs = 0, env = {} } = {}) {
  const { createApp } = require('../../server/app');
  const { createMemoryStore } = require('../../server/store');
  const quiet = { log() {}, warn() {}, error() {} };
  const usedStore = store || createMemoryStore();
  const server = createApp({
    store: usedStore,
    introMs,
    revealAutoMs, // 정답 공개 뒤 자동 전환은 기본으로 끈다(켜는 테스트만 값을 준다).
    log: quiet,
    env: { ADMIN_PASSWORD: TEST_PASSWORD, SESSION_SECRET: 'unit-test-secret', ...env },
  });
  const port = await server.start(0, '127.0.0.1');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${port}`;

  async function login(password = TEST_PASSWORD) {
    const res = await fetch(`${base}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    const setCookie = res.headers.get('set-cookie');
    return { res, cookie: setCookie ? setCookie.split(';')[0] : null, setCookie };
  }

  return { ...server, store: usedStore, base, port, login };
}

module.exports = { FakeClock, sampleQuiz, stopItem, rpsItem, fakeImage, findKey, startServer, TEST_PASSWORD };
