// `?mock=<phase>` 전용. 서버 없이 계약(state 스냅샷, 어드민 API)을 흉내 낸다.
// 실제 문제·사진은 넣지 않는다. 이미지는 즉석에서 만든 data URI 자리표시자다.
import { params, ApiError, h } from './common.js';

const MOCK = params.get('mock') || '';
const CODE = '1234';
const FAST = params.has('fast'); // 문제 시간을 2초로 줄여 전체 흐름을 빨리 돌려 본다

function svgData(label, hue) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="420">`
    + `<rect width="100%" height="100%" fill="hsl(${hue} 40% 30%)"/>`
    + `<circle cx="520" cy="90" r="46" fill="hsl(${hue} 60% 62%)"/>`
    + `<text x="50%" y="56%" font-size="54" fill="#fff6e0" text-anchor="middle" font-family="sans-serif">${label}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const MOCK_IMAGES = {
  mockBody: svgData('본문 이미지 (예시)', 230),
  mockA: svgData('보기 A 이미지', 20),
  mockB: svgData('보기 B 이미지', 150),
  mockC: svgData('보기 C 이미지', 280),
};

const QUIZ = {
  title: '송년회 스피드 퀴즈 (예시)',
  questions: [
    {
      id: 'q1',
      body: { text: '(예시) 글자만 있는 문제입니다. 다음 중 정답으로 지정된 보기는?', imageId: null },
      choices: [
        { id: 'q1a', text: '첫 번째 보기', imageId: null },
        { id: 'q1b', text: '두 번째 보기 (정답)', imageId: null },
        { id: 'q1c', text: '세 번째 보기는 글자가 조금 더 긴 경우입니다', imageId: null },
        { id: 'q1d', text: '네 번째 보기', imageId: null },
      ],
      answerChoiceId: 'q1b',
      timeLimitSec: 20,
    },
    {
      id: 'q2',
      body: { text: '(예시) 본문에 이미지가 있는 문제입니다.', imageId: 'mockBody' },
      choices: [
        { id: 'q2a', text: '그렇다 (정답)', imageId: null },
        { id: 'q2b', text: '아니다', imageId: null },
      ],
      answerChoiceId: 'q2a',
      timeLimitSec: 10,
    },
    {
      id: 'q3',
      body: { text: '(예시) 보기가 이미지인 문제입니다.', imageId: null },
      choices: [
        { id: 'q3a', text: '', imageId: 'mockA' },
        { id: 'q3b', text: '글자와 함께', imageId: 'mockB' },
        { id: 'q3c', text: '', imageId: 'mockC' },
      ],
      answerChoiceId: 'q3c',
      timeLimitSec: 15,
    },
  ],
};

const urlOf = (imageId) => (imageId ? MOCK_IMAGES[imageId] || null : null);

/* ---------- 가짜 참가자 ---------- */

const NAMES = ['루돌프', '눈사람', '<b>태그</b>&amp;', '트리장식', '군고구마', '열두글자닉네임테스트용임', '핫초코', '귤한박스',
  '털장갑', '목도리', '벽난로', '캐럴', '종소리', '눈꽃', '썰매', '호두까기', '진저쿠키', '겨울밤', '샴페인', '붕어빵'];

function makePlayers(n) {
  let seed = 7;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const list = Array.from({ length: n }, (_, i) => {
    const correct = rand() > 0.35;
    return {
      playerId: `p${i + 1}`,
      nickname: NAMES[i % NAMES.length] + (i >= NAMES.length ? Math.floor(i / NAMES.length) + 1 : ''),
      connected: i % 9 !== 8,
      score: Math.round(rand() * 4200) + 300,
      gained: correct ? 500 + Math.round(rand() * 500) : 0,
      rankDelta: Math.round((rand() - 0.5) * 8),
      correctCount: 1 + Math.floor(rand() * 5),
      correctTimeMs: 4000 + Math.round(rand() * 30000),
    };
  });
  list.sort((a, b) => b.score - a.score);
  list.forEach((p, i) => {
    p.rank = i + 1;
  });
  return list;
}

/* ---------- 가짜 소켓 ---------- */

function parsePhase(raw) {
  const out = { phase: raw, step: 0, answered: false, variant: '' };
  const podium = /^podium(\d)?$/.exec(raw);
  if (podium) {
    out.phase = 'podium';
    out.step = Math.min(3, Number(podium[1] || 0));
  } else if (raw === 'answered') {
    out.phase = 'open';
    out.answered = true;
  } else if (raw === 'reveal-wrong' || raw === 'reveal-timeout') {
    out.phase = 'reveal';
    out.variant = raw.slice(7);
  } else if (raw === 'join' || raw === 'login') {
    out.phase = raw === 'join' ? 'lobby' : 'idle';
  } else if (!['idle', 'lobby', 'intro', 'open', 'reveal', 'leaderboard', 'final'].includes(raw)) {
    out.phase = 'lobby';
  }
  return out;
}

export function createMockSocket(role) {
  const start = parsePhase(MOCK);
  const n = Math.max(0, Math.min(100, Number(params.get('n') ?? 23)));
  const players = makePlayers(n || 1);
  if (n === 0) players.length = role === 'player' ? 1 : 0;
  const meRank = Math.max(1, Math.min(players.length || 1, Number(params.get('rank') ?? 4)));
  const sim = {
    phase: start.phase,
    qi: Math.max(0, Math.min(QUIZ.questions.length - 1, Number(params.get('q') ?? 0))),
    step: start.step,
    answered: null,
    variant: start.variant,
    openEnd: 0,
    timer: 0,
    ticker: 0,
    progress: 0,
    joined: false,
  };
  const handlers = {};
  const fire = (ev, data) => (handlers[ev] || []).forEach((fn) => fn(data));
  const me = () => players[meRank - 1] || players[0];
  const question = () => QUIZ.questions[sim.qi];

  function buildState() {
    const q = question();
    const s = {
      phase: sim.phase,
      questionIndex: sim.qi,
      questionCount: QUIZ.questions.length,
      playerCount: players.length,
      title: QUIZ.title,
    };
    if (role === 'host') {
      if (sim.phase !== 'idle') {
        s.code = CODE;
        s.joinUrl = `${location.origin}/?code=${CODE}`;
      }
    } else {
      const p = me();
      s.me = { playerId: p.playerId, nickname: p.nickname, score: p.score };
    }
    const pubQ = {
      body: { text: q.body.text, imageUrl: urlOf(q.body.imageId) },
      choices: q.choices.map((c) => ({ id: c.id, text: c.text, imageUrl: urlOf(c.imageId) })),
    };
    if (sim.phase === 'intro') {
      s.remainingMs = Math.max(0, sim.openEnd - performance.now());
      s.preload = [q.body.imageId, ...q.choices.map((c) => c.imageId)].map(urlOf).filter(Boolean);
    } else if (sim.phase === 'open') {
      s.question = pubQ;
      s.durationMs = FAST ? 2000 : q.timeLimitSec * 1000;
      s.remainingMs = Math.max(0, sim.openEnd - performance.now());
      if (role === 'player') s.me.answeredChoiceId = sim.answered;
    } else if (sim.phase === 'reveal') {
      s.question = pubQ;
      s.correctChoiceId = q.answerChoiceId;
      s.counts = {};
      q.choices.forEach((c) => {
        s.counts[c.id] = c.id === q.answerChoiceId ? Math.ceil(players.length * 0.5) : Math.floor(players.length * 0.5 / (q.choices.length - 1));
      });
      if (role === 'player') {
        const wrongId = q.choices.find((c) => c.id !== q.answerChoiceId).id;
        let choiceId = sim.answered ?? q.answerChoiceId;
        if (sim.variant === 'wrong') choiceId = wrongId;
        if (sim.variant === 'timeout') choiceId = null;
        const correct = choiceId === q.answerChoiceId;
        Object.assign(s.me, { choiceId, correct, gained: correct ? 812 : 0, rank: meRank });
      }
    } else if (sim.phase === 'leaderboard') {
      s.ranking = players.map((p) => ({
        rank: p.rank, playerId: p.playerId, nickname: p.nickname, score: p.score, gained: p.gained, rankDelta: p.rankDelta,
      }));
      if (role === 'player') s.me.rank = meRank;
    } else if (sim.phase === 'podium') {
      s.step = sim.step;
      s.revealed = [3, 2, 1].slice(0, sim.step)
        .map((r) => players[r - 1])
        .filter(Boolean)
        .map((p) => ({ rank: p.rank, nickname: p.nickname, score: p.score }));
    } else if (sim.phase === 'final') {
      s.ranking = players.map((p) => ({
        rank: p.rank, playerId: p.playerId, nickname: p.nickname, score: p.score,
        correctCount: p.correctCount, correctTimeMs: p.correctTimeMs,
      }));
    }
    return s;
  }

  const push = () => fire('state', buildState());
  const pushPlayers = () => {
    if (role === 'host') fire('players', { players: players.map(({ playerId, nickname, connected }) => ({ playerId, nickname, connected })) });
  };

  function enter(phase) {
    clearTimeout(sim.timer);
    clearInterval(sim.ticker);
    sim.phase = phase;
    if (phase === 'intro') {
      sim.openEnd = performance.now() + 3000;
      sim.timer = setTimeout(() => enter('open'), 3000);
    } else if (phase === 'open') {
      sim.variant = '';
      sim.answered = start.answered && !sim.usedAnswered ? question().choices[0].id : null;
      sim.usedAnswered = true;
      const ms = FAST ? 2000 : question().timeLimitSec * 1000;
      sim.openEnd = performance.now() + ms;
      sim.timer = setTimeout(() => enter('reveal'), ms);
      sim.progress = 0;
      if (role === 'host') {
        sim.ticker = setInterval(() => {
          if (sim.progress < players.length) sim.progress += 1;
          fire('progress', { answered: sim.progress, total: players.length });
        }, 700);
      }
    }
    push();
  }

  function handle(ev, payload, ack) {
    if (ev === 'player:join') {
      if (payload?.code === '0000') return ack({ ok: false, error: 'BAD_CODE' });
      if (payload?.nickname === '중복') return ack({ ok: false, error: 'NAME_TAKEN' });
      if (payload?.nickname === '종료') return ack({ ok: false, error: 'GAME_ENDED' });
      sim.joined = true;
      const p = me();
      if (!payload.playerToken && payload.nickname) p.nickname = payload.nickname;
      ack({ ok: true, playerId: p.playerId, playerToken: 'mock-token', nickname: p.nickname });
      return push();
    }
    if (ev === 'player:answer') {
      if (sim.phase !== 'open' || payload?.questionIndex !== sim.qi) return ack({ ok: false, error: 'NOT_OPEN' });
      if (sim.answered) return ack({ ok: false, error: 'ALREADY_ANSWERED' });
      if (!question().choices.some((c) => c.id === payload.choiceId)) return ack({ ok: false, error: 'BAD_CHOICE' });
      sim.answered = payload.choiceId;
      ack({ ok: true });
      return push();
    }
    if (ev === 'host:create') {
      sim.qi = 0;
      sim.step = 0;
      ack({ ok: true, code: CODE });
      enter('lobby');
      return pushPlayers();
    }
    if (ev === 'host:next') {
      const last = sim.qi >= QUIZ.questions.length - 1;
      if (sim.phase === 'lobby') enter('intro');
      else if (sim.phase === 'reveal') enter('leaderboard');
      else if (sim.phase === 'leaderboard') {
        if (last) {
          sim.step = 0;
          enter('podium');
        } else {
          sim.qi += 1;
          enter('intro');
        }
      } else if (sim.phase === 'podium') {
        if (sim.step >= 3) enter('final');
        else {
          sim.step += 1;
          push();
        }
      }
      return ack({ ok: true, phase: sim.phase });
    }
    if (ev === 'host:kick') {
      const i = players.findIndex((p) => p.playerId === payload?.playerId);
      if (i >= 0) players.splice(i, 1);
      ack({ ok: true });
      pushPlayers();
      return push();
    }
    if (ev === 'host:end') {
      ack({ ok: true });
      return enter('idle');
    }
    return ack({ ok: false, error: 'UNKNOWN_EVENT' });
  }

  const socket = {
    connected: false,
    mock: true,
    on(ev, fn) {
      (handlers[ev] ||= []).push(fn);
      return socket;
    },
    emit(ev, payload, ack) {
      setTimeout(() => handle(ev, payload, typeof ack === 'function' ? ack : () => {}), 150);
      return socket;
    },
    connect() { return socket; },
    disconnect() { return socket; },
  };

  setTimeout(() => {
    socket.connected = true;
    fire('connect');
    // 참가자에게는 입장 전에도 state 가 먼저 갈 수 있다(화면은 순서에 의존하지 않아야 한다).
    enter(sim.phase);
    pushPlayers();
    if (params.get('offline')) {
      setTimeout(() => {
        socket.connected = false;
        fire('disconnect', 'transport close');
      }, 1500);
    }
  }, 50);

  return socket;
}

/** 참가자 mock: `mock=join` 이 아니면 저장된 토큰이 있는 것처럼 바로 재입장한다. */
export function mockSavedPlayer() {
  return MOCK === 'join' ? null : { code: CODE, playerToken: 'mock-token', nickname: '루돌프' };
}

export function mockQrUrl() {
  return svgData('QR 자리 (mock)', 45);
}

/* ---------- 가짜 어드민 API ---------- */

let authed = MOCK !== 'login';
let seq = 100;
const blobUrls = {};
const withUrls = (quiz) => ({
  title: quiz.title,
  questions: quiz.questions.map(questionOut),
});
function questionOut(q) {
  const u = (id) => (id ? MOCK_IMAGES[id] || blobUrls[id] || null : null);
  return {
    id: q.id,
    body: { text: q.body.text, imageId: q.body.imageId, imageUrl: u(q.body.imageId) },
    choices: q.choices.map((c) => ({ id: c.id, text: c.text, imageId: c.imageId, imageUrl: u(c.imageId) })),
    answerChoiceId: q.answerChoiceId,
    timeLimitSec: q.timeLimitSec,
  };
}
let adminQuiz = JSON.parse(JSON.stringify(QUIZ));

function questionIn(payload, id) {
  const choices = (payload.choices || []).map((c) => ({ id: `c${++seq}`, text: c.text || '', imageId: c.imageId || null }));
  if (choices.length < 2 || choices.length > 4 || !choices[payload.answerIndex]) {
    throw new ApiError(400, 'BAD_REQUEST', '보기 또는 정답이 올바르지 않습니다. (mock)');
  }
  return {
    id: id || `q${++seq}`,
    body: { text: payload.body?.text || '', imageId: payload.body?.imageId || null },
    choices,
    answerChoiceId: choices[payload.answerIndex].id,
    timeLimitSec: payload.timeLimitSec,
  };
}

export async function mockApi(method, path, body) {
  await new Promise((r) => setTimeout(r, 150));
  const route = `${method} ${path}`;
  if (route === 'POST /api/admin/login') {
    if (body?.password === 'wrong') throw new ApiError(401, 'UNAUTHORIZED', '');
    authed = true;
    return null;
  }
  if (route === 'POST /api/admin/logout') {
    authed = false;
    return null;
  }
  if (!authed) throw new ApiError(401, 'UNAUTHORIZED', '');
  if (route === 'GET /api/admin/session') return { ok: true };
  if (route === 'GET /api/admin/quiz') return withUrls(adminQuiz);
  if (route === 'PUT /api/admin/quiz/title') {
    adminQuiz.title = String(body.title);
    return withUrls(adminQuiz);
  }
  if (route === 'POST /api/admin/questions') {
    const q = questionIn(body);
    adminQuiz.questions.push(q);
    return questionOut(q);
  }
  if (route === 'PUT /api/admin/questions/order') {
    const byId = new Map(adminQuiz.questions.map((q) => [q.id, q]));
    if (body.ids.length !== byId.size || !body.ids.every((id) => byId.has(id))) throw new ApiError(400, 'BAD_ORDER', '');
    adminQuiz.questions = body.ids.map((id) => byId.get(id));
    return withUrls(adminQuiz);
  }
  const m = /^\/api\/admin\/questions\/([^/]+)$/.exec(path);
  if (m) {
    const i = adminQuiz.questions.findIndex((q) => q.id === decodeURIComponent(m[1]));
    if (method === 'DELETE') {
      if (i >= 0) adminQuiz.questions.splice(i, 1);
      return null;
    }
    if (method === 'PUT') {
      if (i < 0) throw new ApiError(404, 'NOT_FOUND', '');
      adminQuiz.questions[i] = questionIn(body, adminQuiz.questions[i].id);
      return questionOut(adminQuiz.questions[i]);
    }
  }
  if (route === 'POST /api/admin/images') {
    const imageId = `mockUpload${++seq}`;
    blobUrls[imageId] = URL.createObjectURL(body);
    return { imageId, url: blobUrls[imageId] };
  }
  if (route === 'GET /api/admin/export') return { version: 1, quiz: JSON.parse(JSON.stringify(adminQuiz)), images: [] };
  if (route === 'POST /api/admin/import') {
    adminQuiz = JSON.parse(JSON.stringify(body.quiz));
    return withUrls(adminQuiz);
  }
  if (route === 'DELETE /api/admin/data') {
    adminQuiz = { title: '', questions: [] };
    return null;
  }
  throw new ApiError(404, 'NOT_FOUND', `mock 에 없는 경로: ${route}`);
}

/* ---------- phase 이동 막대 ---------- */

const BAR = {
  player: ['join', 'lobby', 'intro', 'open', 'answered', 'reveal', 'reveal-wrong', 'reveal-timeout', 'leaderboard', 'podium2', 'podium3', 'final', 'idle'],
  host: ['login', 'idle', 'lobby', 'intro', 'open', 'reveal', 'leaderboard', 'podium0', 'podium1', 'podium2', 'podium3', 'final'],
  admin: ['login', 'list'],
};

export function mountMockBar(role) {
  const link = (label, mutate) => {
    const p = new URLSearchParams(location.search);
    mutate(p);
    return h('a', { href: `${location.pathname}?${p}`, text: label });
  };
  const bar = h('nav', { class: 'mockbar' }, h('strong', { text: 'MOCK' }));
  for (const name of BAR[role] || []) {
    const a = link(name, (p) => p.set('mock', name));
    if (name === MOCK) a.className = 'on';
    bar.append(a);
  }
  if (role !== 'admin') {
    bar.append(h('span', { text: '| 문제' }));
    [0, 1, 2].forEach((i) => bar.append(link(`q${i}`, (p) => p.set('q', i))));
    bar.append(h('span', { text: '| 인원' }));
    [0, 3, 23, 100].forEach((i) => bar.append(link(`n${i}`, (p) => p.set('n', i))));
    if (role === 'player') {
      bar.append(h('span', { text: '| 내 순위' }));
      [1, 4, 20].forEach((i) => bar.append(link(`r${i}`, (p) => p.set('rank', i))));
      bar.append(link('끊김', (p) => p.set('offline', 1)));
    }
  }
  document.body.classList.add('has-mock');
  document.body.append(bar);
}
