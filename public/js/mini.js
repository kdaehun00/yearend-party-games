// 미니게임(7.77초 멈추기, 베팅 가위바위보) 화면이 같이 쓰는 값과 도우미.
// state.kind 가 없거나 모르는 값이면 일반 문제로 취급한다.
import { fmt } from './common.js';

export const kindOf = (s) => (s?.kind === 'stop' || s?.kind === 'rps' ? s.kind : 'quiz');

/** "문제 3 / 10". 미니게임 항목이면 "미니게임 3 / 10" (번호는 전체 항목 기준 그대로). */
export const itemNo = (s) => `${kindOf(s) === 'quiz' ? '문제' : '미니게임'} ${(Number(s.questionIndex) || 0) + 1} / ${s.questionCount ?? '?'}`;

/* ---------- 표기 ---------- */

/** ms → "7.77" (자리 수는 버림. 올라가는 타이머가 실제보다 앞서 보이지 않게). */
export function secText(ms, digits = 2) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '-';
  const unit = 10 ** (3 - digits);
  return (Math.floor(n / unit) * unit / 1000).toFixed(digits);
}

/** 기록 표기: 7812 → "7.812" */
export const recordText = (ms) => (Number.isFinite(Number(ms)) ? (Number(ms) / 1000).toFixed(3) : '-');

/** 오차 표기(부호 있음): 42 → "+0.042", -8 → "-0.008" */
export function errorText(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '-';
  return `${n < 0 ? '-' : '+'}${(Math.abs(n) / 1000).toFixed(3)}`;
}

/** 점수 증감 표기: 300 → "+300", -300 → "-300", 0 → "±0" */
export function signedText(n) {
  const v = Number(n) || 0;
  return v > 0 ? `+${fmt(v)}` : v < 0 ? `-${fmt(-v)}` : '±0';
}

/* ---------- 7.77초 멈추기: 이 단말의 시작 시각 ---------- */

/**
 * 멈추기 항목의 open state 를 처음 받은 순간의 시작 시각(t0, performance.now() 기준)을 한 번만 잡아 둔다.
 * 같은 항목의 state 가 다시 와도(다른 참가자 입장·강퇴 때 서버가 다시 보낸다) t0 를 고치지 않는다.
 * 소켓이 잠깐 끊겼다 붙어도 t0 는 그대로 둔다(누른 순간의 경과 시간이 이 단말의 처음 시작 시각 기준으로 유지된다).
 * 단계가 바뀌면 버리고, 다음 open state 에서 서버 경과 시간으로 다시 잡는다(새로고침한 경우도 같다).
 * reset() 은 직접 버릴 때 쓰는 함수이며, 지금은 부르는 곳이 없다.
 */
export function createStopClock() {
  let clock = null; // { qi, t0, durationMs }
  return {
    /** state 를 받은 즉시 부른다. t0 를 새로 잡았으면 true. */
    sync(s, now = performance.now()) {
      if (s?.phase !== 'open' || kindOf(s) !== 'stop') {
        clock = null;
        return false;
      }
      if (clock && clock.qi === s.questionIndex) return false;
      const durationMs = Math.max(0, Number(s.durationMs) || 0);
      const serverElapsed = Math.min(durationMs, Math.max(0, durationMs - (Number(s.remainingMs) || 0)));
      clock = { qi: s.questionIndex, t0: now - serverElapsed, durationMs };
      return true;
    },
    current: () => clock,
    reset() {
      clock = null;
    },
  };
}

/**
 * t0 부터 올라가는 타이머. 매 프레임 onTick(경과 ms, 가려야 하는지). durationMs 가 지나면 onDone 을 부르고 멈춘다.
 * 돌려주는 함수를 부르면 멈춘다.
 */
export function runStopwatch(clock, hideAfterMs, onTick, onDone) {
  let raf = 0;
  let stopped = false;
  const loop = () => {
    if (stopped) return;
    const elapsed = Math.max(0, performance.now() - clock.t0);
    if (elapsed >= clock.durationMs) {
      onTick(clock.durationMs, true);
      onDone?.();
      return;
    }
    onTick(elapsed, elapsed >= hideAfterMs);
    raf = requestAnimationFrame(loop);
  };
  loop();
  return () => {
    stopped = true;
    cancelAnimationFrame(raf);
  };
}

export const HIDDEN_DIGITS = '?.??';

/** 올라가는 타이머 숫자 칸을 고치는 onTick 을 만든다(글자가 바뀔 때만 DOM 을 건드린다). */
export function digitPainter(node) {
  let shown = '';
  return (elapsed, hidden) => {
    const text = hidden ? HIDDEN_DIGITS : secText(elapsed);
    if (text === shown) return;
    shown = text;
    node.textContent = text;
    node.classList.toggle('veiled', hidden);
  };
}

export const hideAfterOf = (mini) => (Number.isFinite(Number(mini?.hideAfterMs)) ? Math.max(0, Number(mini.hideAfterMs)) : 2000);
export const targetOf = (mini) => (Number(mini?.targetMs) > 0 ? Number(mini.targetMs) : 7770);

/* ---------- 베팅 가위바위보 ---------- */

export const HANDS = {
  scissors: { label: '가위', icon: '✌️' },
  rock: { label: '바위', icon: '✊' },
  paper: { label: '보', icon: '🖐️' },
};
export const HAND_ORDER = ['scissors', 'rock', 'paper'];
export const handOf = (id) => HANDS[id] || null;

const BEATS = { rock: 'scissors', scissors: 'paper', paper: 'rock' };
/** 화면 강조용(점수 계산은 서버가 한다): 'win' | 'lose' | 'tie' | null */
export function outcomeOf(hand, house) {
  if (!HANDS[hand] || !HANDS[house]) return null;
  if (hand === house) return 'tie';
  return BEATS[hand] === house ? 'win' : 'lose';
}

export const betOptionsOf = (mini) => {
  const list = Array.isArray(mini?.betOptions) ? mini.betOptions.map(Number).filter((n) => Number.isFinite(n) && n >= 0 && n <= 100) : [];
  return list.length ? list : [0, 25, 50, 100];
};
/** 0%가 아닌 판돈의 최소값. 0이면 최소 판돈이 없는 규칙이다(판돈은 점수 비례로만 정해지고 화면에도 드러내지 않는다). */
export const minStakeOf = (mini) => (Number(mini?.minStake) >= 0 ? Number(mini.minStake) : 0);
/** 규칙 안내 뒤에 붙이는 최소 판돈 문구. 최소 판돈이 0이면 빈 문자열. label 예: '최소 판돈', '최소' */
export const minStakeNote = (minStake, label = '최소 판돈') => (minStake > 0 ? ` (${label} ${fmt(minStake)}점)` : '');

export const betLabel = (pct) => (pct === 0 ? '참가만' : pct === 100 ? '올인' : `${pct}%`);

/** 예상 판돈(안내용). 실제 판돈은 서버가 마감 시점의 점수로 계산한다. */
export function stakePreview(score, betPct, minStake) {
  if (!betPct) return 0;
  return Math.max(Math.floor((Math.max(0, Number(score) || 0) * betPct) / 100), minStake);
}
