// 진행자 화면 (프로젝터 1080p). state 스냅샷 + players / progress 이벤트로 그린다.
import {
  $, h, MOCK, PREVIEW, LABELS, api, loginView, openSocket, emitAck, countdownTo, setBanner, toast,
  imgEl, preloadImages, fmt, confetti, sfx, loadMock, mountMock, guarded, stateSignature,
} from './common.js';
import {
  kindOf, itemNo, recordText, errorText, signedText, secText, createStopClock, runStopwatch, digitPainter,
  hideAfterOf, targetOf, HANDS, HAND_ORDER, handOf, outcomeOf, betOptionsOf, minStakeOf, minStakeNote, betLabel,
} from './mini.js';
import { planBoard } from './board.js';

const app = $('#app');

let socket = null;
let state = null;
let players = null; // players 이벤트를 받기 전에는 null
let progress = null; // { questionIndex, answered, total }
let deadline = 0;
let stopTimer = null;
let restartTimer = null; // 지금 화면의 카운트다운을 새 마감 시각으로 다시 거는 함수(intro/open 에만 있다)
// 화면에 실제로 그려진 단계와 그 내용. 그리다 실패하면 비워 두어 다음 state 에서 처음부터 다시 그린다.
let renderedKey = '';
let renderedSig = '';
let busy = false;
let footMsg = '';
let drawerOpen = false;
let asking = null; // 화면 안 확인 창: { title, detail, okLabel, event }
let menuOpen = false; // 상단 "게임 메뉴"(게임 종료·새 게임 만들기)가 펼쳐져 있는지
let board = null; // 진행 중인 순위표 연출: { start, finish }. 연출이 끝나면 null
let autoDeadline = 0; // 정답 공개 뒤 서버가 순위표로 넘기는 시각(performance.now 기준). 예정이 없으면 0
let autoTotal = 1; // 그 자동 전환의 전체 길이(ms). 정답 공개 state 를 처음 받았을 때의 남은 시간
let holdUntil = 0; // 자동 전환이 걸린 정답 공개에서 순위표로 넘어온 직후, 이 시각까지의 "다음"은 받지 않는다
let mockQr = '';
let tickKey = ''; // 카운트다운 효과음을 이미 낸 "단계:숫자"
const seenPlayers = new Set(); // 로비에서 새로 들어온 이름만 등장 효과를 준다
// 7.77초 멈추기의 시작 시각(t0). open state 를 처음 받은 순간 한 번만 잡는다.
const stopClock = createStopClock();

function stop() {
  stopTimer?.();
  stopTimer = null;
  restartTimer = null;
  // 순위표 연출 중에 화면을 다시 그리면 그 자리에서 최종 상태로 끝낸다.
  board?.finish();
  board = null;
}

/** 현재 deadline 까지 카운트다운을 건다. 같은 단계의 state 가 다시 오면 restartTimer 로 마감만 고친다. */
function startTimer(onTick) {
  restartTimer = () => {
    stopTimer?.();
    stopTimer = countdownTo(deadline, onTick);
  };
  restartTimer();
}

const keyOf = (s) => `${s.phase}:${s.questionIndex}:${s.step ?? ''}`;

/**
 * 참가자 수(입장 인원 기준, 연결이 끊겨도 줄지 않는다). players 목록을 받았으면 그 길이를 쓰고,
 * 아직 못 받았으면 state.playerCount 를 쓴다. 서버는 입장·강퇴 때 둘 다 다시 보낸다.
 */
const playerCount = (s) => (players ? players.length : s.playerCount ?? 0);

/* ---------- 진행 조작 ---------- */

function nextAction(s) {
  switch (s.phase) {
    case 'idle': return { label: '게임 만들기', event: 'host:create' };
    case 'lobby': return { label: '퀴즈 시작', event: 'host:next' };
    case 'intro':
      return { label: { stop: '곧 타이머가 시작됩니다', rps: '곧 가위바위보를 시작합니다' }[kindOf(s)] || '곧 문제가 나옵니다', event: null };
    case 'open':
      return { label: { stop: '기록 받는 중…', rps: '베팅 받는 중…' }[kindOf(s)] || '답변 받는 중…', event: null };
    // 일반 문제는 서버가 잠시 뒤 순위표로 넘긴다(autoNextMs). 버튼은 그 전에 바로 넘길 때 쓴다.
    case 'reveal': return { label: autoOf(s) ? '지금 순위 보기' : '순위 보기', event: 'host:next' };
    case 'leaderboard':
      return { label: s.questionIndex + 1 >= s.questionCount ? '시상식으로' : kindOf(s) === 'quiz' ? '다음 문제' : '다음으로', event: 'host:next' };
    case 'podium':
      return { label: ['3위 발표', '2위 발표', '1위 발표', '전체 순위 보기'][s.step] || '다음', event: 'host:next' };
    default: return { label: '', event: null };
  }
}

/** 정답 공개 화면에 자동 전환이 걸려 있는지. 미니게임이거나 꺼져 있으면(옛 서버 포함) 필드가 없다. */
const autoOf = (s) => s.phase === 'reveal' && Number.isFinite(s.autoNextMs) && s.autoNextMs >= 0;
// 자동 전환이 걸린 정답 공개에서 순위표로 넘어온 직후에는 "다음"을 이만큼 받지 않는다(서버가 넘겼든 내가 넘겼든).
// 전환 시각 앞뒤로 겹쳐 누른 입력이 순위표 연출을 끊거나 순위표를 건너뛰어 다음 문제로 가는 것을 막는다.
const AUTO_HOLD_MS = 800;

const HOST_ERRORS = {
  EMPTY_QUIZ: '등록된 문제가 없습니다. 어드민(/admin)에서 문제를 먼저 등록하세요.',
  TIMEOUT: '서버 응답이 없습니다. 다시 눌러 주세요.',
};

async function send(event, payload = {}) {
  if (busy || !socket?.connected) return;
  busy = true;
  footMsg = '';
  syncFoot();
  const res = await emitAck(socket, event, payload);
  // stale: 누른 사이에 단계가 이미 넘어갔다(자동 전환과 겹침). 서버가 넘기지 않았고, 알릴 것도 없다.
  if (!res.ok && !res.stale) footMsg = HOST_ERRORS[res.error] || `요청을 처리하지 못했습니다. (${res.error})`;
  // 키 반복·연타로 단계를 두 번 넘기지 않도록 잠깐 더 잠근다.
  setTimeout(() => {
    busy = false;
    syncFoot();
  }, 400);
}

/**
 * 잠금 상태와 안내 문구만 아래 막대에 반영한다. 화면 전체를 다시 그리면 방금 시작한
 * 단계의 연출(등장 효과, 카운트다운 효과음)이 끊기므로 여기서는 render() 를 쓰지 않는다.
 */
function syncFoot() {
  const foot = $('.host-bottom');
  if (!foot || !state) return;
  const msg = $('.msg', foot);
  if (msg) msg.textContent = footMsg;
  const canNext = !!nextAction(state).event;
  for (const btn of foot.querySelectorAll('button')) {
    btn.disabled = busy || (btn.id === 'next' && !canNext);
  }
}

function goNext() {
  if (!state) return;
  if (performance.now() < holdUntil) return;
  // 순위표 연출 중의 첫 "다음"은 서버에 보내지 않고 연출만 건너뛴다. 한 번 더 누르면 다음 단계로 간다.
  if (board) {
    board.finish();
    return;
  }
  const act = nextAction(state);
  if (!act.event) return;
  // 보고 누른 단계·문항을 함께 보낸다. 그 사이 서버가 넘어갔으면 서버가 무시한다(stale).
  if (act.event === 'host:next') {
    send(act.event, { from: state.phase, ...(Number.isInteger(state.questionIndex) ? { questionIndex: state.questionIndex } : {}) });
  } else send(act.event);
}

async function kick(p) {
  if (!window.confirm(`"${p.nickname}" 참가자를 내보낼까요? 다시 들어올 수 없습니다.`)) return;
  const res = await emitAck(socket, 'host:kick', { playerId: p.playerId });
  if (!res.ok) toast(`내보내지 못했습니다. (${res.error})`);
}

/* ---------- 확인 창 ---------- */

/** 게임을 지우는 조작은 화면 안 확인 창을 거친다(서버는 확인 없이 바로 지운다). */
function ask(question) {
  asking = question;
  menuOpen = false;
  render();
}

function closeAsk() {
  if (!asking) return;
  asking = null;
  render();
}

function confirmDialog() {
  const { title, detail, okLabel, event } = asking;
  return h('div', {
    class: 'confirm-back',
    onclick: (e) => {
      if (e.target === e.currentTarget) closeAsk();
    },
  },
  h('div', { class: `confirm card${asking.shown ? ' again' : ''}`, role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'confirm-title', 'aria-describedby': 'confirm-detail' },
    h('h2', { id: 'confirm-title', text: title }),
    h('p', { id: 'confirm-detail', text: detail }),
    h('div', { class: 'confirm-actions' },
      h('button', { class: 'btn', id: 'confirm-cancel', type: 'button', text: '취소', onclick: closeAsk }),
      h('button', {
        class: 'btn danger', id: 'confirm-ok', type: 'button', text: okLabel,
        onclick: () => {
          asking = null;
          render();
          send(event);
        },
      }))));
}

/* ---------- 게임 메뉴 (진행 중 종료 · 새 게임) ---------- */

const MENU_PHASES = new Set(['lobby', 'intro', 'open', 'reveal', 'leaderboard', 'podium']);
/** 최종 순위 화면은 아래 막대의 버튼을 그대로 쓴다. 미리보기에는 지울 게임이 없다. */
const hasMenu = (s) => !PREVIEW && MENU_PHASES.has(s.phase);

/** 메뉴만 펼치고 접는다. 화면을 다시 그리지 않아 진행 중인 연출·타이머를 건드리지 않는다. */
function setMenu(open) {
  menuOpen = open;
  const list = $('#game-menu');
  if (list) list.hidden = !open;
  $('#game-menu-btn')?.setAttribute('aria-expanded', String(open));
}

function gameMenu(s) {
  const n = playerCount(s);
  const started = s.phase !== 'lobby';
  const lost = started
    ? `참가자 ${n}명의 점수와 순위가 모두 사라집니다.`
    : n > 0 ? `입장한 참가자 ${n}명이 모두 나가게 됩니다.` : '참가 코드가 사라집니다.';
  const item = (label, cls, question) => h('button', {
    class: `btn${cls}`, type: 'button', role: 'menuitem', text: label, onclick: () => ask(question),
  });
  return h('div', { class: 'menu-wrap' },
    h('button', {
      class: 'btn small', id: 'game-menu-btn', type: 'button', text: '게임 메뉴',
      'aria-haspopup': 'menu', 'aria-controls': 'game-menu', 'aria-expanded': String(menuOpen),
      onclick: () => setMenu(!menuOpen),
    }),
    h('div', { class: 'game-menu card', id: 'game-menu', role: 'menu', 'aria-label': '게임 메뉴', hidden: !menuOpen },
      item('게임 종료', ' danger', {
        title: started ? '진행 중인 게임을 종료할까요?' : '게임을 종료할까요?',
        detail: `${lost} 되돌릴 수 없습니다.`,
        okLabel: '게임 종료',
        event: 'host:end',
      }),
      item('새 게임 만들기', '', {
        title: started ? '진행 중인 게임을 끝내고 새 게임을 만들까요?' : '이 게임을 닫고 새 게임을 만들까요?',
        detail: `${lost} 참가자는 새 참가 코드로 다시 입장해야 합니다. 되돌릴 수 없습니다.`,
        okLabel: '새 게임 만들기',
        event: 'host:create',
      })));
}

/* ---------- 순위표 연출 ---------- */

const BOARD_LIMIT = 5; // 큰 화면에 보이는 행 수
// 연출 시각(ms, 순위표가 그려진 순간 기준). 전체가 3.5초를 넘지 않게 잡는다(1위 강조 0.7초 포함 약 3.3초).
const BOARD_T = { count: 550, countMs: 850, move: 1550, moveMs: 1000, calm: 250 };
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const easeOut = (t) => 1 - (1 - t) ** 3;

function boardRow(r) {
  const row = {
    r,
    rank: h('span', { class: 'r' }),
    delta: h('span', { class: 'd' }),
    gain: h('span', { class: 'g' }),
    score: h('span', { class: 's' }),
  };
  row.li = h('li', {}, row.rank, row.delta, h('span', { class: 'n', text: r.nickname }), row.gain, row.score);
  return row;
}

/** 행을 최종 상태(현재 순위·점수·변동)로 채운다. */
function paintBoardRow(row) {
  const { r } = row;
  const d = r.rankDelta;
  row.li.className = r.to < 3 ? 'top' : '';
  row.rank.textContent = `${r.rank}위`;
  row.delta.className = `d${d > 0 ? ' up' : d < 0 ? ' down' : ''}`;
  row.delta.textContent = d > 0 ? `▲ ${d}` : d < 0 ? `▼ ${-d}` : '-';
  // 베팅 가위바위보에서는 점수를 잃을 수 있다.
  row.gain.className = `g${r.gained < 0 ? ' neg' : ''}`;
  row.gain.textContent = r.gained > 0 ? `+${fmt(r.gained)}` : r.gained < 0 ? signedText(r.gained) : '';
  row.score.textContent = fmt(r.score);
}

/**
 * 순위표 연출: 직전 순서·직전 점수로 등장 → 얻은 점수가 붙으며 점수가 오르내림 → 행이 새 자리로 이동
 * → 순위 번호·▲▼ 갱신. 행은 처음부터 최종 순서로 배치해 두고 transform 으로 직전 자리에 옮겨 놓았다가 푼다.
 * 밀려나는 행은 목록 위에 겹쳐 두어(absolute) 목록 높이를 늘리지 않는다.
 */
function boardShow(ol, rows, rest, moved) {
  const timers = [];
  let raf = 0;
  let ended = false;
  const at = (ms, fn) => timers.push(setTimeout(() => {
    if (!ended) fn();
  }, ms));
  const clearFx = (row) => {
    row.li.classList.remove('rise', 'fall', 'out');
    row.li.style.transform = '';
    row.li.style.animationDelay = '';
  };

  // 등장: 직전 순위·직전 점수. 얻은 점수는 자리만 잡아 두고 숨긴다.
  ol.classList.add('live');
  rest?.classList.add('wait');
  for (const row of rows) {
    const { r } = row;
    paintBoardRow(row);
    row.li.className = `${r.from < 3 ? 'top' : ''}${r.leaves ? ' ghost' : ''}${r.enters ? ' out' : ''}`.trim();
    row.rank.textContent = `${r.prevRank}위`;
    row.delta.className = 'd';
    row.delta.textContent = '';
    row.gain.classList.add('hide');
    row.score.textContent = fmt(r.prevScore);
  }

  function count() {
    const t0 = performance.now();
    const moving = rows.filter((row) => row.r.gained !== 0);
    for (const row of moving) {
      row.gain.classList.remove('hide');
      row.gain.classList.add('pop');
    }
    const frame = (now) => {
      const t = Math.min(1, (now - t0) / BOARD_T.countMs);
      const k = easeOut(t);
      for (const row of moving) row.score.textContent = fmt(Math.round(row.r.prevScore + row.r.gained * k));
      if (t < 1) raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
  }

  function move(place) {
    ol.classList.add('moving');
    for (const row of rows) {
      const { r } = row;
      row.li.classList.toggle('top', r.to < 3);
      row.li.classList.toggle('out', r.leaves);
      if (r.to < r.from) row.li.classList.add('rise');
      else if (r.to > r.from) row.li.classList.add('fall');
      row.li.style.transform = place(row, false);
    }
  }

  /** 최종 상태. fx 가 true 면(끝까지 본 경우) 바뀐 순위 번호·▲▼ 와 새 1위에 짧은 강조를 준다. */
  function land(fx) {
    if (ended) return;
    ended = true;
    timers.forEach(clearTimeout);
    cancelAnimationFrame(raf);
    if (!fx) {
      // 건너뛰기·다시 그리기: 전환 없이 바로 최종 상태로 둔다.
      ol.classList.remove('moving');
      ol.classList.add('done');
    }
    for (const row of rows) {
      const { r } = row;
      if (r.leaves) {
        row.li.remove();
        continue;
      }
      clearFx(row);
      paintBoardRow(row);
      if (!fx) continue;
      if (r.rankDelta !== 0) row.delta.classList.add('pop');
      if (r.rank !== r.prevRank) row.rank.classList.add('pop');
      if (moved && r.to === 0 && r.from !== 0) row.li.classList.add('crown');
    }
    rest?.classList.remove('wait');
    if (board === handle) board = null;
  }

  const handle = {
    /** 화면에 붙은 뒤에 부른다(행 높이를 재야 한다). */
    start() {
      const stay = rows.filter((row) => !row.r.leaves);
      const first = stay[0]?.li;
      const step = stay.length > 1 ? stay[1].li.offsetTop - first.offsetTop : first?.offsetHeight || 0;
      if (!first || !(step > 0)) return land(false); // 잴 수 없으면(화면에 없음) 연출 없이 최종 상태
      const base = first.offsetTop;
      const slot = (i) => Math.min(i, BOARD_LIMIT); // 화면 밖 자리는 목록 바로 아래 한 칸으로 모은다
      const place = (row, before) => {
        const { r } = row;
        const i = slot(before ? r.from : r.to);
        return `translateY(${r.leaves ? base + i * step : (i - r.to) * step}px)`;
      };
      for (const row of rows) {
        row.li.style.transform = place(row, true);
        row.li.style.animationDelay = `${(BOARD_LIMIT - 1 - slot(row.r.from)) * 30}ms`;
      }
      at(BOARD_T.count, count);
      if (moved) {
        at(BOARD_T.move, () => move(place));
        at(BOARD_T.move + BOARD_T.moveMs, () => land(true));
      } else at(BOARD_T.count + BOARD_T.countMs + BOARD_T.calm, () => land(true));
      return undefined;
    },
    finish: () => land(false),
  };
  return handle;
}

/* ---------- 단계별 화면 ---------- */

const qNo = itemNo; // 일반 문제는 "문제 N / M", 미니게임 항목은 "미니게임 N / M"

/** state.question 이 없거나 모양이 달라도 그리다 죽지 않게 정리한다. */
const questionOf = (s) => ({
  body: s.question?.body || {},
  choices: Array.isArray(s.question?.choices) ? s.question.choices.filter(Boolean) : [],
});

const answeredText = (s) => {
  const pg = (progress && progress.questionIndex === s.questionIndex ? progress : null) || s.progress;
  const label = { stop: '멈춤', rps: '제출' }[kindOf(s)] || '답변';
  return `${label} ${pg?.answered ?? 0} / ${pg?.total ?? playerCount(s)}`;
};

// 글자 수에 따라 글씨 크기를 줄인다(서버 한도: 문제 500자, 보기 100자).
const sizeClass = (text, steps) => {
  const n = [...String(text ?? '')].length;
  return n > steps[2] ? ' xxlong' : n > steps[1] ? ' xlong' : n > steps[0] ? ' long' : '';
};

function questionBody(q) {
  const text = q.body?.text || '';
  return h('div', { class: 'q-body' },
    text ? h('p', { class: `q-text${sizeClass(text, [45, 120, 250])}`, text }) : null,
    imgEl(q.body?.imageUrl, 'q-img', '문제 이미지'));
}

function choiceGrid(q, decorate) {
  const hasImg = q.choices.some((c) => c.imageUrl);
  const grid = h('div', { class: `h-choices${hasImg ? ' has-img' : ''}${hasImg && q.body?.imageUrl ? ' with-body-img' : ''}` });
  grid.style.setProperty('--n', String(q.choices.length));
  q.choices.forEach((c, i) => {
    const node = h('div', { class: `h-choice choice${sizeClass(c.text || '', [28, 60, 1000])}`, dataset: { i } },
      h('span', { class: 'label-badge', text: LABELS[i] }),
      h('span', { class: 'c-main' }, imgEl(c.imageUrl, 'c-img', `보기 ${LABELS[i]}`), c.text ? h('span', { text: c.text }) : null));
    decorate?.(node, c);
    grid.append(node);
  });
  return grid;
}

/* ---------- 미니게임 화면 ---------- */

/** 3·2·1 숫자. 같은 숫자에 효과음은 한 번만 낸다(중간에 화면을 다시 그려도 3·2·1 이 모두 울리게). */
function introNumber(s) {
  const num = h('div', { class: 'huge-num', text: '3' });
  let shown = 0;
  startTimer((left) => {
    const n = Math.max(1, Math.ceil(left / 1000));
    if (n === shown) return;
    shown = n;
    num.textContent = String(n);
    const key = `${s.questionIndex}:${n}`;
    if (key !== tickKey) {
      tickKey = key;
      sfx.play('tick');
    }
  });
  return num;
}

/** 지금 그린 단계가 그대로일 때만 실행한다(연출용 지연 효과음). */
function later(s, ms, fn) {
  const key = keyOf(s);
  setTimeout(() => {
    if (state && keyOf(state) === key && renderedKey === key) fn();
  }, ms);
}

function stopRecords(records) {
  const n = records.length;
  const cols = n <= 10 ? 1 : n <= 22 ? 2 : n <= 42 ? 3 : 4;
  const perCol = Math.max(1, Math.ceil(n / cols));
  // 한 줄 높이는 글자 크기의 약 2.05배. 목록 높이(약 37rem)에 한 열이 다 들어가게 글자를 줄인다.
  const fs = Math.max(0.78, Math.min(1.9, 37 / (perCol * 2.05)));
  const ol = h('ol', { class: `stop-records${cols === 1 ? ' single' : ''}` }, records.map((r) => h('li', { class: r.rank <= 3 ? 'top' : '' },
    h('span', { class: 'r', text: `${r.rank}위` }),
    h('span', { class: 'n' },
      h('span', { text: r.nickname }),
      r.source === 'server' ? h('span', { class: 'src', title: '참가자 화면의 기록이 허용 범위를 벗어나 서버가 받은 시각으로 계산했습니다.', text: '서버 측정' }) : null),
    h('span', { class: 't', text: `${recordText(r.elapsedMs)}초` }),
    h('span', { class: `e${Number(r.errorMs) === 0 ? ' zero' : ''}`, text: errorText(r.errorMs) }),
    h('span', { class: 'g', text: `+${fmt(r.gained ?? 0)}` }))));
  ol.style.setProperty('--cols', String(cols));
  ol.style.setProperty('--fs', `${fs.toFixed(2)}rem`);
  return ol;
}

const MINI = {
  stop: {
    intro(s) {
      return h('div', { class: 'fill hcenter' },
        h('span', { class: 'kicker', text: qNo(s) }),
        introNumber(s),
        h('h1', { class: 'mini-title', text: `${secText(targetOf(s.mini))}초에 멈춰라` }),
        h('p', { class: 'sub', text: '타이머 숫자는 2초 뒤에 가려집니다. 휴대폰의 "멈춰!" 버튼을 준비하세요' }));
    },

    open(s, fresh) {
      if (fresh) sfx.play('go');
      const clock = stopClock.current();
      const digits = h('div', { class: 'stop-digits', text: '0.00' });
      const note = h('p', { class: 'sub', text: '숫자가 가려져도 타이머는 계속 갑니다. 한 번만 누를 수 있어요' });
      if (clock) {
        // t0 기준으로 그리므로 화면을 다시 그려도 타이머는 처음부터 다시 시작하지 않는다.
        stopTimer = runStopwatch(clock, hideAfterOf(s.mini), digitPainter(digits), () => {
          note.textContent = '시간 종료! 기록을 집계합니다';
        });
      }
      return h('div', { class: 'fill mini-wrap' },
        h('div', { class: 'q-bar' },
          h('span', { text: qNo(s) }),
          h('span', { class: 'spacer' }),
          h('span', { class: 'answered', id: 'answered', text: answeredText(s) })),
        h('div', { class: 'hcenter stop-live' },
          h('p', { class: 'stop-goal' }, '목표 ', h('b', { text: secText(targetOf(s.mini)) }), '초'),
          digits,
          note));
    },

    reveal(s, fresh) {
      if (fresh) sfx.play('reveal');
      const mini = s.mini || {};
      const records = Array.isArray(mini.records) ? mini.records.filter(Boolean) : [];
      const none = Number(mini.noRecordCount) || 0;
      return h('div', { class: 'fill mini-wrap' },
        h('div', { class: 'q-bar' },
          h('span', { text: `${qNo(s)} · 기록 공개` }),
          h('span', { class: 'stop-goal' }, '목표 ', h('b', { text: recordText(targetOf(mini)) }), '초'),
          h('span', { class: 'spacer' }),
          h('span', { class: 'answered', text: `기록 ${records.length}명${none ? ` · 미기록 ${none}명` : ''}` })),
        records.length
          ? stopRecords(records)
          : h('div', { class: 'hcenter' }, h('p', { class: 'sub', text: '기록을 남긴 참가자가 없습니다.' })));
    },
  },

  rps: {
    intro(s) {
      return h('div', { class: 'fill hcenter' },
        h('span', { class: 'kicker', text: qNo(s) }),
        introNumber(s),
        h('h1', { class: 'mini-title', text: '베팅 가위바위보' }),
        h('p', { class: 'sub', text: '내 점수를 걸고 서버와 한 판! 휴대폰에서 판돈과 손을 고르세요' }));
    },

    open(s, fresh) {
      if (fresh) sfx.play('go');
      const mini = s.mini || {};
      const bar = h('i');
      const timer = h('div', { class: 'timer' }, bar);
      const secs = h('span', { class: 'secs', text: '' });
      const duration = s.durationMs || 1;
      startTimer((left) => {
        bar.style.transform = `scaleX(${Math.min(1, left / duration)})`;
        timer.classList.toggle('low', left < 5000);
        secs.textContent = String(Math.ceil(left / 1000));
      });
      return h('div', { class: 'fill mini-wrap' },
        h('div', { class: 'q-bar' },
          h('span', { text: qNo(s) }),
          timer,
          secs,
          h('span', { class: 'answered', id: 'answered', text: answeredText(s) })),
        h('div', { class: 'hcenter rps-live' },
          h('h1', { class: 'mini-title', text: '베팅 가위바위보' }),
          h('div', { class: 'rps-hands' }, HAND_ORDER.map((id) => h('div', { class: 'rps-hand' },
            h('span', { class: 'ico', 'aria-hidden': 'true', text: HANDS[id].icon }),
            h('b', { text: HANDS[id].label })))),
          h('p', { class: 'sub', text: '휴대폰에서 판돈과 손을 고르고 "확정"을 누르세요. 확정하면 바꿀 수 없습니다' }),
          h('div', { class: 'rps-rules' },
            h('span', { class: 'win', text: '이기면 +판돈' }),
            h('span', { class: 'lose', text: '지면 -판돈' }),
            h('span', { text: '비기면 그대로' }),
            h('span', { text: `판돈 ${betOptionsOf(mini).map(betLabel).join(' · ')}${minStakeNote(minStakeOf(mini), '최소')}` }))));
    },

    reveal(s, fresh) {
      const mini = s.mini || {};
      const house = handOf(mini.houseHand);
      const hands = mini.hands || {};
      const o = mini.outcomes || {};
      const movers = Array.isArray(mini.movers) ? mini.movers.filter(Boolean) : [];
      const winners = movers.filter((m) => m.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, 5);
      const losers = movers.filter((m) => m.delta < 0).sort((a, b) => a.delta - b.delta).slice(0, 5);
      if (fresh) {
        // "가위… 바위… 보!" 에 맞춰 세 번 울리고 서버의 손이 나올 때 공개음을 낸다.
        sfx.play('tick');
        later(s, 550, () => sfx.play('tick'));
        later(s, 1100, () => sfx.play('tick'));
        later(s, 1700, () => sfx.play('reveal'));
      }
      const moverList = (title, rows, cls) => h('div', { class: `movers ${cls}` },
        h('h3', { text: title }),
        rows.length
          ? h('ol', {}, rows.map((m) => h('li', {},
            h('span', { class: 'ico', 'aria-hidden': 'true', text: handOf(m.hand)?.icon ?? '' }),
            h('span', { class: 'n', text: m.nickname }),
            h('span', { class: 'd', text: signedText(m.delta) }))))
          : h('p', { class: 'none', text: '없음' }));
      const OUTCOME_TEXT = { win: '승', lose: '패', tie: '무' };
      return h('div', { class: 'fill mini-wrap' },
        h('div', { class: 'q-bar' },
          h('span', { text: `${qNo(s)} · 결과 공개` }),
          h('span', { class: 'spacer' }),
          h('span', { class: 'answered after-house', text: `승 ${o.win ?? 0} · 패 ${o.lose ?? 0} · 무 ${o.tie ?? 0} · 미제출 ${o.none ?? 0}` })),
        h('div', { class: 'rps-result' },
          h('div', { class: 'rps-house' },
            h('div', { class: 'chant', 'aria-hidden': 'true' }, h('span', { text: '가위' }), h('span', { text: '바위' }), h('span', { text: '보!' })),
            h('div', { class: 'house-hand' },
              h('span', { class: 'ico', 'aria-hidden': 'true', text: house ? house.icon : '?' }),
              h('b', { text: house ? `서버는 ${house.label}` : '서버의 손을 받지 못했습니다' }))),
          h('div', { class: 'rps-stats' },
            h('div', { class: 'hand-counts' }, HAND_ORDER.map((id) => {
              const result = outcomeOf(id, mini.houseHand);
              return h('div', { class: `hand-count ${result || ''}` },
                h('span', { class: 'ico', 'aria-hidden': 'true', text: HANDS[id].icon }),
                h('b', { text: HANDS[id].label }),
                h('span', { class: 'cnt', text: `${Number(hands[id]) || 0}명` }),
                result ? h('span', { class: 'tag', text: OUTCOME_TEXT[result] }) : null);
            })),
            h('div', { class: 'movers-row' },
              moverList('많이 딴 사람', winners, 'up'),
              moverList('많이 잃은 사람', losers, 'down')))));
    },
  },
};

const VIEWS = {
  idle() {
    return h('div', { class: 'fill hcenter' },
      h('span', { class: 'kicker', text: 'YEAR-END PARTY' }),
      h('h1', { text: '송년회 스피드 퀴즈' }),
      h('p', { class: 'sub', text: '진행 중인 게임이 없습니다. "게임 만들기"를 누르면 참가 코드가 나옵니다.' }));
  },

  lobby(s) {
    const list = players || [];
    const cloud = h('div', { class: `name-cloud${list.length > 70 ? ' lots' : list.length > 40 ? ' many' : ''}` },
      list.map((p) => {
        const isNew = !seenPlayers.has(p.playerId);
        seenPlayers.add(p.playerId);
        return h('span', { class: `name-chip${p.connected === false ? ' off' : ''}${isNew ? ' new' : ''}` },
          h('span', { text: p.nickname }),
          h('button', { type: 'button', title: '내보내기', 'aria-label': `${p.nickname} 내보내기`, text: '×', onclick: () => kick(p) }));
      }));
    if (!list.length) {
      cloud.append(h('p', {
        class: 'empty-note',
        text: s.playerCount > 0 ? `${s.playerCount}명이 입장했습니다.` : '휴대폰으로 QR을 찍거나 주소에 접속해 코드를 입력하세요.',
      }));
    }
    const qrSrc = MOCK ? mockQr : `/api/host/qr.svg?code=${encodeURIComponent(s.code ?? '')}`;
    return h('div', { class: 'fill lobby' },
      h('div', { class: 'lobby-join' },
        h('img', { class: 'qr', src: qrSrc, alt: '참가용 QR 코드' }),
        h('p', { class: 'url', text: String(s.joinUrl ?? '').replace(/^https?:\/\//, '') }),
        h('span', { class: 'kicker', text: '참가 코드' }),
        h('div', { class: 'code', text: s.code ?? '----' })),
      h('div', { class: 'lobby-players' },
        h('h2', {}, '참가자 ', h('b', { text: `${playerCount(s)}명` })),
        cloud));
  },

  intro(s) {
    if (kindOf(s) !== 'quiz') return MINI[kindOf(s)].intro(s);
    preloadImages(s.preload);
    const num = h('div', { class: 'huge-num', text: '3' });
    let shown = 0;
    startTimer((left) => {
      const n = Math.max(1, Math.ceil(left / 1000));
      if (n !== shown) {
        shown = n;
        num.textContent = String(n);
        // 같은 숫자에 한 번만 울린다. 중간에 화면을 다시 그려도 3·2·1 이 모두 울려야 한다.
        const key = `${s.questionIndex}:${n}`;
        if (key !== tickKey) {
          tickKey = key;
          sfx.play('tick');
        }
      }
    });
    return h('div', { class: 'fill hcenter' },
      h('span', { class: 'kicker', text: qNo(s) }),
      num,
      h('p', { class: 'sub', text: '휴대폰 화면을 준비하세요' }));
  },

  open(s, fresh) {
    if (kindOf(s) !== 'quiz') return MINI[kindOf(s)].open(s, fresh);
    if (fresh) sfx.play('go');
    const q = questionOf(s);
    const bar = h('i');
    const timer = h('div', { class: 'timer' }, bar);
    const secs = h('span', { class: 'secs', text: '' });
    const duration = s.durationMs || 1;
    startTimer((left) => {
      bar.style.transform = `scaleX(${Math.min(1, left / duration)})`;
      timer.classList.toggle('low', left < 5000);
      secs.textContent = String(Math.ceil(left / 1000));
    });
    return h('div', { class: 'fill q-wrap' },
      h('div', { class: 'q-bar' },
        h('span', { text: qNo(s) }),
        timer,
        secs,
        h('span', { class: 'answered', id: 'answered', text: answeredText(s) })),
      questionBody(q),
      choiceGrid(q));
  },

  reveal(s, fresh) {
    if (kindOf(s) !== 'quiz') return MINI[kindOf(s)].reveal(s, fresh);
    if (fresh) sfx.play('reveal');
    const q = questionOf(s);
    const counts = s.counts || {};
    const max = Math.max(1, ...q.choices.map((c) => Number(counts[c.id]) || 0));
    const total = q.choices.reduce((sum, c) => sum + (Number(counts[c.id]) || 0), 0);
    return h('div', { class: 'fill q-wrap' },
      h('div', { class: 'q-bar' },
        h('span', { text: `${qNo(s)} · 정답 공개` }),
        h('span', { class: 'spacer' }),
        h('span', { class: 'answered', id: 'p-total', dataset: { total }, text: `응답 ${total} / ${playerCount(s)}` })),
      questionBody(q),
      choiceGrid(q, (node, c) => {
        const n = Number(counts[c.id]) || 0;
        const fill = h('span', { class: 'fillbar' });
        fill.style.width = `${Math.round((n / max) * 100)}%`;
        node.prepend(fill);
        const ok = c.id === s.correctChoiceId;
        node.classList.add(ok ? 'correct' : 'dim');
        if (ok) node.append(h('span', { class: 'tag', text: '정답' }));
        node.append(h('span', { class: 'count', text: `${n}명` }));
      }));
  },

  leaderboard(s, fresh) {
    const plan = planBoard(s.ranking, BOARD_LIMIT);
    const rows = plan.rows.map(boardRow);
    const stay = rows.filter((row) => !row.r.leaves);
    const ol = h('ol', {}, stay.map((row) => row.li));
    const rest = plan.total > stay.length
      ? h('p', { class: 'rest', text: `외 ${plan.total - stay.length}명 · 내 순위는 휴대폰에서 확인하세요` })
      : null;
    // 단계가 바뀐 첫 그리기에만, 점수나 자리가 달라진 행이 있을 때만 연출한다.
    // 같은 state 재전송·다시 그리기·"동작 줄이기" 설정에서는 최종 상태를 바로 그린다.
    const live = fresh && !reducedMotion() && rows.some((row) => row.r.gained !== 0 || row.r.from !== row.r.to);
    if (live) {
      ol.append(...rows.filter((row) => row.r.leaves).map((row) => row.li));
      board = boardShow(ol, rows, rest, plan.moved);
    } else {
      stay.forEach((row, i) => {
        paintBoardRow(row);
        row.li.style.animationDelay = `${(stay.length - 1 - i) * 60}ms`;
      });
    }
    return h('div', { class: 'fill board' }, h('h1', { text: `${qNo(s)} 순위` }), ol, rest);
  },

  podium(s, fresh) {
    const step = Number(s.step) || 0;
    const revealed = Array.isArray(s.revealed) ? s.revealed.filter(Boolean) : [];
    if (fresh) {
      sfx.play(step === 3 ? 'fanfare' : 'step');
      if (step === 3) confetti(9000);
    }
    const pod = (rank) => {
      const r = revealed.find((x) => x.rank === rank);
      return h('div', { class: `pod r${rank}${r ? ' shown' : ''}` },
        h('div', { class: `who${r ? '' : ' hidden'}`, text: r ? r.nickname : '?' }),
        h('div', { class: 'pts', text: r ? `${fmt(r.score)}점` : '' }),
        h('div', { class: 'block', text: String(rank) }));
    };
    const title = ['시상식을 시작합니다', '3위', '2위', '우승을 축하합니다'][step] || '시상식';
    return h('div', { class: 'fill podium' },
      h('span', { class: 'kicker', text: 'AWARDS' }),
      h('h1', { text: title }),
      h('div', { class: 'podium-row' }, pod(2), pod(1), pod(3)));
  },

  final(s, fresh) {
    if (fresh) confetti(5000);
    const ranking = Array.isArray(s.ranking) ? s.ranking.filter(Boolean) : [];
    const n = ranking.length;
    const cols = n <= 10 ? 1 : n <= 24 ? 2 : n <= 45 ? 3 : n <= 72 ? 4 : 5;
    const perCol = Math.max(1, Math.ceil(n / cols));
    const fs = Math.max(0.95, Math.min(2, 34 / (perCol * 1.95)));
    const ol = h('ol', {}, ranking.map((r) => h('li', { class: r.rank <= 3 ? 'top' : '' },
      h('span', { class: 'r', text: `${r.rank}위` }),
      h('span', { class: 'n', text: r.nickname }),
      h('span', { class: 's', text: fmt(r.score) }))));
    ol.style.setProperty('--cols', String(cols));
    ol.style.setProperty('--fs', `${fs.toFixed(2)}rem`);
    return h('div', { class: 'fill final' },
      h('div', { class: 'final-head' },
        h('h1', { text: '최종 순위' }),
        h('p', { text: '이 순서대로 선물을 고릅니다 (1위부터)' })),
      ol);
  },
};

/* ---------- 틀 ---------- */

function drawer() {
  const list = players || [];
  return h('aside', { class: 'drawer' },
    h('h2', {}, `참가자 ${list.length}명`,
      h('button', {
        class: 'btn small', type: 'button', text: '닫기',
        onclick: () => {
          drawerOpen = false;
          render();
        },
      })),
    list.length
      ? h('ul', {}, list.map((p) => h('li', {},
        h('span', { class: `dot${p.connected === false ? ' off' : ''}`, title: p.connected === false ? '연결 끊김' : '연결됨' }),
        h('span', { class: 'n', text: p.nickname }),
        h('button', { class: 'btn small danger', type: 'button', text: '내보내기', onclick: () => kick(p) }))))
      : h('p', { class: 'muted', text: '참가자 목록을 아직 받지 못했습니다.' }));
}

/**
 * 정답 공개 화면 아래 막대의 "n초 뒤 순위표". 남은 시간은 서버가 준 autoNextMs 로 잡은 autoDeadline 까지다.
 * 시간이 다 돼도 화면은 스스로 넘어가지 않는다(서버의 leaderboard state 를 기다린다. 버튼은 계속 쓸 수 있다).
 */
function autoNote() {
  const text = h('span', { class: 'auto-text' });
  const bar = h('i');
  let shown = -1;
  const tick = (left) => {
    bar.style.transform = `scaleX(${Math.min(1, left / autoTotal)})`;
    const n = Math.ceil(left / 1000);
    if (n === shown) return;
    shown = n;
    text.textContent = n > 0 ? `${n}초 뒤 순위표` : '곧 순위표';
  };
  // 같은 정답 공개 state 가 다시 오면(참가자 입장·강퇴) 새 예정 시각으로 다시 건다.
  restartTimer = () => {
    stopTimer?.();
    stopTimer = countdownTo(autoDeadline, tick);
  };
  restartTimer();
  return h('span', { class: 'auto-note', id: 'auto-note' }, text, h('span', { class: 'auto-bar', 'aria-hidden': 'true' }, bar));
}

/**
 * 화면 전체를 다시 그린다. 단계가 바뀐 첫 그리기(fresh)에만 등장 효과·효과음·색종이를 쓰고,
 * 같은 단계를 다시 그릴 때는 연출 없이 내용만 바꾼다.
 * 그리다 예외가 나도 여기서 막아 console.error 로 남기고, 다음 state 에서 처음부터 다시 그린다.
 */
function render() {
  if (!state) return;
  const s = state;
  try {
    draw(s);
  } catch (err) {
    console.error(`[host] 화면을 그리지 못했습니다 (단계: ${s.phase}, 문제: ${s.questionIndex}):`, err);
    stop();
    renderedKey = '';
    renderedSig = '';
  }
}

function draw(s) {
  stop();
  const key = keyOf(s);
  const fresh = key !== renderedKey;
  const act = nextAction(s);
  const inGame = s.phase !== 'idle';

  const sound = h('button', {
    class: 'btn small', type: 'button', text: sfx.enabled ? '효과음 켜짐' : '효과음 꺼짐',
    onclick: () => {
      sfx.enabled = !sfx.enabled;
      render();
    },
  });
  if (!hasMenu(s)) menuOpen = false;
  const menu = hasMenu(s) ? gameMenu(s) : null;
  const top = h('header', { class: 'host-top' },
    h('span', { class: 'title', text: s.title || '송년회 스피드 퀴즈' }),
    h('span', { class: 'spacer' }),
    inGame && s.phase !== 'lobby' && s.code ? h('span', { class: 'chip' }, '참가 코드 ', h('b', { text: s.code })) : null,
    inGame ? h('span', { class: 'chip', id: 'p-count', text: `참가자 ${playerCount(s)}명` }) : null,
    inGame ? h('button', {
      class: 'btn small', type: 'button', text: '참가자 관리',
      onclick: () => {
        drawerOpen = !drawerOpen;
        render();
      },
    }) : null,
    menu,
    sound);

  // 단계 화면을 만들다 실패해도 위·아래 막대(다음 단계 버튼)는 살려 진행이 막히지 않게 한다.
  const view = VIEWS[s.phase];
  let body;
  let failed = false;
  try {
    body = view ? view(s, fresh) : h('div', { class: 'fill hcenter' }, h('p', { class: 'sub', text: `알 수 없는 단계: ${s.phase}` }));
  } catch (err) {
    console.error(`[host] ${s.phase} 화면을 만들지 못했습니다 (문제: ${s.questionIndex}):`, err);
    stop();
    failed = true;
    body = h('div', { class: 'fill hcenter' },
      h('p', { class: 'sub', text: '이 화면을 표시하지 못했습니다. 진행은 계속할 수 있습니다.' }));
  }
  const stage = h('section', { class: `stage${fresh ? ' enter' : ' static'}` }, body);

  const foot = h('footer', { class: 'host-bottom' }, h('span', { class: 'msg', role: 'alert', text: footMsg }));
  if (s.phase === 'final') {
    foot.append(
      h('button', {
        class: 'btn danger', type: 'button', text: '게임 종료', disabled: busy,
        onclick: () => ask({
          title: '게임을 종료할까요?',
          detail: '참가자 화면의 순위도 사라집니다. 되돌릴 수 없습니다.',
          okLabel: '게임 종료',
          event: 'host:end',
        }),
      }),
      h('button', {
        class: 'btn', type: 'button', text: '새 게임 만들기', disabled: busy,
        onclick: () => ask({
          title: '현재 게임을 끝내고 새 게임을 만들까요?',
          detail: '지금 게임의 참가자와 순위가 모두 사라집니다. 되돌릴 수 없습니다.',
          okLabel: '새 게임 만들기',
          event: 'host:create',
        }),
      }));
  } else {
    if (autoOf(s)) foot.append(autoNote());
    if (act.event) foot.append(h('span', { text: 'Space 또는 Enter' }));
    foot.append(
      h('button', {
        class: 'btn primary', id: 'next', type: 'button', text: act.label,
        disabled: !act.event || busy, onclick: goNext,
      }));
  }

  const focusId = document.activeElement?.id;
  app.classList.remove('plain');
  app.replaceChildren(top, stage, foot);
  if (drawerOpen && inGame) app.append(drawer());
  if (asking) {
    app.append(confirmDialog());
    // 확인 창이 떠 있는 동안 단계가 바뀌어 다시 그려도 등장 효과는 되풀이하지 않는다.
    asking.shown = true;
    // 처음 열릴 때는 "취소"에 포커스를 둔다(Enter·Space 를 잘못 눌러도 게임이 지워지지 않게).
    $(focusId === 'confirm-ok' ? '#confirm-ok' : '#confirm-cancel')?.focus();
  } else if (focusId === 'next') $('#next')?.focus();
  else if (focusId === 'game-menu-btn') $('#game-menu-btn')?.focus();
  // 순위표 연출은 화면에 붙은 뒤에 시작한다(행 위치를 재야 한다).
  board?.start();
  // 실패한 화면은 "그려진 것"으로 치지 않는다. 다음 state 가 오면 처음부터 다시 그린다.
  renderedKey = failed ? '' : key;
  renderedSig = failed ? '' : stateSignature(s);
}

/** 참가자 수가 들어가는 글자만 고친다(화면을 다시 그리지 않는다). */
function syncCounts() {
  if (!state) return;
  const chip = $('#p-count');
  if (chip) chip.textContent = `참가자 ${playerCount(state)}명`;
  const total = $('#p-total');
  if (total) total.textContent = `응답 ${total.dataset.total} / ${playerCount(state)}`;
  const answered = $('#answered');
  if (answered && state.phase === 'open') answered.textContent = answeredText(state);
}

/* ---------- 이벤트 ---------- */

function onState(s) {
  if (!s || typeof s.phase !== 'string') return;
  const prev = state;
  state = s;
  // 멈추기 항목의 open state 를 처음 받은 순간에만 t0 를 잡는다. 같은 항목의 state 가 다시 와도 고치지 않는다.
  const clockStarted = stopClock.sync(s);
  deadline = performance.now() + (Number(s.remainingMs) || 0);
  if (autoOf(s)) {
    autoDeadline = performance.now() + s.autoNextMs;
    if (!prev || keyOf(prev) !== keyOf(s) || !autoOf(prev)) autoTotal = Math.max(1, s.autoNextMs);
  } else autoDeadline = 0;
  if (prev && autoOf(prev) && s.phase === 'leaderboard' && s.questionIndex === prev.questionIndex) {
    holdUntil = performance.now() + AUTO_HOLD_MS;
  } else if (!prev || keyOf(prev) !== keyOf(s)) holdUntil = 0;
  if (s.phase === 'idle') {
    players = null;
    drawerOpen = false;
    seenPlayers.clear();
  }
  // 확인 창과 게임 메뉴는 같은 게임의 단계 전환(타이머·참가자 입장)으로는 닫지 않는다.
  // 게임이 끝났거나 다른 진행자 창에서 게임이 바뀌었을 때(참가 코드가 달라짐)만 닫는다.
  if (s.phase === 'idle' || (prev && prev.code !== s.code)) {
    asking = null;
    menuOpen = false;
    // 새 게임의 참가자 목록은 곧 players 이벤트로 온다. 그때까지 옛 이름을 보이지 않는다.
    if (prev && prev.phase !== 'idle' && s.phase !== 'idle') players = null;
  }
  if (s.phase !== 'open') progress = null;
  else if (s.progress) progress = { questionIndex: s.questionIndex, answered: s.progress.answered ?? 0, total: s.progress.total ?? 0 };

  // 입장·강퇴 때 서버는 같은 단계의 state 를 다시 보낸다. 내용이 그대로면 화면을 다시 그리지 않고
  // (등장 효과·효과음·색종이가 되풀이되지 않게) 참가자 수와 남은 시간만 고친다.
  // 로비는 이름 목록이 바뀌므로 늘 다시 그린다(새 이름에만 등장 효과가 붙는다).
  const same = prev && !clockStarted && s.phase !== 'lobby' && s.phase !== 'idle'
    && keyOf(s) === renderedKey && stateSignature(s) === renderedSig;
  if (!same) return void render();
  try {
    syncCounts();
    restartTimer?.();
    syncFoot();
  } catch (err) {
    console.error(`[host] 화면 갱신 중 오류 (단계: ${s.phase}), 다시 그립니다:`, err);
    renderedKey = '';
    render();
  }
}

function onKey(e) {
  if (e.key === 'Escape' && asking) {
    e.preventDefault();
    closeAsk();
    return;
  }
  if (e.key === 'Escape' && menuOpen) {
    e.preventDefault();
    setMenu(false);
    return;
  }
  if (e.key !== ' ' && e.key !== 'Enter') return;
  if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
  // 버튼·입력에 포커스가 있으면 브라우저 기본 동작(클릭)에 맡긴다. 두 번 넘어가는 것을 막는다.
  if (e.target instanceof Element && e.target.closest('button, input, textarea, select, a')) return;
  if (!state || drawerOpen || asking || menuOpen) return;
  e.preventDefault();
  goNext();
}

/** 메뉴 밖을 누르면 메뉴를 접는다. */
function onDocClick(e) {
  if (menuOpen && !(e.target instanceof Element && e.target.closest('.menu-wrap'))) setMenu(false);
}

async function start() {
  app.classList.remove('plain');
  app.replaceChildren(h('div', { class: 'stage' }, h('div', { class: 'fill hcenter' }, h('p', { class: 'sub', text: '서버에 연결하는 중…' }))));
  if (MOCK) mockQr = (await loadMock()).mockQrUrl();
  try {
    socket = await openSocket('host');
  } catch {
    setBanner('실시간 연결을 시작하지 못했습니다. 새로고침해 주세요.');
    return;
  }
  socket.on('connect', () => setBanner(null));
  socket.on('disconnect', () => setBanner('서버와 연결이 끊겼습니다. 다시 연결하는 중…'));
  socket.on('connect_error', async () => {
    // 쿠키가 만료됐으면 다시 로그인시키고, 아니면 자동 재연결을 기다린다.
    try {
      await api('GET', '/api/admin/session');
      setBanner('서버에 연결하지 못했습니다. 다시 시도하는 중…');
    } catch (err) {
      if (err.status === 401) showLogin(() => location.reload());
      else setBanner('서버에 연결하지 못했습니다. 다시 시도하는 중…');
    }
  });
  socket.on('state', guarded('host state', onState));
  socket.on('players', guarded('host players', (p) => {
    players = Array.isArray(p?.players) ? p.players.filter(Boolean) : [];
    if (!state) return;
    // 로비(이름 목록)와 참가자 관리 창은 다시 그린다. 같은 단계라 연출은 다시 시작되지 않는다.
    if (state.phase === 'lobby' || drawerOpen) return void render();
    // 문제·순위 화면은 숫자만 고친다.
    syncCounts();
  }));
  socket.on('progress', guarded('host progress', (p) => {
    if (!state || state.phase !== 'open') return;
    progress = { questionIndex: state.questionIndex, answered: p?.answered ?? 0, total: p?.total ?? 0 };
    const node = $('#answered');
    if (node) node.textContent = answeredText(state);
  }));
  document.addEventListener('keydown', onKey);
  document.addEventListener('click', onDocClick);
}

function showLogin(onSuccess) {
  stop();
  state = null;
  asking = null;
  menuOpen = false;
  renderedKey = '';
  renderedSig = '';
  setBanner(null);
  app.classList.add('plain');
  app.replaceChildren(loginView({ heading: '진행자 로그인', onSuccess }));
}

async function init() {
  mountMock('host');
  try {
    await api('GET', '/api/admin/session');
    start();
  } catch (err) {
    if (err.status === 401) showLogin(start);
    else {
      app.classList.add('plain');
      app.replaceChildren(h('div', { class: 'login-wrap' }, h('p', { class: 'form-msg', text: '서버에 연결할 수 없습니다. 새로고침해 주세요.' })));
    }
  }
}

init();
