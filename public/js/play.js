// 참가자 화면. state 스냅샷만으로 그린다(이벤트 순서에 의존하지 않는다).
import {
  $, h, MOCK, PREVIEW, params, LABELS, openSocket, emitAck, countdownTo, setBanner, toast,
  imgEl, preloadImages, fmt, loadMock, mountMock, guarded, stateSignature,
} from './common.js';
import {
  kindOf, itemNo, recordText, errorText, signedText, createStopClock, runStopwatch, digitPainter, HIDDEN_DIGITS,
  hideAfterOf, targetOf, secText, HANDS, HAND_ORDER, handOf, betOptionsOf, minStakeOf, minStakeNote, betLabel, stakePreview,
} from './mini.js';
import { gapInfo, andParticle } from './board.js';

const app = $('#app');
const STORE_KEY = 'yp.player';
// 미리보기(?preview)는 이 브라우저의 실제 참가 정보(yp.player)를 읽지도 쓰지도 않고 이 참가자로 들어간다.
const PREVIEW_PLAYER = { code: '0000', playerToken: 'preview', nickname: '미리보기' };

const JOIN_ERRORS = {
  NO_GAME: '아직 열린 게임이 없어요. 진행자가 게임을 만들면 다시 시도해 주세요.',
  BAD_CODE: '참가 코드가 맞지 않아요. 큰 화면의 숫자 4자리를 확인해 주세요.',
  NAME_INVALID: '닉네임은 1~12자로 입력해 주세요.',
  NAME_TAKEN: '이미 사용 중인 닉네임이에요. 다른 이름을 써 주세요.',
  ROOM_FULL: '정원(100명)이 가득 찼어요.',
  KICKED: '진행자가 내보낸 참가자는 다시 들어올 수 없어요.',
  // 토큰 없이 입장했는데 KICKED: 이 게임에서 강퇴된 닉네임과 같은 이름이다.
  KICKED_NAME: '진행자가 내보낸 닉네임이라 쓸 수 없어요. 본인이 아니라면 다른 닉네임으로 입장해 주세요.',
  // 시상식·최종 순위 단계에서는 새로 입장할 수 없다.
  GAME_ENDED: '게임이 이미 끝났어요. 진행자가 새 게임을 만들면 큰 화면의 코드로 입장해 주세요.',
  TIMEOUT: '서버 응답이 없어요. 잠시 뒤 다시 시도해 주세요.',
  // 미리보기(?preview) 전용
  PREVIEW_LOGIN: '어드민 로그인이 필요합니다.',
  PREVIEW_EMPTY: '등록된 문제가 없습니다. 어드민에서 문제를 먼저 등록하세요.',
  PREVIEW_FAILED: '문제를 불러오지 못했습니다. 새로고침해 주세요.',
};

let socket = null;
let mockSaved = null;
let joined = false;
let joining = false;
let retryTimer = 0; // 재입장 응답이 없어 다시 시도하려고 기다리는 중이면 0 이 아니다
// 지금 소켓 연결로 입장(재입장)까지 끝났는지. 연결이 끊기면 false, player:join 이 성공하면 true.
// joined 는 연결이 끊겨도 유지되지만(화면을 그대로 두려고), 서버는 새 연결을 재입장 전까지 모른다(NOT_JOINED).
let linked = false;
const linkListeners = new Set();
let leftGame = false; // 게임 종료 화면에서 "새 게임 입장"을 누른 뒤
let state = null;
let me = null;
let deadline = 0; // performance.now() 기준
let stopTimer = null;
// 일반 문제: { questionIndex, choiceId, status: 'sending' | 'ok' }
// 미니게임: { questionIndex, kind: 'stop', elapsedMs, status } | { questionIndex, kind: 'rps', hand, betPct, status }
let pending = null;
// 7.77초 멈추기의 시작 시각(t0). open state 를 처음 받은 순간 한 번만 잡는다.
const stopClock = createStopClock();
let rpsDraft = null; // 가위바위보에서 확정 전에 골라 둔 값: { questionIndex, hand, betPct }
let blocked = null; // { questionIndex, msg }
let timeUpFor = -1;
let restartTimer = null; // 지금 화면의 카운트다운을 새 마감 시각으로 다시 거는 함수(intro/open 에만 있다)
// 화면에 실제로 그려진 단계와 그 내용. 그리다 실패하면 비워 두어 다음 state 에서 처음부터 다시 그린다.
let renderedKey = '';
let renderedSig = '';
const draft = {
  code: (params.get('code') || '').replace(/\D/g, '').slice(0, 4),
  nickname: '',
};

/* ---------- 저장 ---------- */

// localStorage 를 못 쓰는 환경(사생활 보호 모드 등)에서도 재연결 때 재입장할 수 있게 메모리에도 둔다.
let memSaved = null;

function loadSaved() {
  if (PREVIEW) return PREVIEW_PLAYER;
  if (MOCK) return mockSaved;
  try {
    const v = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (v && typeof v.code === 'string' && typeof v.playerToken === 'string') return v;
  } catch { /* 손상된 값은 무시 */ }
  return memSaved;
}
function save(v) {
  if (MOCK || PREVIEW) return;
  memSaved = v;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(v));
  } catch { /* 사생활 보호 모드 등 */ }
}
function clearSaved() {
  if (MOCK || PREVIEW) return;
  memSaved = null;
  try {
    localStorage.removeItem(STORE_KEY);
  } catch { /* 무시 */ }
}
/**
 * 강퇴되면 토큰을 지우지 않고 표시만 해 둔다. 같은 게임에 다시 입장하려 할 때 이 토큰을 함께 보내
 * 서버가 KICKED 로 거절하게 한다(토큰을 지우면 새 참가자로 바로 다시 들어올 수 있다).
 */
function markKicked() {
  const saved = loadSaved();
  if (saved && !MOCK && !PREVIEW) save({ ...saved, kicked: true });
}

/* ---------- 입장 ---------- */

function setLinked(v) {
  if (linked === v) return;
  linked = v;
  for (const fn of [...linkListeners]) fn(v);
}

/** 이 연결의 입장(재입장)이 끝나면 true. timeoutMs 안에 끝나지 않으면 false. */
function whenLinked(timeoutMs) {
  if (linked) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (ok) => {
      clearTimeout(timer);
      linkListeners.delete(on);
      resolve(ok);
    };
    const on = (v) => {
      if (v) done(true);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    linkListeners.add(on);
  });
}

/**
 * emitAck 과 같지만, 응답을 기다리는 중에 연결이 끊기면 바로 TIMEOUT 으로 끝낸다
 * (끊긴 연결로 보낸 요청의 응답은 오지 않으므로 timeoutMs 를 다 기다릴 이유가 없다).
 */
function emitAckLinked(event, payload, timeoutMs) {
  return new Promise((resolve) => {
    const on = (v) => {
      if (!v) done({ ok: false, error: 'TIMEOUT' });
    };
    const done = (res) => {
      linkListeners.delete(on);
      resolve(res);
    };
    linkListeners.add(on);
    emitAck(socket, event, payload, timeoutMs).then(done);
  });
}

function stop() {
  stopTimer?.();
  stopTimer = null;
  restartTimer = null;
}

/** 현재 deadline 까지 카운트다운을 건다. 같은 단계의 state 가 다시 오면 restartTimer 로 마감만 고친다. */
function startTimer(onTick, onDone) {
  restartTimer = () => {
    stopTimer?.();
    stopTimer = countdownTo(deadline, onTick, onDone);
  };
  restartTimer();
}

const keyOf = (s) => `${s.phase}:${s.questionIndex}:${s.step ?? ''}`;

/**
 * 화면 내용을 정하는 값의 지문. state(남은 시간·참가자 수 제외)에 더해, 문제 화면에 영향을 주는
 * 이 단말의 상태(보낸 답, 거절 사유, 시간 종료)도 넣는다.
 */
const sigOf = (s) => [
  stateSignature(s),
  pending ? `${pending.questionIndex}/${pending.choiceId}/${pending.status}` : '',
  blocked ? `${blocked.questionIndex}/${blocked.msg}` : '',
  timeUpFor,
  pending?.kind ? `${pending.kind}/${pending.hand ?? ''}/${pending.betPct ?? ''}` : '',
  rpsDraft ? `${rpsDraft.questionIndex}/${rpsDraft.hand ?? ''}/${rpsDraft.betPct ?? ''}` : '',
].join('|');

function renderJoin(msg = '') {
  stop();
  app.classList.remove('fit');
  renderedKey = 'join';
  renderedSig = '';
  if (PREVIEW) {
    // 미리보기에는 입장 화면이 없다. 준비 중이거나 문제를 받지 못한 사유만 보인다.
    app.replaceChildren(h('div', { class: 'center' }, h('p', { class: 'sub', role: 'status', text: msg || '미리보기를 준비하는 중…' })));
    return;
  }
  const code = h('input', {
    class: 'code', inputmode: 'numeric', pattern: '[0-9]{4}', maxlength: '4', autocomplete: 'off',
    placeholder: '0000', required: true, 'aria-label': '참가 코드', value: draft.code,
    oninput: () => {
      code.value = code.value.replace(/\D/g, '').slice(0, 4);
      draft.code = code.value;
    },
  });
  const nick = h('input', {
    maxlength: '12', autocomplete: 'nickname', placeholder: '최대 12자', required: true,
    enterkeyhint: 'go', 'aria-label': '닉네임', value: draft.nickname,
    oninput: () => {
      draft.nickname = nick.value;
    },
  });
  const note = h('p', { class: 'form-msg', role: 'alert', text: msg });
  const btn = h('button', { class: 'btn primary big', type: 'submit', text: joining ? '입장 중…' : '입장하기', disabled: joining });
  const form = h('form', {
    onsubmit: (e) => {
      e.preventDefault();
      if (joining) return;
      const c = code.value.replace(/\D/g, '');
      const n = nick.value.trim();
      if (c.length !== 4) return void (note.textContent = '참가 코드 숫자 4자리를 입력해 주세요.');
      if (!n || [...n].length > 12) return void (note.textContent = JOIN_ERRORS.NAME_INVALID);
      if (!socket?.connected) return void (note.textContent = '서버에 연결하는 중이에요. 잠시 뒤 다시 눌러 주세요.');
      draft.code = c;
      draft.nickname = n;
      const saved = loadSaved();
      join(c, n, saved?.kicked && saved.code === c ? saved.playerToken : null);
    },
  },
  h('label', { class: 'field' }, h('span', { text: '참가 코드' }), code),
  h('label', { class: 'field' }, h('span', { text: '닉네임' }), nick),
  btn, note);
  app.replaceChildren(h('section', { class: 'join enter' },
    h('div', { class: 'join-title' },
      h('span', { class: 'kicker', text: 'YEAR-END PARTY' }),
      h('h1', { text: '송년회 스피드 퀴즈' }),
      h('p', { class: 'muted', text: '큰 화면의 코드를 입력하고 입장하세요.' })),
    h('div', { class: 'card' }, form)));
  if (!joining) (draft.code.length === 4 ? nick : code).focus({ preventScroll: true });
}

async function join(code, nickname, playerToken) {
  const wasJoined = joined;
  clearTimeout(retryTimer);
  retryTimer = 0;
  joining = true;
  if (!wasJoined) renderJoin();
  const payload = playerToken ? { code, nickname, playerToken } : { code, nickname };
  const res = await emitAck(socket, 'player:join', payload);
  joining = false;
  if (res.ok) {
    joined = true;
    leftGame = false;
    if (socket.connected) setLinked(true);
    me = { playerId: res.playerId, nickname: res.nickname ?? nickname };
    save({ code, playerToken: res.playerToken, nickname: me.nickname });
    // 서버는 입장 응답보다 먼저 me 가 든 state 를 보낸다. 혹시 me 없는 state 만 받은 상태라면
    // (입장 전 공통 state) 그것으로 그리지 않고 다음 state 를 기다린다.
    if (state && !state.me && state.phase !== 'idle') state = null;
    render();
    return;
  }
  if (res.error === 'TIMEOUT' && playerToken && wasJoined) {
    // 재연결 직후 재입장 응답이 없으면 화면은 그대로 두고 다시 시도한다.
    retryTimer = setTimeout(() => {
      retryTimer = 0;
      if (socket.connected && !joining) join(code, nickname, playerToken);
    }, 2000);
    return;
  }
  joined = false;
  let msg = JOIN_ERRORS[res.error] || `입장하지 못했어요. (${res.error || '알 수 없는 오류'})`;
  if (res.error === 'KICKED') {
    // 토큰을 보냈을 때만 "이 단말이 강퇴됐다"고 표시한다. 토큰 없이 받은 KICKED 는 닉네임이 막힌 것이라
    // 저장된 입장 정보(다른 게임의 것일 수 있다)를 건드리지 않고, 다른 닉네임을 쓰라고 안내한다.
    if (playerToken) markKicked();
    else msg = JOIN_ERRORS.KICKED_NAME;
  } else if (playerToken && res.error !== 'TIMEOUT') clearSaved();
  renderJoin(msg);
}

function onConnect() {
  setBanner(null);
  const saved = loadSaved();
  const urlCode = draft.code.length === 4 ? draft.code : null;
  if (saved && !draft.nickname) draft.nickname = saved.nickname || '';
  if (saved && !saved.kicked && !leftGame && (MOCK || PREVIEW || !urlCode || urlCode === saved.code)) {
    join(saved.code, saved.nickname || '', saved.playerToken);
  } else if (!joined) {
    renderJoin();
  }
}

/* ---------- 진동 ---------- */

// userActivation 을 모르는 브라우저에서는 이 페이지에서 한 번이라도 터치·키 입력이 있었는지 직접 기억한다.
let touched = false;
for (const type of ['pointerdown', 'touchend', 'keydown']) {
  addEventListener(type, () => {
    touched = true;
  }, { capture: true, passive: true });
}

/**
 * 사용자가 이 페이지를 한 번이라도 누른 뒤에만 진동을 요청한다. 누르기 전(새로고침 직후 등)에 부르면
 * 브라우저가 막고 콘솔에 "Blocked call to navigator.vibrate" 를 남긴다.
 */
function vibrate(pattern) {
  if (typeof navigator.vibrate !== 'function') return;
  const ua = navigator.userActivation;
  const active = ua && typeof ua.hasBeenActive === 'boolean' ? ua.hasBeenActive : touched;
  if (!active) return;
  try {
    navigator.vibrate(pattern);
  } catch { /* 진동을 못 쓰는 환경 */ }
}

/* ---------- 화면 ---------- */

function header(s) {
  return h('header', { class: 'play-head' },
    h('span', { class: 'nick', text: s.me?.nickname ?? me?.nickname ?? '' }),
    h('span', { class: 'score', text: `${fmt(s.me?.score ?? 0)}점` }));
}

const qNo = itemNo; // 일반 문제는 "문제 N / M", 미니게임 항목은 "미니게임 N / M"

/** state.question 이 없거나 모양이 달라도 그리다 죽지 않게 정리한다. */
const questionOf = (s) => ({
  body: s.question?.body || {},
  choices: Array.isArray(s.question?.choices) ? s.question.choices.filter(Boolean) : [],
});

/**
 * 문제 문구 칸. 보기가 화면 밖으로 밀리지 않게 문구가 길면 이 칸만 줄어들어 안에서 스크롤된다.
 * 아래에 더 볼 내용이 남아 있으면 칸에 more 를 붙여 "더 보기" 표시를 띄운다.
 */
function questionText(text) {
  const scroller = h('div', { class: 'q-scroll' }, h('p', { class: 'q-text', text }));
  const more = h('button', {
    class: 'q-more', type: 'button', text: '아래로 더 보기 ▾',
    onclick: () => scroller.scrollBy({ top: Math.max(40, scroller.clientHeight * 0.8), behavior: 'smooth' }),
  });
  // 긴 문구는 칸이 줄어들어도 두 줄 남짓은 남긴다(짧은 문구에 이 최소 높이를 주면 빈칸이 생긴다).
  const box = h('div', { class: `q-box${[...String(text)].length > 110 ? ' long' : ''}` }, scroller, more);
  const sync = () => {
    const overflow = scroller.scrollHeight - scroller.clientHeight > 2;
    box.classList.toggle('scrollable', overflow);
    box.classList.toggle('more', overflow && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 2);
  };
  scroller.addEventListener('scroll', sync, { passive: true });
  // 화면에 붙은 뒤, 그리고 칸 크기가 바뀔 때(이미지 로딩·화면 회전)마다 다시 잰다.
  if (typeof ResizeObserver === 'function') new ResizeObserver(sync).observe(scroller);
  else requestAnimationFrame(sync);
  return box;
}

// 보기 문구가 길면 글씨를 줄인다(서버 한도 100자). 짧은 문구는 그대로다.
const choiceSize = (text) => {
  const n = [...String(text ?? '')].length;
  return n > 70 ? ' xlong' : n > 40 ? ' long' : '';
};

/** 이미지 보기의 설명이 자리가 모자라 잘렸으면 cut 을 붙여 아래를 흐리게 한다. */
function watchCuts(grid) {
  if (typeof ResizeObserver !== 'function') return;
  new ResizeObserver(() => {
    for (const cap of grid.querySelectorAll('.c-main > span')) {
      cap.classList.toggle('cut', cap.scrollHeight - cap.clientHeight > 1);
    }
  }).observe(grid);
}

/* ---------- 미니게임 화면 ---------- */

/** 올라가다 가려지는 타이머 숫자 칸. */
const stopDigits = (text) => h('div', { class: `stop-digits${text === HIDDEN_DIGITS ? ' veiled' : ''}`, 'aria-hidden': 'true', text });

/** 버튼을 누른 시각. 이벤트가 알려 주는 입력 시각이 지금과 같은 시계(performance.now)면 그것을 쓴다. */
function pressTime(e) {
  const now = performance.now();
  const ts = Number(e?.timeStamp);
  return Number.isFinite(ts) && ts <= now && now - ts < 100 ? ts : now;
}

/** 이 항목에 보낸(또는 보내는 중인) 미니게임 제출. */
const miniPending = (s, kind) => (pending && pending.kind === kind && pending.questionIndex === s.questionIndex ? pending : null);

/** 가위바위보 open 화면의 카운트다운 막대(일반 문제와 같은 동작). */
function countdownBar(s) {
  const bar = h('i');
  const timer = h('div', { class: 'timer', role: 'presentation' }, bar);
  const secs = h('span', { text: '' });
  const duration = s.durationMs || 1;
  if (timeUpFor === s.questionIndex) {
    bar.style.transform = 'scaleX(0)';
    secs.textContent = '0초';
  } else {
    startTimer((left) => {
      bar.style.transform = `scaleX(${Math.min(1, left / duration)})`;
      timer.classList.toggle('low', left < 5000);
      secs.textContent = `${Math.ceil(left / 1000)}초`;
    }, () => markTimeUp(s.questionIndex));
  }
  return { timer, secs };
}

/** 시간이 끝나면 입력을 잠근다. 그리는 도중에 불릴 수 있어 지금 그리기가 끝난 뒤에 다시 그린다. */
function markTimeUp(qi) {
  queueMicrotask(() => {
    if (!joined || state?.phase !== 'open' || state.questionIndex !== qi || timeUpFor === qi) return;
    timeUpFor = qi;
    render();
  });
}

const MINI = {
  stop: {
    intro(s) {
      const num = h('div', { class: 'hero-num', text: '3' });
      startTimer((left) => {
        num.textContent = String(Math.max(1, Math.ceil(left / 1000)));
      });
      return h('div', { class: 'center' },
        h('span', { class: 'pill', text: qNo(s) }),
        num,
        h('h1', { text: `${secText(targetOf(s.mini))}초에 멈추세요` }),
        h('p', { class: 'sub pre', text: '타이머 숫자는 2초 뒤에 가려져요.\n가장 가깝게 멈춘 사람이 높은 점수를 받아요.' }));
    },

    open(s) {
      const qi = s.questionIndex;
      const mine = miniPending(s, 'stop');
      const stopped = s.me?.stopped === true || mine?.status === 'ok';
      const isBlocked = blocked && blocked.questionIndex === qi;
      const timeUp = timeUpFor === qi;
      // 타이머가 시작된 뒤에 입장하면 서버가 canAnswer:false 를 준다.
      const late = s.me?.canAnswer === false && !stopped && !mine;
      const locked = stopped || !!mine || isBlocked || timeUp || late;
      const clock = stopClock.current();

      const digits = stopDigits(stopped || timeUp || late ? HIDDEN_DIGITS : '0.00');
      if (clock && !stopped && !timeUp && !late) {
        // t0 기준으로 그리므로 화면을 다시 그려도 타이머는 처음부터 다시 시작하지 않는다.
        stopTimer = runStopwatch(clock, hideAfterOf(s.mini), digitPainter(digits), () => markTimeUp(qi));
      }

      let status = '숫자가 가려져도 타이머는 계속 가요.';
      let warn = false;
      if (mine?.status === 'sending') status = '기록 보내는 중…';
      else if (stopped) status = '멈췄어요! 결과는 큰 화면에서 공개돼요.';
      else if (late) status = '진행 중에 입장했어요. 다음 순서부터 참여해 주세요.';
      else if (isBlocked) {
        status = blocked.msg;
        warn = true;
      } else if (timeUp) {
        status = '시간이 끝났어요.';
        warn = true;
      }

      const btn = h('button', {
        class: `stop-btn${stopped || mine ? ' done' : ''}`,
        type: 'button',
        disabled: locked,
        text: stopped || mine ? '멈춤' : '멈춰!',
        // 손가락이 닿는 순간(pointerdown)의 시각을 쓴다. click 은 손을 뗀 뒤에야 온다.
        onpointerdown: (e) => stopPress(qi, pressTime(e)),
        // 키보드·보조 기기로 누른 경우(포인터 이벤트 없이 click 만 온다).
        onclick: (e) => {
          if (e.detail === 0) stopPress(qi, performance.now());
        },
      });

      return [
        h('div', { class: 'q-meta' }, h('span', { text: qNo(s) }), h('span', { text: '한 번만 누를 수 있어요' })),
        h('div', { class: 'stop-goal' },
          h('span', { text: '목표' }),
          h('b', { text: `${secText(targetOf(s.mini))}초` })),
        digits,
        h('div', { class: 'stop-pad' }, btn),
        h('p', { class: `status-line${warn ? ' warn' : ''}`, role: 'status', text: status }),
      ];
    },

    reveal(s, fresh) {
      const m = s.me || {};
      const mini = s.mini || {};
      const has = Number.isFinite(Number(m.elapsedMs)) && m.elapsedMs != null;
      const late = m.canAnswer === false && !has;
      const top = (Array.isArray(mini.top) ? mini.top.filter(Boolean) : []).slice(0, 3);
      const myNick = m.nickname ?? me?.nickname;
      if (fresh && !late) vibrate(has ? 80 : [40, 60, 40]);
      return h('div', { class: 'center mini-result' },
        h('span', { class: 'pill', text: `${qNo(s)} · 목표 ${secText(targetOf(mini))}초` }),
        has
          ? [
            h('div', { class: 'stop-mine' },
              h('span', { class: 'lbl', text: '내 기록' }),
              h('b', { text: `${recordText(m.elapsedMs)}초` }),
              h('span', { class: 'err', text: `오차 ${errorText(m.errorMs)}초` })),
            h('p', { class: 'sub', text: m.stopRank ? `${mini.recordCount ?? '?'}명 중 ${m.stopRank}위` : '' }),
            h('div', { class: 'gain', text: `+${fmt(m.gained ?? 0)}` }),
          ]
          : [
            h('div', {
              class: `result-mark ${late ? 'late' : 'no'}`,
              text: late ? '이번 순서는 진행 중에 입장해서 참여하지 못했어요' : '멈추지 못했어요',
            }),
            late ? h('p', { class: 'sub', text: '다음 순서부터 함께해요.' }) : h('div', { class: 'gain', text: '+0' }),
          ],
        top.length ? h('ol', { class: 'rank-list stop-top' }, top.map((r) => h('li', {
          class: has && r.nickname === myNick && r.rank === m.stopRank ? 'me' : '',
        },
        h('span', { class: 'r', text: `${r.rank}위` }),
        h('span', { class: 'n', text: r.nickname }),
        h('span', { class: 's', text: `${recordText(r.elapsedMs)} (${errorText(r.errorMs)})` })))) : null,
        h('p', { class: 'sub', text: m.rank ? `현재 ${m.rank}위 · 총 ${fmt(m.score ?? 0)}점` : `총 ${fmt(m.score ?? 0)}점` }));
    },
  },

  rps: {
    intro(s) {
      const num = h('div', { class: 'hero-num', text: '3' });
      startTimer((left) => {
        num.textContent = String(Math.max(1, Math.ceil(left / 1000)));
      });
      return h('div', { class: 'center' },
        h('span', { class: 'pill', text: qNo(s) }),
        num,
        h('h1', { text: '베팅 가위바위보' }),
        h('p', { class: 'sub pre', text: '내 점수를 걸고 한 판!\n이기면 건 만큼 얻고, 지면 건 만큼 잃어요.' }));
    },

    open(s) {
      const qi = s.questionIndex;
      const mine = miniPending(s, 'rps');
      const options = betOptionsOf(s.mini);
      const minStake = minStakeOf(s.mini);
      const score = s.me?.score ?? 0;
      // 확정된 값: 서버가 알려 준 내 선택(재접속 복구) → 방금 보낸 값 순.
      const sentHand = s.me?.hand ?? mine?.hand ?? null;
      const sentBet = s.me?.hand != null ? s.me.betPct : mine?.betPct ?? null;
      const submitted = sentHand != null;
      const isBlocked = blocked && blocked.questionIndex === qi;
      const timeUp = timeUpFor === qi;
      const late = s.me?.canAnswer === false && !submitted;
      const locked = submitted || isBlocked || timeUp || late;
      const draft = rpsDraft && rpsDraft.questionIndex === qi ? rpsDraft : { hand: null, betPct: null };
      const hand = submitted ? sentHand : draft.hand;
      const betPct = submitted ? sentBet : draft.betPct;
      const pick = (patch) => {
        if (locked) return;
        rpsDraft = { questionIndex: qi, hand: draft.hand, betPct: draft.betPct, ...patch };
        render();
      };
      const { timer, secs } = countdownBar(s);

      let status = '판돈과 손을 고른 뒤 확정해 주세요.';
      let warn = false;
      if (mine?.status === 'sending') status = '제출 중…';
      else if (submitted) status = '제출 완료! 결과를 기다려 주세요.';
      else if (late) status = '진행 중에 입장했어요. 다음 순서부터 참여해 주세요.';
      else if (isBlocked) {
        status = blocked.msg;
        warn = true;
      } else if (timeUp) {
        status = '시간이 끝났어요.';
        warn = true;
      }

      const chips = options.map((pct) => h('button', {
        class: `bet-chip${pct === betPct ? ' picked' : ''}`,
        type: 'button',
        disabled: locked,
        'aria-pressed': String(pct === betPct),
        onclick: () => pick({ betPct: pct }),
      },
      h('b', { text: betLabel(pct) }),
      h('small', { text: pct === 0 ? '0점' : `${fmt(stakePreview(score, pct, minStake))}점` })));

      const hands = HAND_ORDER.map((id) => h('button', {
        class: `hand-btn${id === hand ? ' picked' : ''}`,
        type: 'button',
        disabled: locked,
        'aria-pressed': String(id === hand),
        onclick: () => pick({ hand: id }),
      },
      h('span', { class: 'ico', 'aria-hidden': 'true', text: HANDS[id].icon }),
      h('span', { text: HANDS[id].label })));

      const ready = hand != null && betPct != null;
      const stake = ready ? stakePreview(score, betPct, minStake) : 0;
      const confirmText = submitted ? '제출 완료'
        : !ready ? '판돈과 손을 골라 주세요'
          // 판돈이 0이면(참가만, 또는 걸 점수가 없는 0점) "0점 걸고"라고 쓰지 않는다.
          : betPct === 0 || !stake ? `${HANDS[hand].label} · 점수 안 걸고 확정` : `${HANDS[hand].label} · ${fmt(stake)}점 걸고 확정`;

      return [
        h('div', { class: 'q-meta' }, h('span', { text: qNo(s) }), secs),
        timer,
        h('div', { class: 'rps-head' },
          h('h2', { text: '베팅 가위바위보' }),
          h('p', { text: `이기면 +판돈 · 지면 -판돈 · 비기면 그대로${minStakeNote(minStake)}` })),
        h('div', { class: 'bet-chips', role: 'group', 'aria-label': '판돈' }, chips),
        h('div', { class: 'hand-row', role: 'group', 'aria-label': '낼 손' }, hands),
        h('button', {
          class: 'btn primary big rps-confirm', type: 'button', text: confirmText,
          disabled: locked || !ready || !!mine,
          onclick: () => submitRps(qi, hand, betPct),
        }),
        h('p', { class: `status-line${warn ? ' warn' : ''}`, role: 'status', text: status }),
      ];
    },

    reveal(s, fresh) {
      const m = s.me || {};
      const mini = s.mini || {};
      const mineHand = handOf(m.hand);
      const house = handOf(mini.houseHand);
      const outcome = ['win', 'lose', 'tie'].includes(m.outcome) ? m.outcome : null;
      const late = m.canAnswer === false && !mineHand;
      if (fresh && !late) vibrate(outcome === 'win' ? 80 : [40, 60, 40]);
      const side = (label, hand) => h('div', { class: 'vs-side' },
        h('span', { class: 'lbl', text: label }),
        h('span', { class: 'ico', 'aria-hidden': 'true', text: hand ? hand.icon : '-' }),
        h('b', { text: hand ? hand.label : '안 냄' }));
      const o = mini.outcomes || {};
      return h('div', { class: 'center mini-result' },
        h('span', { class: 'pill', text: qNo(s) }),
        h('div', { class: 'vs-row' }, side('나', mineHand), h('span', { class: 'vs', text: 'VS' }), side('서버', house)),
        h('div', {
          class: `result-mark ${outcome === 'win' ? 'ok' : outcome === 'tie' ? 'tie' : late || !outcome ? 'late' : 'no'}`,
          text: outcome === 'win' ? '이겼어요!' : outcome === 'lose' ? '졌어요' : outcome === 'tie' ? '비겼어요'
            : late ? '이번 순서는 진행 중에 입장해서 참여하지 못했어요' : '손을 내지 못했어요',
        }),
        outcome
          ? h('div', { class: `gain${(m.gained ?? 0) < 0 ? ' neg' : ''}`, text: signedText(m.gained) })
          : h('p', { class: 'sub', text: late ? '다음 순서부터 함께해요.' : '점수는 그대로예요.' }),
        outcome ? h('p', { class: 'sub', text: m.betPct === 0 || !m.stake ? '점수를 걸지 않았어요' : `판돈 ${fmt(m.stake)}점 (${betLabel(Number(m.betPct))})` }) : null,
        h('p', { class: 'sub small', text: `전체: 승 ${o.win ?? 0}명 · 패 ${o.lose ?? 0}명 · 무 ${o.tie ?? 0}명` }),
        h('p', { class: 'sub', text: m.rank ? `현재 ${m.rank}위 · 총 ${fmt(m.score ?? 0)}점` : `총 ${fmt(m.score ?? 0)}점` }));
    },
  },
};

const VIEWS = {
  lobby(s) {
    return h('div', { class: 'center' },
      h('span', { class: 'pill', text: '입장 완료' }),
      h('div', { class: 'hero-nick', text: s.me?.nickname ?? me?.nickname ?? '' }),
      h('h1', { text: '곧 시작합니다' }),
      h('p', { class: 'sub pre', text: `큰 화면에 내 이름이 보이는지 확인해 주세요.\n현재 ${s.playerCount}명 참가 중` }));
  },

  intro(s) {
    if (kindOf(s) !== 'quiz') return MINI[kindOf(s)].intro(s);
    preloadImages(s.preload);
    const num = h('div', { class: 'hero-num', text: '3' });
    startTimer((left) => {
      num.textContent = String(Math.max(1, Math.ceil(left / 1000)));
    });
    return h('div', { class: 'center' },
      h('span', { class: 'pill', text: qNo(s) }),
      num,
      h('h1', { text: '준비하세요' }),
      h('p', { class: 'sub', text: '빨리 맞힐수록 점수가 높아요.' }));
  },

  open(s) {
    if (kindOf(s) !== 'quiz') return MINI[kindOf(s)].open(s);
    const q = questionOf(s);
    const mine = pending && pending.questionIndex === s.questionIndex ? pending : null;
    const answeredId = s.me?.answeredChoiceId ?? mine?.choiceId ?? null;
    const isBlocked = blocked && blocked.questionIndex === s.questionIndex;
    const timeUp = timeUpFor === s.questionIndex;
    // 문제가 열린 뒤에 입장하면 서버가 canAnswer:false 를 준다(이 문제는 답할 수 없다).
    const late = s.me?.canAnswer === false && answeredId == null;
    const locked = answeredId != null || isBlocked || timeUp || late;
    const hasImg = q.choices.some((c) => c.imageUrl);

    const bar = h('i');
    const timer = h('div', { class: 'timer', role: 'presentation' }, bar);
    const secs = h('span', { text: '' });
    const duration = s.durationMs || 1;
    if (timeUp) {
      bar.style.transform = 'scaleX(0)';
      secs.textContent = '0초';
    } else {
      startTimer((left) => {
        bar.style.transform = `scaleX(${Math.min(1, left / duration)})`;
        timer.classList.toggle('low', left < 5000);
        secs.textContent = `${Math.ceil(left / 1000)}초`;
      }, () => {
        // 시간이 끝나면 보기를 잠근다. 그리는 도중(남은 시간 0 으로 시작)에 불릴 수도 있으므로
        // 지금 그리기가 끝난 뒤에 다시 그린다. 그 사이 다음 단계로 넘어갔으면 아무것도 하지 않는다.
        const qi = s.questionIndex;
        queueMicrotask(() => {
          if (!joined || state?.phase !== 'open' || state.questionIndex !== qi || timeUpFor === qi) return;
          timeUpFor = qi;
          render();
        });
      });
    }

    let status = '';
    let warn = false;
    if (mine?.status === 'sending') status = '제출 중…';
    else if (answeredId != null) status = '제출 완료! 결과를 기다려 주세요.';
    else if (late) status = '진행 중에 입장했어요. 다음 문제부터 참여해 주세요.';
    else if (isBlocked) {
      status = blocked.msg;
      warn = true;
    } else if (timeUp) {
      status = '시간이 끝났어요.';
      warn = true;
    }

    const buttons = q.choices.map((c, i) => h('button', {
      class: `choice${c.id === answeredId ? ' picked' : ''}${c.imageUrl ? '' : ' txt-only'}${choiceSize(c.text)}`,
      type: 'button',
      dataset: { i },
      disabled: locked,
      onclick: () => submit(s.questionIndex, c.id),
    },
    h('span', { class: 'label-badge', text: LABELS[i] }),
    h('span', { class: 'c-main' }, imgEl(c.imageUrl, 'c-img', `보기 ${LABELS[i]}`), c.text ? h('span', { text: c.text }) : null)));

    const grid = h('div', { class: `choices${hasImg ? ' has-img' : ''}` }, buttons);
    if (hasImg) watchCuts(grid);
    return [
      h('div', { class: 'q-meta' }, h('span', { text: qNo(s) }), secs),
      timer,
      q.body?.text ? questionText(q.body.text) : null,
      imgEl(q.body?.imageUrl, 'q-img', '문제 이미지'),
      grid,
      h('p', { class: `status-line${warn ? ' warn' : ''}`, role: 'status', text: status }),
    ];
  },

  reveal(s, fresh) {
    if (kindOf(s) !== 'quiz') return MINI[kindOf(s)].reveal(s, fresh);
    const m = s.me || {};
    const q = questionOf(s);
    const idx = q.choices.findIndex((c) => c.id === s.correctChoiceId);
    const ans = q.choices[idx];
    const noAnswer = m.choiceId == null;
    // 문제가 열린 뒤(또는 정답 공개 뒤)에 입장해 이 문제에 답할 자격이 없었다.
    const late = m.canAnswer === false && noAnswer;
    if (fresh && !late) vibrate(m.correct ? 80 : [40, 60, 40]);
    return h('div', { class: 'center' },
      h('span', { class: 'pill', text: qNo(s) }),
      h('div', {
        class: `result-mark ${m.correct ? 'ok' : late ? 'late' : 'no'}`,
        text: m.correct ? '정답!'
          : late ? '이번 문제는 진행 중에 입장해서 참여하지 못했어요'
            : noAnswer ? '답을 못 냈어요' : '아쉬워요, 오답',
      }),
      late
        ? h('p', { class: 'sub', text: '다음 문제부터 함께해요.' })
        : h('div', { class: 'gain', text: `+${fmt(m.gained ?? 0)}` }),
      ans ? h('div', { class: 'answer-box' },
        h('span', { class: 'label-badge', text: LABELS[idx] }),
        imgEl(ans.imageUrl, '', '정답 이미지'),
        h('span', { text: ans.text ? `정답: ${ans.text}` : '정답' })) : null,
      h('p', { class: 'sub', text: m.rank ? `현재 ${m.rank}위 · 총 ${fmt(m.score ?? 0)}점` : `총 ${fmt(m.score ?? 0)}점` }));
  },

  leaderboard(s, fresh) {
    const myId = s.me?.playerId ?? me?.playerId;
    const ranking = Array.isArray(s.ranking) ? s.ranking.filter(Boolean) : [];
    const mine = ranking.find((r) => r.playerId === myId);
    const rank = s.me?.rank ?? mine?.rank;
    const delta = Math.trunc(Number(mine?.rankDelta)) || 0;
    const hero = h('div', { class: 'hero-num', text: rank ? `${rank}위` : '-' });
    // 순위가 바뀌었으면 큰 숫자가 직전 순위에서 현재 순위로 넘어간다(단계가 바뀐 첫 그리기에만).
    const prevRank = Number(rank) + delta;
    if (fresh && rank && delta !== 0 && prevRank >= 1 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      stopTimer = rollRank(hero, prevRank, Number(rank));
    }
    return [
      h('div', { class: 'center tight' },
        h('span', { class: 'pill', text: `${qNo(s)} 결과` }),
        hero,
        h('p', { class: 'sub', text: delta > 0 ? `${delta}계단 올랐어요` : delta < 0 ? `${-delta}계단 내려갔어요` : `총 ${s.playerCount}명 중` })),
      gapLine(gapInfo(ranking, myId)),
      rankList(ranking.slice(0, 5), myId),
    ];
  },

  podium(s) {
    const myNick = s.me?.nickname ?? me?.nickname;
    const revealed = (Array.isArray(s.revealed) ? s.revealed.filter(Boolean) : []).slice().sort((a, b) => a.rank - b.rank);
    const mine = revealed.find((r) => r.nickname === myNick);
    return h('div', { class: 'center' },
      h('span', { class: 'pill', text: '시상식' }),
      h('h1', { text: mine ? `축하합니다! ${mine.rank}위` : '큰 화면을 봐 주세요' }),
      h('p', { class: 'sub', text: mine ? '무대의 주인공이에요.' : '3위부터 차례로 발표합니다.' }),
      rankList(revealed, null, myNick));
  },

  final(s) {
    const myId = s.me?.playerId ?? me?.playerId;
    const ranking = Array.isArray(s.ranking) ? s.ranking.filter(Boolean) : [];
    const mine = ranking.find((r) => r.playerId === myId);
    const rank = mine?.rank ?? s.me?.rank;
    const list = rankList(ranking, myId);
    list.classList.add('scroll');
    return [
      h('div', { class: 'center tight' },
        h('span', { class: 'pill', text: '최종 순위' }),
        h('div', { class: 'hero-num', text: rank ? `${rank}위` : '-' }),
        h('p', { class: 'sub', text: rank ? `${rank}번째로 선물을 고릅니다 · ${fmt(mine?.score ?? s.me?.score ?? 0)}점` : '수고하셨습니다.' })),
      list,
    ];
  },
};

/**
 * 순위 숫자를 직전 순위로 잠깐 보여 준 뒤 현재 순위까지 넘긴다(약 1.2초).
 * 돌려주는 함수는 연출을 끊는다(화면을 다시 그릴 때 stop() 이 부르고, 새 화면은 현재 순위를 바로 그린다).
 */
function rollRank(node, from, to) {
  const HOLD_MS = 350;
  const ROLL_MS = 500;
  node.textContent = `${from}위`;
  node.classList.add('was');
  const t0 = performance.now();
  let raf = 0;
  const frame = (now) => {
    const t = Math.min(1, Math.max(0, (now - t0 - HOLD_MS) / ROLL_MS));
    node.textContent = `${Math.round(from + (to - from) * (1 - (1 - t) ** 3))}위`;
    if (t < 1) {
      raf = requestAnimationFrame(frame);
      return;
    }
    node.classList.remove('was');
    node.classList.add('landed');
  };
  raf = requestAnimationFrame(frame);
  return () => cancelAnimationFrame(raf);
}

/**
 * 순위 화면의 "앞사람과의 차이" 한 줄. 1위는 2위와의 차이를 보여 준다. 혼자면 줄이 없다.
 * 닉네임만 말줄임하고 앞뒤 글자(순위, 점수 차)는 줄이지 않는다.
 */
function gapLine(info) {
  if (!info) return null;
  const { other, gap, leading } = info;
  const and = andParticle(other.nickname);
  const tail = gap <= 0 ? `${and} 동점` : leading ? `${and} ${fmt(gap)}점 차로 선두` : ` · ${fmt(gap)}점 차`;
  return h('p', { class: `gap-line${leading ? ' lead' : ''}` },
    h('span', { text: `${!leading && gap > 0 ? '바로 앞 ' : ''}${other.rank}위 ` }),
    h('b', { class: 'n', text: other.nickname }),
    h('span', { text: tail }));
}

function rankList(rows, myId, myNick) {
  return h('ol', { class: 'rank-list' }, rows.map((r) => h('li', {
    class: (myId && r.playerId === myId) || (myNick && r.nickname === myNick) ? 'me' : '',
  },
  h('span', { class: 'r', text: `${r.rank}위` }),
  h('span', { class: 'n', text: r.nickname }),
  h('span', { class: 's', text: fmt(r.score) }))));
}

function viewEnded() {
  return h('div', { class: 'center' },
    h('h1', { text: '게임이 끝났어요' }),
    h('p', { class: 'sub', text: '참여해 주셔서 감사합니다.' }),
    h('button', {
      class: 'btn', type: 'button', text: '새 게임에 입장',
      onclick: () => {
        joined = false;
        leftGame = true;
        state = null;
        clearSaved();
        renderJoin();
      },
    }));
}

/**
 * 화면을 다시 그린다. 단계가 바뀐 첫 그리기(fresh)에만 등장 효과·진동을 쓴다.
 * 그리다 예외가 나도 여기서 막아 console.error 로 남기고, 다음 state 에서 처음부터 다시 그린다.
 */
function render() {
  if (!joined) return;
  try {
    draw();
  } catch (err) {
    console.error(`[play] 화면을 그리지 못했어요 (단계: ${state?.phase}, 문제: ${state?.questionIndex}):`, err);
    stop();
    renderedKey = '';
    renderedSig = '';
    try {
      app.classList.remove('fit');
      app.replaceChildren(h('div', { class: 'center' },
        h('h1', { text: '잠시만 기다려 주세요…' }),
        h('p', { class: 'sub', text: '화면을 표시하지 못했어요. 다음 단계에서 다시 나타납니다.' })));
    } catch { /* 안내조차 못 그리면 다음 state 를 기다린다 */ }
  }
}

function draw() {
  stop();
  // 문제 화면만 화면 높이에 딱 맞춘다(보기가 스크롤 없이 보이도록). 나머지 화면은 내용만큼 늘어난다.
  app.classList.toggle('fit', state?.phase === 'open');
  if (!state) {
    renderedKey = 'wait';
    renderedSig = '';
    app.replaceChildren(h('div', { class: 'center' }, h('h1', { text: '입장 완료' }), h('p', { class: 'sub', text: '잠시만 기다려 주세요…' })));
    return;
  }
  const s = state;
  const key = keyOf(s);
  const fresh = key !== renderedKey;
  if (s.phase === 'idle') {
    app.replaceChildren(viewEnded());
    renderedKey = key;
    renderedSig = sigOf(s);
    return;
  }
  const view = VIEWS[s.phase];
  const body = view ? view(s, fresh) : h('div', { class: 'center' }, h('p', { class: 'sub', text: '잠시만 기다려 주세요…' }));
  // 같은 단계를 다시 그릴 때 순위 목록·문제 문구를 보던 위치를 유지한다.
  const SCROLLERS = '.rank-list.scroll, .q-scroll';
  const scrollTop = fresh ? 0 : $(SCROLLERS, app)?.scrollTop || 0;
  app.replaceChildren(header(s), h('section', { class: `play-body${fresh ? ' enter' : ''}` }, body));
  if (scrollTop) {
    const list = $(SCROLLERS, app);
    if (list) list.scrollTop = scrollTop;
  }
  renderedKey = key;
  renderedSig = sigOf(s);
}

/** 같은 단계의 state 가 다시 왔을 때: 다시 그리지 않고 점수·남은 시간만 고친다. */
function refresh(s) {
  const score = $('.play-head .score', app);
  if (score) score.textContent = `${fmt(s.me?.score ?? 0)}점`;
  restartTimer?.();
}

/* ---------- 답 제출 ---------- */

async function submit(questionIndex, choiceId) {
  // 첫 제출이 확정이므로 응답을 기다리는 동안에도 다시 누를 수 없게 잠근다.
  if (pending && pending.questionIndex === questionIndex) return;
  if (!state || state.phase !== 'open' || state.questionIndex !== questionIndex) return;
  // 다시 연결됐어도 재입장이 끝나기 전에 보내면 서버가 NOT_JOINED 로 거절한다. 그동안은 끊긴 것으로 본다.
  if (!socket.connected || !linked) {
    toast('연결이 끊겨 있어요. 다시 연결되면 눌러 주세요.');
    return;
  }
  const mine = { questionIndex, choiceId, status: 'sending' };
  pending = mine;
  render();
  const res = await emitAck(socket, 'player:answer', { questionIndex, choiceId });
  const drop = () => {
    if (pending === mine) pending = null;
  };
  if (res.ok) {
    mine.status = 'ok';
    vibrate(30);
  } else if (res.error === 'ALREADY_ANSWERED') {
    // 이미 받은 답이 있다. 실제 선택은 다음 state 의 me.answeredChoiceId 가 알려 준다.
    mine.status = 'ok';
  } else if (res.error === 'TIMEOUT') {
    drop();
    toast('전송에 실패했어요. 다시 눌러 주세요.');
  } else {
    drop();
    const msg = {
      NOT_OPEN: '지금은 답할 수 없어요. 다음 문제부터 참여해 주세요.',
      NOT_JOINED: '입장 정보가 없어요. 화면을 새로고침해 주세요.',
      BAD_CHOICE: '보기를 다시 확인해 주세요.',
    }[res.error] || `답을 보내지 못했어요. (${res.error})`;
    if (res.error === 'BAD_CHOICE') toast(msg);
    else blocked = { questionIndex, msg };
  }
  if (state?.phase === 'open' && state.questionIndex === questionIndex) render();
}

/* ---------- 미니게임 제출 ---------- */

const MINI_ERRORS = {
  NOT_OPEN: '지금은 참여할 수 없어요. 다음 순서부터 참여해 주세요.',
  NOT_JOINED: '입장 정보가 없어요. 화면을 새로고침해 주세요.',
};

/** 응답을 화면 상태에 반영한다. 다시 보내야 하면(TIMEOUT) 'retry' 를 돌려준다. */
function settleMini(mine, res) {
  const drop = () => {
    if (pending === mine) pending = null;
  };
  if (res.ok || res.error === 'ALREADY_ANSWERED') {
    // 이미 받은 제출이 있으면 그것이 확정이다(실제 값은 다음 state 의 me 가 알려 준다).
    mine.status = 'ok';
    if (res.ok) vibrate(30);
  } else if (res.error === 'TIMEOUT') {
    return 'retry';
  } else {
    drop();
    if (res.error === 'BAD_INPUT') toast('보내지 못했어요. 다시 눌러 주세요.');
    else blocked = { questionIndex: mine.questionIndex, msg: MINI_ERRORS[res.error] || `보내지 못했어요. (${res.error})` };
  }
  return 'done';
}

const stillOpen = (questionIndex) => state?.phase === 'open' && state.questionIndex === questionIndex;

/** 7.77초 멈추기: 누른 순간의 경과 시간(정수 ms)을 한 번만 보낸다. */
async function stopPress(questionIndex, at) {
  // 첫 제출이 확정이다. 응답을 기다리는 동안에도 다시 누를 수 없다.
  if (pending && pending.questionIndex === questionIndex) return;
  if (!stillOpen(questionIndex) || kindOf(state) !== 'stop' || state.me?.stopped) return;
  const clock = stopClock.current();
  if (!clock || clock.qi !== questionIndex) return;
  if (!socket.connected) {
    toast('연결이 끊겨 있어요. 다시 연결되면 눌러 주세요.');
    return;
  }
  const elapsedMs = Math.max(0, Math.round(at - clock.t0));
  if (elapsedMs > clock.durationMs) return; // 시간 종료 뒤에 눌렸다
  const mine = { questionIndex, kind: 'stop', elapsedMs, status: 'sending' };
  pending = mine;
  render();
  // 응답이 없으면 같은 기록으로 다시 보낸다(먼저 보낸 것이 도착했다면 ALREADY_ANSWERED 로 끝난다).
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // 연결이 끊겨 있거나 재입장이 아직이면 끝날 때까지 기다렸다가 보낸다(시도 횟수로 세지 않는다).
    // 끊긴 채로 emit 하면 socket.io 가 쌓아 두었다가 재연결 때 player:join 보다 먼저 내보내
    // 서버가 NOT_JOINED 로 거절한다.
    while (!(await whenLinked(1000))) {
      if (pending !== mine || !stillOpen(questionIndex)) return;
    }
    if (pending !== mine || !stillOpen(questionIndex)) return;
    const res = await emitAckLinked('player:stop', { questionIndex, elapsedMs }, 4000);
    // 그래도 NOT_JOINED 가 오면(재입장과 엇갈렸다) 마지막 시도 전까지는 다시 보낸다.
    const again = res.error === 'NOT_JOINED' && attempt < 2;
    if (!again && settleMini(mine, res) === 'done') break;
    if (pending !== mine || !stillOpen(questionIndex)) return;
    if (attempt === 2) {
      pending = null;
      blocked = { questionIndex, msg: '기록을 보내지 못했어요. 연결 상태를 확인해 주세요.' };
    }
  }
  if (stillOpen(questionIndex)) render();
}

/** 베팅 가위바위보: 판돈 비율과 손을 한 번만 보낸다. */
async function submitRps(questionIndex, hand, betPct) {
  if (pending && pending.questionIndex === questionIndex) return;
  if (!stillOpen(questionIndex) || kindOf(state) !== 'rps') return;
  if (!HANDS[hand] || !Number.isFinite(betPct)) return;
  // 일반 문제 답과 같다: 재입장이 끝나기 전에는 끊긴 것으로 본다(보내면 NOT_JOINED 로 거절된다).
  if (!socket.connected || !linked) {
    toast('연결이 끊겨 있어요. 다시 연결되면 눌러 주세요.');
    return;
  }
  const mine = { questionIndex, kind: 'rps', hand, betPct, status: 'sending' };
  pending = mine;
  render();
  const res = await emitAck(socket, 'player:rps', { questionIndex, hand, betPct });
  if (settleMini(mine, res) === 'retry') {
    if (pending === mine) pending = null;
    toast('전송에 실패했어요. 다시 눌러 주세요.');
  }
  if (stillOpen(questionIndex)) render();
}

/* ---------- 시작 ---------- */

function onState(s) {
  if (!s || typeof s.phase !== 'string') return;
  // 멈추기 항목의 open state 를 처음 받은 순간에만 t0 를 잡는다(화면을 그리기 전, 받은 즉시).
  // 같은 항목의 state 가 다시 와도, 소켓이 잠깐 끊겼다 붙어도 고치지 않는다(새로고침하면 서버 경과 시간으로 다시 잡힌다).
  const clockStarted = stopClock.sync(s);
  if (rpsDraft && (s.phase !== 'open' || s.questionIndex !== rpsDraft.questionIndex)) rpsDraft = null;
  if (joined && !s.me && s.phase !== 'idle') {
    // 재입장 응답을 기다리는 중(재연결 직후 서버가 먼저 보내는 공통 state): 화면을 그대로 두고
    // 그 결과에 맡긴다. 곧 me 가 든 state 가 오거나, 입장 실패로 입장 화면이 뜬다.
    if (joining || retryTimer) return;
    // 입장한 줄 알고 있는데 state 에 me 가 없으면 서버가 이 참가자를 모른다는 뜻이다
    // (진행자가 새 게임을 만들었다).
    joined = false;
    state = null;
    clearSaved();
    draft.code = '';
    renderJoin('새 게임이 시작됐어요. 큰 화면의 코드로 다시 입장해 주세요.');
    return;
  }
  state = s;
  const remaining = Number(s.remainingMs) || 0;
  deadline = performance.now() + remaining;
  // 시간 종료 표시는 같은 문제가 아직 열려 있고 남은 시간이 없을 때만 유지한다.
  if (timeUpFor !== -1 && (s.phase !== 'open' || s.questionIndex !== timeUpFor || remaining > 0)) timeUpFor = -1;
  if (pending && (s.phase !== 'open' || s.questionIndex !== pending.questionIndex)) pending = null;
  if (blocked && s.questionIndex !== blocked.questionIndex) blocked = null;
  if (s.me) me = { ...me, playerId: s.me.playerId ?? me?.playerId, nickname: s.me.nickname ?? me?.nickname };
  // 입장 전(입장 화면)에는 받아만 둔다. 입장 응답이 오면 그때 그린다.
  if (!joined) return;

  // 다른 참가자의 입장·강퇴 때 서버는 같은 단계의 state 를 다시 보낸다. 내용이 그대로면 다시 그리지
  // 않는다(등장 효과가 되풀이되거나 고른 답 표시·스크롤 위치가 흔들리지 않게).
  // 로비는 참가자 수 문구가 바뀌므로 다시 그린다(같은 단계라 등장 효과는 없다).
  const same = !clockStarted && s.phase !== 'lobby' && s.phase !== 'idle' && keyOf(s) === renderedKey && sigOf(s) === renderedSig;
  if (!same) return void render();
  try {
    refresh(s);
  } catch (err) {
    console.error(`[play] 화면 갱신 중 오류 (단계: ${s.phase}), 다시 그립니다:`, err);
    renderedKey = '';
    render();
  }
}

async function init() {
  if (MOCK) mockSaved = (await loadMock()).mockSavedPlayer();
  renderJoin('');
  mountMock('player');
  try {
    socket = await openSocket('player');
  } catch {
    renderJoin('서버에 연결할 수 없어요. 새로고침해 주세요.');
    return;
  }
  socket.on('connect', guarded('play connect', onConnect));
  socket.on('disconnect', () => {
    setLinked(false);
    setBanner('연결이 끊겼어요. 다시 연결하는 중…');
  });
  socket.on('state', guarded('play state', onState));
  socket.on('kicked', guarded('play kicked', () => {
    joined = false;
    state = null;
    setLinked(false);
    clearTimeout(retryTimer);
    retryTimer = 0;
    markKicked();
    renderJoin('진행자가 내보냈어요.');
  }));
  if (socket.connected) onConnect();
}

init();
