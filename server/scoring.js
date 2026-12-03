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

module.exports = { scoreFor, clampElapsed, compareStanding, rankPlayers, BASE_SCORE, SPEED_SCORE };
