'use strict';

// 점수와 순위 계산. 부수 효과 없는 순수 함수만 둔다.

const BASE_SCORE = 500;
const SPEED_SCORE = 500;

/**
 * 한 문제의 획득 점수.
 * 정답: round(500 + 500 * (1 - elapsedMs / durationMs)), 오답·미응답: 0.
 * elapsedMs는 [0, durationMs]로 자른다.
 */
function scoreFor(correct, elapsedMs, durationMs) {
  if (!correct) return 0;
  if (!(durationMs > 0)) return BASE_SCORE;
  const e = clampElapsed(elapsedMs, durationMs);
  return Math.round(BASE_SCORE + SPEED_SCORE * (1 - e / durationMs));
}

function clampElapsed(elapsedMs, durationMs) {
  const n = Number(elapsedMs);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, durationMs);
}

/**
 * 순위 비교. 공동 순위가 없도록 4단계로 가른다.
 * 1) 총점 높은 순 2) 정답 수 많은 순 3) 정답 문제 누적 응답 시간 짧은 순 4) 입장 빠른 순
 */
function compareStanding(a, b) {
  if (a.score !== b.score) return b.score - a.score;
  if (a.correctCount !== b.correctCount) return b.correctCount - a.correctCount;
  if (a.correctTimeMs !== b.correctTimeMs) return a.correctTimeMs - b.correctTimeMs;
  return a.joinOrder - b.joinOrder;
}

/**
 * players: [{ playerId, score, correctCount, correctTimeMs, joinOrder, ... }]
 * 반환: 순위순으로 정렬한 새 배열. 각 원소는 입력 객체의 얕은 복사 + rank(1부터, 중복 없음).
 */
function rankPlayers(players) {
  return [...players]
    .sort(compareStanding)
    .map((p, i) => ({ ...p, rank: i + 1 }));
}

// ------------------------------------------------------------------ 미니게임
// 규칙을 바꿀 때는 아래 상수만 고친다(화면은 state로 내려간 값을 그대로 쓴다).

/** 7.77초 멈추기: 가장 가까운 사람의 점수(상한)와 기록자 중 꼴찌의 점수. */
const STOP_MAX_SCORE = 600;
const STOP_MIN_SCORE = 300;
/** 7.77초 멈추기: 목표 시간 기본값·허용 범위(ms), 목표 시간 뒤 더 기다리는 시간, 타이머를 가리는 시점. */
const STOP_TARGET_DEFAULT_MS = 7770;
const STOP_TARGET_MIN_MS = 1000;
const STOP_TARGET_MAX_MS = 20000;
const STOP_EXTRA_MS = 5000;
const STOP_HIDE_AFTER_MS = 2000;
/**
 * 7.77초 멈추기: 클라이언트 측정값을 믿는 범위. (서버 경과 − 클라이언트 값)이 이 안이면 클라이언트 값을 쓴다.
 * 정상이라면 서버 수신이 조금 늦으므로 양수 쪽(지연)을 넓게, 음수 쪽(시계 오차)을 좁게 둔다.
 * 이 창 안에서는 보낸 값을 그대로 믿으므로 창이 넓을수록 값 조작의 여지가 커진다. 정직한 참가자의 전송 지연은
 * 보통 수십~200ms라고 보고 늦는 쪽을 400ms로 둔다(지연이 그보다 큰 참가자의 기록은 서버 측정값이 된다).
 */
const STOP_TOLERANCE_EARLY_MS = 100;
const STOP_TOLERANCE_LATE_MS = 400;

/**
 * 베팅 가위바위보: 판돈 선택지(현재 점수의 %)와 0이 아닌 판돈의 최소값. 올인을 막으려면 100을 뺀다.
 * 최소 판돈이 0이면 판돈은 내 점수 비례로만 정해진다(0점이면 걸 것이 없어 이겨도 변동이 없다).
 * 0보다 크게 두면 점수가 적은 사람도 그만큼은 걸게 되어(이기면 +최소 판돈, 져도 가진 점수까지만 잃는다) 추격 장치가 된다.
 */
const RPS_BET_OPTIONS = [0, 25, 50, 100];
const RPS_MIN_STAKE = 0;
const RPS_HANDS = ['rock', 'paper', 'scissors'];
/** 이기는 손 -> 지는 손 */
const RPS_BEATS = { rock: 'scissors', paper: 'rock', scissors: 'paper' };

/**
 * 7.77초 멈추기의 기록 확정. 클라이언트가 보낸 값이 서버가 잰 값과 허용 오차 안에서 맞으면 클라이언트 값,
 * 아니면 서버 값을 쓴다. 반환: { elapsedMs(정수), source: 'client' | 'server', lagMs(정수) }
 * lagMs = 서버가 잰 경과 − 채택한 기록. 서버 값을 썼으면 0, 클라이언트 값을 썼으면 허용 오차 범위 안의 값이다
 * (양수면 서버 수신이 그만큼 늦었다). 진행자용 기록에만 싣는다.
 */
function stopElapsed(clientMs, serverMs, durationMs) {
  const server = Math.round(clampElapsed(serverMs, durationMs));
  const client = Math.round(Number(clientMs));
  const diff = server - client;
  const trusted = Number.isFinite(client)
    && client >= 0 && client <= durationMs
    && diff >= -STOP_TOLERANCE_EARLY_MS && diff <= STOP_TOLERANCE_LATE_MS;
  return trusted
    ? { elapsedMs: client, source: 'client', lagMs: diff }
    : { elapsedMs: server, source: 'server', lagMs: 0 };
}

/**
 * 7.77초 멈추기 채점.
 * entries: [{ elapsedMs, ... }] (누른 사람만). 반환: 오차 절댓값 오름차순의 새 배열,
 * 각 원소는 입력의 얕은 복사 + errorMs(부호 있음, 양수면 늦게 누름) + rank + gained.
 * 점수 = round(MAX − (MAX − MIN) × (rank − 1) / (N − 1)), N = 1이면 MAX.
 * 오차 절댓값이 같으면 같은 순위·같은 점수이고 다음 순위는 건너뛴다(1, 1, 3). 동률 안의 순서는 입력 순서.
 */
function stopResults(entries, targetMs) {
  const sorted = entries
    .map((e, i) => ({ e, i, errorMs: e.elapsedMs - targetMs }))
    .sort((a, b) => Math.abs(a.errorMs) - Math.abs(b.errorMs) || a.i - b.i);
  const n = sorted.length;
  let rank = 0;
  return sorted.map((x, i) => {
    if (i === 0 || Math.abs(x.errorMs) !== Math.abs(sorted[i - 1].errorMs)) rank = i + 1;
    const gained = n <= 1
      ? STOP_MAX_SCORE
      : Math.round(STOP_MAX_SCORE - (STOP_MAX_SCORE - STOP_MIN_SCORE) * (rank - 1) / (n - 1));
    return { ...x.e, errorMs: x.errorMs, rank, gained };
  });
}

/** 베팅 가위바위보의 판돈. 0%면 0(참가만), 그 외에는 max(floor(점수 × % / 100), 최소 판돈). */
function rpsStake(score, betPct) {
  if (!(betPct > 0)) return 0;
  return Math.max(Math.floor(Math.max(0, score) * betPct / 100), RPS_MIN_STAKE);
}

/** 참가자 손과 서버 손의 승부: 'win' | 'lose' | 'tie' */
function rpsOutcome(hand, house) {
  if (hand === house) return 'tie';
  return RPS_BEATS[hand] === house ? 'win' : 'lose';
}

/** 점수 증감. 승 +판돈, 패 −min(판돈, 점수)(점수는 음수가 되지 않는다), 무·미제출 0. */
function rpsDelta(score, stake, outcome) {
  if (outcome === 'win') return stake;
  if (outcome === 'lose') return 0 - Math.min(stake, Math.max(0, score)); // 0 - x: 잃을 게 없을 때 -0이 아니라 0
  return 0;
}

module.exports = {
  scoreFor, clampElapsed, compareStanding, rankPlayers, BASE_SCORE, SPEED_SCORE,
  stopElapsed, stopResults, rpsStake, rpsOutcome, rpsDelta,
  STOP_MAX_SCORE, STOP_MIN_SCORE, STOP_TARGET_DEFAULT_MS, STOP_TARGET_MIN_MS, STOP_TARGET_MAX_MS,
  STOP_EXTRA_MS, STOP_HIDE_AFTER_MS, STOP_TOLERANCE_EARLY_MS, STOP_TOLERANCE_LATE_MS,
  RPS_BET_OPTIONS, RPS_MIN_STAKE, RPS_HANDS,
};
