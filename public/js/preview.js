// `?preview=1` 전용. 어드민이 등록한 문제를 실제 진행자·참가자 화면 코드로 넘겨 본다.
// 실제 소켓에는 연결하지 않는다. 문제는 어드민 API(쿠키 인증)로만 받아 오고, 게임 상태는 건드리지 않는다.
import { params, MOCK, api, h, setBanner } from './common.js';

/** 휴대폰 창 막대 높이(px). common.css 의 --previewbar-h 와 같아야 한다. */
const PHONE_BAR_PX = 48;
const PHONE_W = 390;
const PHONE_H = 844;
const PHONE_WINDOW = 'yp-preview-phone';
const CHANNEL = 'yp.preview';

/* ---------- 창끼리 같이 쓰는 위치(문제 번호, 정답 표시) ---------- */

const startQ = Number(params.get('q'));
const view = {
  qi: Number.isInteger(startQ) && startQ >= 0 ? startQ : 0,
  reveal: params.get('reveal') === '1',
};
let quiz = null; // 불러온 뒤 { title, questions }
let failure = ''; // 불러오지 못했거나 문제가 없을 때의 사유 코드
let loading = null;
const watchers = new Set(); // 위치·문제 목록이 바뀌면 부른다

const count = () => quiz?.questions.length ?? 0;

/* 미니게임 항목(7.77초 멈추기, 베팅 가위바위보). 값은 server 의 상수와 같아야 한다. */
const miniType = (q) => (q?.type === 'stop' || q?.type === 'rps' ? q.type : null);
const currentMini = () => miniType(quiz?.questions[view.qi]);
const STOP_EXTRA_MS = 5000;
const STOP_HIDE_AFTER_MS = 2000;
const STOP_INTRO_MS = 3000;
const STOP_REST_MS = 3000; // 시간 종료 화면을 보여 준 뒤 다시 시작하기까지
const RPS_BET_OPTIONS = [0, 25, 50, 100];
const RPS_MIN_STAKE = 300;
const RPS_SAMPLE_SCORE = 1200; // 판돈 예시가 보이도록 넣는 가짜 점수
const notify = () => watchers.forEach((fn) => fn());

let channel = null;
try {
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (e) => {
    const d = e.data;
    if (!d || !Number.isInteger(d.qi) || typeof d.reveal !== 'boolean') return;
    setView(d, true);
  };
} catch { /* BroadcastChannel 을 못 쓰는 환경에서는 창마다 따로 움직인다 */ }

function syncUrl() {
  const p = new URLSearchParams(location.search);
  p.set('q', String(view.qi));
  if (view.reveal) p.set('reveal', '1');
  else p.delete('reveal');
  try {
    history.replaceState(null, '', `${location.pathname}?${p}`);
  } catch { /* 주소를 못 바꿔도 미리보기는 계속된다 */ }
}

/** 문제 번호·정답 표시를 바꾼다. 다른 창에서 온 변경(remote)은 다시 내보내지 않는다. */
function setView(patch, remote = false) {
  if (!quiz) return;
  const last = Math.max(0, count() - 1);
  const qi = Math.max(0, Math.min(last, Number.isInteger(patch.qi) ? patch.qi : view.qi));
  const reveal = typeof patch.reveal === 'boolean' ? patch.reveal : view.reveal;
  if (qi === view.qi && reveal === view.reveal) return;
  view.qi = qi;
  view.reveal = reveal;
  syncUrl();
  notify();
  if (!remote) {
    try {
      channel?.postMessage({ qi, reveal });
    } catch { /* 닫힌 채널 */ }
  }
}

const cleanChoice = (c) => ({
  id: String(c.id),
  text: typeof c.text === 'string' ? c.text : '',
  imageUrl: c.imageUrl || (c.imageId ? `/img/${encodeURIComponent(c.imageId)}` : null),
});

/** 문제를 한 번만 받아 온다. 실패하면 failure 에 사유를 남긴다(던지지 않는다). */
function loadQuiz() {
  loading ||= (async () => {
    try {
      const res = await api('GET', '/api/admin/quiz');
      const questions = (Array.isArray(res?.questions) ? res.questions : [])
        // 미니게임 항목도 그대로 둔다(걸러내면 어드민 목록의 번호와 어긋난다).
        .filter((q) => q && (miniType(q) || Array.isArray(q.choices)))
        .map((q) => ({
          type: miniType(q),
          targetMs: Number(q.targetMs) > 0 ? Number(q.targetMs) : 7770,
          body: {
            text: typeof q.body?.text === 'string' ? q.body.text : '',
            imageUrl: q.body?.imageUrl || (q.body?.imageId ? `/img/${encodeURIComponent(q.body.imageId)}` : null),
          },
          choices: (Array.isArray(q.choices) ? q.choices : []).filter(Boolean).map(cleanChoice),
          answerChoiceId: q.answerChoiceId == null ? null : String(q.answerChoiceId),
          timeLimitSec: Number(q.timeLimitSec) > 0 ? Number(q.timeLimitSec) : 20,
        }));
      if (!questions.length) failure = 'PREVIEW_EMPTY';
      else {
        quiz = { title: typeof res.title === 'string' ? res.title : '', questions };
        if (view.qi > questions.length - 1) view.qi = 0; // 범위 밖 ?q= 는 첫 문제로
        syncUrl();
      }
    } catch (err) {
      failure = err?.status === 401 ? 'PREVIEW_LOGIN' : 'PREVIEW_FAILED';
    }
    notify();
  })();
  return loading;
}

const FAILURES = {
  PREVIEW_LOGIN: '어드민 로그인이 필요합니다.',
  PREVIEW_EMPTY: '등록된 문제가 없습니다. 어드민에서 문제를 먼저 등록하세요.',
  PREVIEW_FAILED: '문제를 불러오지 못했습니다. 새로고침해 주세요.',
};

/* ---------- 미리보기 소켓 ---------- */

/** mock.js 의 가짜 소켓과 같은 인터페이스. state 모양은 server/game.js 의 계약을 따른다. */
export function createPreviewSocket(role) {
  const handlers = {};
  const fire = (ev, data) => (handlers[ev] || []).forEach((fn) => fn(data));
  const isPlayer = role === 'player';
  let answered = null; // 참가자 미리보기에서 고른 보기
  let answeredQi = -1;
  let joined = false;
  let stopCycle = null; // 멈추기 항목을 보는 동안의 반복: { qi, start }

  /**
   * 미니게임 항목의 state. 결과 화면은 미리보기에 없다(정답 표시와 무관하게 늘 진행 화면).
   * 멈추기는 시간이 흘러야 하는 화면이라 3·2·1 → 타이머 → 시간 종료를 되풀이해 보여 준다.
   * 가위바위보는 일반 문제처럼 남은 시간을 가득 채워 둔다.
   */
  function buildMiniState(q, type) {
    const s = { phase: 'open', kind: type, questionIndex: view.qi, questionCount: count(), playerCount: 0, title: quiz.title };
    if (isPlayer) s.me = { playerId: 'preview', nickname: '미리보기', score: 0 };
    if (type === 'stop') {
      const durationMs = q.targetMs + STOP_EXTRA_MS;
      const now = performance.now();
      if (!stopCycle || stopCycle.qi !== view.qi || now - stopCycle.start >= STOP_INTRO_MS + durationMs + STOP_REST_MS) {
        stopCycle = { qi: view.qi, start: now };
      }
      const elapsed = now - stopCycle.start;
      if (elapsed < STOP_INTRO_MS) {
        s.phase = 'intro';
        s.remainingMs = STOP_INTRO_MS - elapsed;
        s.mini = { kind: type, targetMs: q.targetMs };
        return s;
      }
      s.durationMs = durationMs;
      s.remainingMs = Math.max(0, durationMs - (elapsed - STOP_INTRO_MS));
      s.mini = { kind: type, targetMs: q.targetMs, hideAfterMs: STOP_HIDE_AFTER_MS };
      if (isPlayer) Object.assign(s.me, { stopped: false, canAnswer: true });
      else s.progress = { answered: 0, total: 0 };
      return s;
    }
    s.durationMs = q.timeLimitSec * 1000;
    s.remainingMs = s.durationMs;
    s.mini = { kind: type, betOptions: [...RPS_BET_OPTIONS], minStake: RPS_MIN_STAKE };
    if (isPlayer) Object.assign(s.me, { score: RPS_SAMPLE_SCORE, hand: null, betPct: null, canAnswer: true });
    else s.progress = { answered: 0, total: 0 };
    return s;
  }

  function buildState() {
    const q = quiz.questions[view.qi];
    if (answeredQi !== view.qi) answered = null;
    const type = miniType(q);
    if (type !== 'stop') stopCycle = null;
    if (type) return buildMiniState(q, type);
    const s = {
      phase: view.reveal ? 'reveal' : 'open',
      questionIndex: view.qi,
      questionCount: count(),
      playerCount: 0,
      title: quiz.title,
      question: {
        body: { text: q.body.text, imageUrl: q.body.imageUrl },
        choices: q.choices.map((c) => ({ id: c.id, text: c.text, imageUrl: c.imageUrl })),
      },
    };
    if (isPlayer) s.me = { playerId: 'preview', nickname: '미리보기', score: 0 };
    if (view.reveal) {
      s.correctChoiceId = q.answerChoiceId;
      s.counts = Object.fromEntries(q.choices.map((c) => [c.id, 0]));
      if (isPlayer) Object.assign(s.me, { choiceId: q.answerChoiceId, correct: true, gained: 0, rank: 1, canAnswer: true });
    } else {
      // 남은 시간을 늘 가득 채워 보낸다. 미리보기에서는 시간이 흐르지 않는다.
      s.durationMs = q.timeLimitSec * 1000;
      s.remainingMs = s.durationMs;
      if (isPlayer) Object.assign(s.me, { answeredChoiceId: answered, canAnswer: true });
    }
    return s;
  }

  const push = () => {
    if (!quiz || (isPlayer && !joined)) return;
    fire('state', buildState());
  };

  function handle(ev, payload, ack) {
    if (ev === 'player:join' && isPlayer) {
      if (!quiz) return ack({ ok: false, error: failure || 'PREVIEW_FAILED' });
      joined = true;
      push(); // 서버처럼 입장 응답보다 state 를 먼저 보낸다
      return ack({ ok: true, playerId: 'preview', playerToken: 'preview', nickname: '미리보기' });
    }
    if (!quiz) return ack({ ok: false, error: 'PREVIEW' });
    if ((ev === 'player:stop' || ev === 'player:rps') && isPlayer) {
      // 미리보기는 기록을 남기지 않는다. 받았다고만 답하고, 화면은 방금 보낸 값으로 잠긴다.
      if (currentMini() !== ev.slice(7) || payload?.questionIndex !== view.qi) return ack({ ok: false, error: 'NOT_OPEN' });
      return ack({ ok: true });
    }
    if (ev === 'player:answer' && isPlayer) {
      const q = quiz.questions[view.qi];
      if (miniType(q) || view.reveal || payload?.questionIndex !== view.qi) return ack({ ok: false, error: 'NOT_OPEN' });
      if (!q.choices.some((c) => c.id === payload?.choiceId)) return ack({ ok: false, error: 'BAD_CHOICE' });
      answered = payload.choiceId;
      answeredQi = view.qi;
      ack({ ok: true });
      return push();
    }
    if (ev === 'host:next' && !isPlayer) {
      setView({ qi: view.qi + 1 }); // 마지막 문제면 그대로
      return ack({ ok: true });
    }
    return ack({ ok: false, error: 'PREVIEW' });
  }

  const socket = {
    connected: false,
    preview: true,
    on(ev, fn) {
      (handlers[ev] ||= []).push(fn);
      return socket;
    },
    emit(ev, payload, ack) {
      const done = typeof ack === 'function' ? ack : () => {};
      // 문제를 다 받아 온(또는 실패한) 뒤에 답한다.
      loadQuiz().then(() => setTimeout(() => handle(ev, payload, done), 0));
      return socket;
    },
    connect() { return socket; },
    disconnect() { return socket; },
  };

  watchers.add(push);
  setTimeout(async () => {
    socket.connected = true;
    fire('connect');
    await loadQuiz();
    if (!quiz) {
      // 진행자 화면은 배너로 알린다. 참가자 화면은 입장 응답의 오류 문구로 알린다.
      if (!isPlayer) setBanner(FAILURES[failure] || FAILURES.PREVIEW_FAILED);
      return;
    }
    push();
    setInterval(() => {
      // 미니게임 항목은 정답 표시와 무관하게 진행 화면이다.
      if (!view.reveal || currentMini()) push();
    }, 1000);
    // 멈추기 항목은 3·2·1 → 타이머 → 다시 시작으로 단계가 바뀌므로 더 자주 확인한다.
    setInterval(() => {
      if (currentMini() === 'stop') push();
    }, 200);
  }, 30);

  return socket;
}

/* ---------- 이동 막대 ---------- */

function closeWindow() {
  window.close();
  // 스크립트로 닫을 수 없는 창이면 어드민으로 돌아간다.
  setTimeout(() => {
    if (!window.closed) location.href = MOCK ? '/admin.html?mock=list' : '/admin';
  }, 200);
}

function openPhone() {
  const p = new URLSearchParams({ preview: '1', q: String(view.qi) });
  if (view.reveal) p.set('reveal', '1');
  const url = MOCK ? `/index.html?mock=lobby&${p}` : `/?${p}`;
  const win = window.open(url, PHONE_WINDOW, `popup,width=${PHONE_W},height=${PHONE_H + PHONE_BAR_PX}`);
  if (win) win.focus?.();
  else setBanner('팝업이 차단되어 휴대폰 화면을 열지 못했습니다. 이 사이트의 팝업을 허용해 주세요.');
}

export function mountPreviewBar(role) {
  const phone = role === 'player';
  const btn = (text, onclick, extra = {}) => h('button', { class: 'btn small', type: 'button', text, onclick, ...extra });
  const prev = btn('이전', () => setView({ qi: view.qi - 1 }), { 'aria-label': '이전 문제', title: '이전 문제 (←)' });
  const next = btn('다음', () => setView({ qi: view.qi + 1 }), { 'aria-label': '다음 문제', title: '다음 문제 (→)' });
  const pos = h('span', { class: 'pos', 'aria-live': 'polite', text: '- / -' });
  const reveal = btn(phone ? '정답' : '정답 표시', () => setView({ reveal: !view.reveal }), { 'aria-pressed': 'false' });
  const bar = h('nav', { class: `previewbar${phone ? ' phone' : ''}`, 'aria-label': '문제 미리보기', hidden: true },
    phone ? null : h('strong', { text: '미리보기' }),
    prev, pos, next, reveal,
    phone ? null : h('span', { class: 'grow' }),
    phone ? null : btn('휴대폰 화면 열기', openPhone),
    phone ? null : btn('닫기', closeWindow));

  const sync = () => {
    const n = count();
    // 문제를 받아 오기 전(로그인 화면 등)에는 막대를 숨긴다.
    bar.hidden = !quiz && !failure;
    pos.textContent = n ? `${view.qi + 1} / ${n}` : '0 / 0';
    prev.disabled = !n || view.qi <= 0;
    next.disabled = !n || view.qi >= n - 1;
    // 미니게임 항목에는 정답이 없다(결과 화면은 미리보기에서 다루지 않는다).
    const mini = !!currentMini();
    reveal.disabled = !n || mini;
    reveal.title = mini ? '미니게임 항목에는 정답 표시가 없습니다' : '';
    reveal.setAttribute('aria-pressed', String(view.reveal && !mini));
    reveal.classList.toggle('on', view.reveal && !mini);
  };
  watchers.add(sync);
  sync();

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (e.target instanceof Element && e.target.closest('input, textarea, select')) return;
    if (!quiz) return;
    e.preventDefault();
    setView({ qi: view.qi + (e.key === 'ArrowRight' ? 1 : -1) });
  });

  document.body.classList.add('has-preview');
  document.body.append(bar);
}
