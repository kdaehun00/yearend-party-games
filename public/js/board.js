// 순위표 연출 계획. 브라우저 전역을 쓰지 않는 순수 모듈이다(다른 모듈을 import 하지 않는다. node --test 에서 그대로 불러 검증한다).
//
// 서버 계약(leaderboard state 의 ranking[]): { rank, playerId, nickname, score, gained, rankDelta }
//   직전 순위 = rank + rankDelta, 직전 점수 = score - gained
// 첫 항목과 정답 공개 뒤 입장자는 rankDelta 가 0 으로 온다("변동 없음"과 구분되지 않는다).
// 강퇴자는 ranking 에서 빠지므로 직전 순위에 빈 번호·중복이 생길 수 있다.
// 그래서 직전 순위 값은 자리 번호로 쓰지 않고 정렬 키로만 쓴다.

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * @param {Array} ranking 서버가 준 순서 그대로(동률도 이 순서를 따른다)
 * @param {number} limit 화면에 보이는 행 수
 * @returns {{ rows: Array, total: number, moved: boolean }}
 *   rows: 연출에 등장하는 행(직전 또는 현재 상위 limit 명), 현재 자리 순.
 *     from / to  직전·현재 자리(0부터 연속). limit 이상이면 화면 밖이다.
 *     enters     직전에는 화면 밖이었다가 들어오는 행
 *     leaves     화면 밖으로 밀려나는 행
 *     prevRank / prevScore  등장할 때 보여 줄 직전 순위·직전 점수
 *   moved: 자리가 바뀌는 행이 하나라도 있는지
 */
export function planBoard(ranking, limit = 10) {
  const list = (Array.isArray(ranking) ? ranking : []).filter((r) => r && typeof r === 'object');
  const max = Math.max(0, Math.floor(num(limit)));
  const items = list.map((r, to) => {
    const rank = num(r.rank) || to + 1;
    const rankDelta = Math.trunc(num(r.rankDelta));
    const score = num(r.score);
    const gained = num(r.gained);
    return {
      playerId: r.playerId,
      nickname: r.nickname,
      rank,
      rankDelta,
      prevRank: rank + rankDelta,
      score,
      gained,
      prevScore: score - gained,
      from: to,
      to,
    };
  });
  // 직전 순서: 직전 순위 → 직전 점수(높은 쪽 먼저) → 현재 순서.
  [...items]
    .sort((a, b) => a.prevRank - b.prevRank || b.prevScore - a.prevScore || a.to - b.to)
    .forEach((it, i) => {
      it.from = i;
    });
  const rows = items
    .filter((it) => it.to < max || it.from < max)
    .map((it) => ({ ...it, enters: it.from >= max, leaves: it.to >= max }));
  return { rows, total: list.length, moved: rows.some((r) => r.from !== r.to) };
}

/**
 * 참가자 휴대폰 순위 화면의 "앞사람과의 차이". 서버가 준 ranking 순서(= 순위 순)에서 바로 앞 사람을 찾는다.
 * 1위는 앞사람이 없으므로 바로 뒤(2위)와의 차이를 돌려준다(leading = true).
 * @param {Array} ranking 서버가 준 순서 그대로
 * @param {string} myId 내 playerId
 * @returns {{ rank: number, total: number, other: { rank: number, nickname: string }, gap: number, leading: boolean } | null}
 *   gap 은 0 이상(0 이면 동점: 순위는 정답 시간으로 갈렸다). 혼자이거나 목록에 내가 없으면 null.
 */
export function gapInfo(ranking, myId) {
  const list = (Array.isArray(ranking) ? ranking : []).filter((r) => r && typeof r === 'object');
  if (myId == null || list.length < 2) return null;
  const i = list.findIndex((r) => r.playerId === myId);
  if (i < 0) return null;
  const leading = i === 0;
  const j = leading ? 1 : i - 1;
  const mine = list[i];
  const other = list[j];
  // 순위 번호는 서버 값을 쓴다. 값이 없을 때만 자리 번호로 대신한다.
  const rankOf = (r, at) => num(r.rank) || at + 1;
  return {
    rank: rankOf(mine, i),
    total: list.length,
    other: { rank: rankOf(other, j), nickname: String(other.nickname ?? '') },
    gap: Math.max(0, leading ? num(mine.score) - num(other.score) : num(other.score) - num(mine.score)),
    leading,
  };
}

// 숫자로 끝나는 닉네임은 읽는 소리로 받침을 가린다(영 일 이 삼 사 오 육 칠 팔 구).
const DIGIT_HAS_FINAL = [true, true, false, true, false, false, true, true, true, false];

/**
 * 닉네임 뒤에 붙일 조사 "과" / "와". 한글은 받침으로, 숫자는 읽는 소리로 가린다.
 * 그 밖의 글자(영문, 그림 문자 등)로 끝나면 "와"를 쓴다.
 */
export function andParticle(word) {
  const chars = [...String(word ?? '').trim()];
  const last = chars[chars.length - 1] || '';
  const code = last.codePointAt(0) ?? 0;
  if (code >= 0xac00 && code <= 0xd7a3) return (code - 0xac00) % 28 ? '과' : '와';
  if (last >= '0' && last <= '9') return DIGIT_HAS_FINAL[Number(last)] ? '과' : '와';
  return '와';
}
