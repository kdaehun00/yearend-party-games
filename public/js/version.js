// 화면(정적 파일) 버전 감시의 판단 부분. 브라우저 전역을 쓰지 않는 순수 모듈이다
// (다른 모듈을 import 하지 않는다. node --test 에서 그대로 불러 검증한다).

const valid = (v) => typeof v === 'string' && v.length > 0;

/**
 * 서버의 화면 버전이 이 탭이 처음 받은 값과 다를 때 무엇을 할지 정한다.
 *
 * @param {string|null} baseline 이 탭이 처음 받은 버전
 * @param {string|null} current 방금 받은 버전
 * @param {string|null} reloadedFor 이 탭이 이미 새로고침한 적이 있는 버전(sessionStorage 기록)
 * @param {boolean} canRemember 새로고침한 버전을 기록할 수 있는지(sessionStorage 를 못 쓰면 false)
 * @returns {'ok'|'reload'|'warn'}
 *   ok      같은 버전이거나 판단할 수 없다(조회 실패 등) → 아무것도 하지 않는다
 *   reload  새 버전이다 → 기록하고 새로고침한다
 *   warn    이미 그 버전으로 새로고침했거나 기록할 수 없다 → 되풀이하지 않고 안내만 한다
 */
export function decide(baseline, current, reloadedFor, canRemember = true) {
  if (!valid(baseline) || !valid(current) || baseline === current) return 'ok';
  if (!canRemember || reloadedFor === current) return 'warn';
  return 'reload';
}
