// 참가자 화면. state 스냅샷만으로 그린다(이벤트 순서에 의존하지 않는다).
import {
  $, h, MOCK, params, LABELS, openSocket, emitAck, countdownTo, setBanner, toast,
  imgEl, preloadImages, fmt, loadMock, mountMock, guarded, stateSignature,
} from './common.js';

const app = $('#app');
const STORE_KEY = 'yp.player';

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
};

let socket = null;
let mockSaved = null;
let joined = false;
let joining = false;
let retryTimer = 0; // 재입장 응답이 없어 다시 시도하려고 기다리는 중이면 0 이 아니다
let leftGame = false; // 게임 종료 화면에서 "새 게임 입장"을 누른 뒤
let state = null;
let me = null;
let deadline = 0; // performance.now() 기준
let stopTimer = null;
let pending = null; // { questionIndex, choiceId, status: 'sending' | 'ok' }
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
  if (MOCK) return mockSaved;
  try {
    const v = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (v && typeof v.code === 'string' && typeof v.playerToken === 'string') return v;
  } catch { /* 손상된 값은 무시 */ }
  return memSaved;
}
function save(v) {
  if (MOCK) return;
  memSaved = v;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(v));
  } catch { /* 사생활 보호 모드 등 */ }
}
function clearSaved() {
  if (MOCK) return;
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
  if (saved && !MOCK) save({ ...saved, kicked: true });
}

/* ---------- 입장 ---------- */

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
].join('|');

function renderJoin(msg = '') {
  stop();
  app.classList.remove('fit');
  renderedKey = 'join';
  renderedSig = '';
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
  if (saved && !saved.kicked && !leftGame && (MOCK || !urlCode || urlCode === saved.code)) {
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

const qNo = (s) => `문제 ${(Number(s.questionIndex) || 0) + 1} / ${s.questionCount ?? '?'}`;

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

const VIEWS = {
  lobby(s) {
    return h('div', { class: 'center' },
      h('span', { class: 'pill', text: '입장 완료' }),
      h('div', { class: 'hero-nick', text: s.me?.nickname ?? me?.nickname ?? '' }),
      h('h1', { text: '곧 시작합니다' }),
      h('p', { class: 'sub pre', text: `큰 화면에 내 이름이 보이는지 확인해 주세요.\n현재 ${s.playerCount}명 참가 중` }));
  },

  intro(s) {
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

  leaderboard(s) {
    const myId = s.me?.playerId ?? me?.playerId;
    const ranking = Array.isArray(s.ranking) ? s.ranking.filter(Boolean) : [];
    const mine = ranking.find((r) => r.playerId === myId);
    const rank = s.me?.rank ?? mine?.rank;
    const delta = mine?.rankDelta || 0;
    return [
      h('div', { class: 'center tight' },
        h('span', { class: 'pill', text: `${qNo(s)} 결과` }),
        h('div', { class: 'hero-num', text: rank ? `${rank}위` : '-' }),
        h('p', { class: 'sub', text: delta > 0 ? `${delta}계단 올랐어요` : delta < 0 ? `${-delta}계단 내려갔어요` : `총 ${s.playerCount}명 중` })),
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
  if (!socket.connected) {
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

/* ---------- 시작 ---------- */

function onState(s) {
  if (!s || typeof s.phase !== 'string') return;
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
  const same = s.phase !== 'lobby' && s.phase !== 'idle' && keyOf(s) === renderedKey && sigOf(s) === renderedSig;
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
  socket.on('disconnect', () => setBanner('연결이 끊겼어요. 다시 연결하는 중…'));
  socket.on('state', guarded('play state', onState));
  socket.on('kicked', guarded('play kicked', () => {
    joined = false;
    state = null;
    clearTimeout(retryTimer);
    retryTimer = 0;
    markKicked();
    renderJoin('진행자가 내보냈어요.');
  }));
  if (socket.connected) onConnect();
}

init();
