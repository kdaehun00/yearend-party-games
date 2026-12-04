'use strict';

// 게임 상태 기계. 소켓과 분리해 두어 단위 테스트에서 가짜 시계로 돌릴 수 있다.
//
// 단계: idle -> lobby -> (intro -> open -> reveal -> leaderboard)* -> podium(step 0..3) -> final
//
// 내보내는 이벤트 (server/sockets.js가 받아 소켓으로 전달)
//   'broadcast'            모든 소켓에 역할별 state를 다시 보낼 것
//   'players'              host에 참가자 목록을 다시 보낼 것
//   'progress' {answered,total}
//   'kicked' playerId
//   'reset'                게임이 끝나거나 새로 만들어져 기존 참가자 연결 정보가 무효가 됨

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const {
  scoreFor, clampElapsed, rankPlayers,
  stopElapsed, stopResults, rpsStake, rpsOutcome, rpsDelta,
  STOP_TARGET_DEFAULT_MS, STOP_TARGET_MIN_MS, STOP_TARGET_MAX_MS, STOP_EXTRA_MS, STOP_HIDE_AFTER_MS,
  RPS_BET_OPTIONS, RPS_MIN_STAKE, RPS_HANDS,
} = require('./scoring');

const INTRO_MS = 3000;
const MAX_PLAYERS = 100;
const NICKNAME_MAX = 12;
const SNAPSHOT_VERSION = 1;
const SNAPSHOT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
// 마감 감시 타이머: intro/open 동안 이 간격으로 마감 시각을 다시 확인한다.
// 전환 타이머가 어떤 이유로든 실행되지 않았거나 전환 중 예외가 났을 때 문제에 갇히지 않게 하는 방어 장치다.
const WATCHDOG_INTERVAL_MS = 1000;

// 7.77초 멈추기 공개 때 참가자 휴대폰에 보여 주는 상위 기록 수(진행자 화면에는 전원이 나간다).
const STOP_TOP_COUNT = 3;

const imageUrl = (imageId) => (imageId ? `/img/${imageId}` : null);

/** 닉네임 정리: 제어·서식 문자 제거, 공백 정리, trim. 1~12자가 아니면 null. */
function sanitizeNickname(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\u2028\u2029]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  const length = [...cleaned].length;
  if (length < 1 || length > NICKNAME_MAX) return null;
  return cleaned;
}

const nameKey = (nickname) => nickname.normalize('NFKC').toLowerCase();

function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function publicQuestion(q) {
  return {
    body: { text: q.body.text, imageUrl: imageUrl(q.body.imageId) },
    choices: q.choices.map((c) => ({ id: c.id, text: c.text, imageUrl: imageUrl(c.imageId) })),
  };
}

/** 항목 종류. type이 없거나 모르는 값이면 일반 문제(quiz)다. */
function kindOf(q) {
  return q && (q.type === 'stop' || q.type === 'rps') ? q.type : 'quiz';
}

/** 7.77초 멈추기 항목의 목표 시간. 저장된 값이 범위를 벗어나면 기본값을 쓴다. */
function stopTargetMs(q) {
  const t = q && q.targetMs;
  return Number.isInteger(t) && t >= STOP_TARGET_MIN_MS && t <= STOP_TARGET_MAX_MS ? t : STOP_TARGET_DEFAULT_MS;
}

function questionImageIds(q) {
  return [q.body.imageId, ...q.choices.map((c) => c.imageId)].filter(Boolean);
}

class Game extends EventEmitter {
  /**
   * options
   *   store       saveSnapshot / loadSnapshot을 가진 Store
   *   now         () => ms (기본 Date.now)
   *   setTimer    (fn, ms) => handle (기본 setTimeout)
   *   clearTimer  (handle) => void
   *   introMs     준비 카운트다운 길이(기본 3000). 테스트에서만 줄인다.
   *   watchdogMs  마감 감시 간격(기본 1000). 테스트에서만 줄인다.
   *   revealAutoMs  일반 문제의 정답 공개 뒤 순위표로 자동으로 넘어가기까지의 시간(ms). 기본 0 = 끔.
   *                 운영 기본값과 허용 범위는 server/app.js가 정한다. 미니게임 공개에는 적용하지 않는다.
   *   log         console 대용(기본 console)
   *   randomInt   (n) => 0..n-1. 가위바위보의 서버 손을 뽑는 데만 쓴다(기본 crypto.randomInt). 테스트에서만 바꾼다.
   */
  constructor({ store, now, setTimer, clearTimer, introMs, watchdogMs, revealAutoMs, log, randomInt } = {}) {
    super();
    this.store = store || null;
    this.now = now || Date.now;
    this.setTimer = setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = clearTimer || ((h) => clearTimeout(h));
    this.introMs = introMs == null ? INTRO_MS : introMs;
    this.watchdogMs = watchdogMs == null ? WATCHDOG_INTERVAL_MS : watchdogMs;
    this.revealAutoMs = Number.isInteger(revealAutoMs) && revealAutoMs > 0 ? revealAutoMs : 0;
    this.revealAutoAt = null; // 자동 전환 예정 시각. 타이머가 걸려 있는 동안만 값이 있다(저장하지 않는다).
    this.log = log || console;
    this.randomInt = randomInt || ((n) => crypto.randomInt(n));
    this._timer = null;
    this._watchdog = null;
    this._saving = false;
    this._saveDirty = false;
    this._savePromise = Promise.resolve();
    this._clear();
  }

  _clear() {
    this._cancelTimer();
    this.phase = 'idle';
    this.code = null;
    this.quiz = null;
    this.questionIndex = -1;
    this.players = new Map(); // playerId -> player
    this.tokens = new Map(); // playerToken -> playerId
    this.kickedTokens = new Set();
    this.kickedNames = new Set(); // 강퇴된 닉네임의 nameKey. 이 게임 동안 같은 닉네임 입장을 막는다.
    this.joinSeq = 0;
    this.podiumStep = 0;
    this.lastCounts = null;
    this.lastMini = null; // 마지막으로 공개한 미니게임의 결과(진행자·참가자 reveal state의 재료)
    this.round = null; // intro/open 동안의 휘발 상태
  }

  _cancelTimer() {
    if (this._timer != null) { this.clearTimer(this._timer); this._timer = null; }
    if (this._watchdog != null) { this.clearTimer(this._watchdog); this._watchdog = null; }
    this.revealAutoAt = null;
  }

  /** 전환 타이머를 건다. 콜백에서 난 예외는 삼키지 않고 기록한다(감시 타이머가 다시 시도한다). */
  _schedule(label, fn, ms) {
    if (this._timer != null) this.clearTimer(this._timer);
    this._timer = this.setTimer(() => {
      this._timer = null;
      this._guard(label, fn);
    }, ms);
  }

  _guard(label, fn) {
    try {
      fn();
    } catch (err) {
      this.log.error(`[game] ${label} 전환 실패 (단계: ${this.phase}, 문제: ${this.questionIndex}):`, err);
    }
  }

  /** intro/open 동안 마감 시각을 주기적으로 확인한다. 마감이 지났는데 단계가 그대로면 직접 넘긴다. */
  _armWatchdog() {
    if (this._watchdog != null) this.clearTimer(this._watchdog);
    this._watchdog = null;
    if (this.phase !== 'intro' && this.phase !== 'open') return;
    this._watchdog = this.setTimer(() => {
      this._watchdog = null;
      this._guard('마감 감시', () => this._checkDeadline());
      this._armWatchdog();
    }, this.watchdogMs);
  }

  /**
   * 일반 문제의 정답 공개(reveal) 뒤 순위표로 넘기는 타이머를 건다. 꺼져 있거나 미니게임이면 아무것도 하지 않는다.
   * 전환 타이머(_timer)에 실으므로 진행자의 다음 단계·게임 종료·새 게임·프로세스 종료 때 함께 취소된다.
   * 실패해도 진행자 버튼으로 넘길 수 있으므로 감시 타이머는 걸지 않는다.
   */
  _armRevealAuto() {
    if (this.revealAutoMs <= 0 || this.phase !== 'reveal' || this.kind !== 'quiz') return;
    const index = this.questionIndex;
    this._schedule('reveal -> leaderboard', () => {
      this.revealAutoAt = null;
      if (this.phase !== 'reveal' || this.questionIndex !== index) return;
      this.phase = 'leaderboard';
      this._changed();
    }, this.revealAutoMs);
    this.revealAutoAt = this.now() + this.revealAutoMs;
  }

  _checkDeadline() {
    if (!this.round) return;
    const now = this.now();
    if (this.phase === 'intro' && now >= this.round.introEndsAt + this.watchdogMs) {
      this.log.warn(`[game] 감시 타이머가 문제 ${this.questionIndex}의 intro -> open 전환을 대신 실행합니다 (${now - this.round.introEndsAt}ms 지연).`);
      this._startOpen();
    } else if (this.phase === 'open' && now >= this.round.openedAt + this.round.durationMs + this.watchdogMs) {
      this.log.warn(`[game] 감시 타이머가 문제 ${this.questionIndex}의 open -> reveal 전환을 대신 실행합니다 (${now - this.round.openedAt - this.round.durationMs}ms 지연).`);
      this._reveal();
    }
  }

  get active() { return this.phase !== 'idle'; }
  get question() { return this.quiz && this.quiz.questions[this.questionIndex]; }
  get kind() { return kindOf(this.question); }

  // ---------------------------------------------------------------- 진행자

  /** 새 게임을 만든다. 진행 중인 게임이 있으면 끝낸다. */
  create(quiz) {
    if (!quiz || !Array.isArray(quiz.questions) || quiz.questions.length === 0) {
      return { ok: false, error: 'EMPTY_QUIZ' };
    }
    const previousCode = this.code;
    const hadGame = this.active;
    this._clear();
    if (hadGame) this.emit('reset');
    // 복사해서 쓰므로 진행 중 어드민 수정은 이 게임에 영향이 없다.
    this.quiz = JSON.parse(JSON.stringify({ title: quiz.title || '', questions: quiz.questions }));
    do {
      this.code = String(crypto.randomInt(10000)).padStart(4, '0');
    } while (this.code === previousCode);
    this.phase = 'lobby';
    this._changed();
    this.emit('players');
    return { ok: true, code: this.code };
  }

  /**
   * 다음 단계로 넘긴다.
   * from(진행자가 보고 누른 단계)·questionIndex는 선택이다. 값이 왔는데 지금 단계·문항과 다르면
   * 넘기지 않고 { ok: true, phase, stale: true }를 돌려준다(자동 전환과 버튼이 겹쳐 순위표를 건너뛰는 것을 막는다).
   */
  next({ from, questionIndex } = {}) {
    if (this.phase === 'idle') return { ok: false, error: 'NO_GAME' };
    if ((from !== undefined && from !== this.phase)
      || (questionIndex !== undefined && questionIndex !== this.questionIndex)) {
      return { ok: true, phase: this.phase, stale: true };
    }
    switch (this.phase) {
      case 'lobby':
        this._startIntro(0);
        break;
      case 'reveal':
        // 자동 전환을 기다리지 않고 바로 넘긴다. 걸려 있던 타이머는 지운다.
        this._cancelTimer();
        this.phase = 'leaderboard';
        this._changed();
        break;
      case 'leaderboard':
        if (this.questionIndex < this.quiz.questions.length - 1) {
          this._startIntro(this.questionIndex + 1);
        } else {
          this.phase = 'podium';
          this.podiumStep = 0;
          this._changed();
        }
        break;
      case 'podium':
        if (this.podiumStep < 3) this.podiumStep += 1;
        else this.phase = 'final';
        this._changed();
        break;
      default:
        // intro, open, final: 넘길 단계가 없다. 연타로 문제가 건너뛰어지지 않게 그대로 둔다.
        break;
    }
    return { ok: true, phase: this.phase };
  }

  kick(playerId) {
    const player = this.players.get(playerId);
    if (!player) return { ok: false, error: 'NOT_FOUND' };
    this.players.delete(playerId);
    this.tokens.delete(player.token);
    this.kickedTokens.add(player.token);
    this.kickedNames.add(player.nameKey);
    this.emit('kicked', playerId);
    if (this.phase === 'open' && this.round) {
      this.round.answers.delete(playerId);
      this._emitProgress();
    }
    this._persist();
    this.emit('players');
    // 강퇴로 전원 답변이 되면 reveal로 넘어가며 state가 나간다. 아니면 인원 수 갱신용으로 다시 보낸다.
    const before = this.phase;
    if (this.phase === 'open') this._revealIfAllAnswered();
    if (this.phase === before) this.emit('broadcast');
    return { ok: true };
  }

  end() {
    if (this.active) {
      this._clear();
      this.emit('reset');
    }
    this._persist();
    this.emit('broadcast');
    this.emit('players');
    return { ok: true };
  }

  // ---------------------------------------------------------------- 참가자

  join({ code, nickname, playerToken } = {}) {
    if (!this.active) return { ok: false, error: 'NO_GAME' };
    if (String(code == null ? '' : code).trim() !== this.code) return { ok: false, error: 'BAD_CODE' };

    if (typeof playerToken === 'string' && playerToken) {
      if (this.kickedTokens.has(playerToken)) return { ok: false, error: 'KICKED' };
      const existing = this.players.get(this.tokens.get(playerToken));
      if (existing) {
        // 유효한 토큰이면 닉네임과 무관하게 기존 참가자로 복구한다.
        existing.connected = true;
        this.emit('players');
        if (this.phase === 'open') this._emitProgress();
        return this._joinResult(existing, true);
      }
    }

    // 시상(podium)·최종 순위(final)에는 새 참가자를 받지 않는다. 받으면 0점으로 최종 순위 맨 아래에 끼어든다.
    // 위의 토큰 재입장(기존 참가자)은 그대로 된다.
    if (this.phase === 'podium' || this.phase === 'final') return { ok: false, error: 'GAME_ENDED' };

    const clean = sanitizeNickname(nickname);
    if (!clean) return { ok: false, error: 'NAME_INVALID' };
    const key = nameKey(clean);
    // 강퇴된 닉네임(대소문자 무시)은 토큰 없이 다시 들어올 수 없다. 다른 닉네임까지는 막지 못한다.
    if (this.kickedNames.has(key)) return { ok: false, error: 'KICKED' };
    for (const p of this.players.values()) {
      if (p.nameKey === key) return { ok: false, error: 'NAME_TAKEN' };
    }
    if (this.players.size >= MAX_PLAYERS) return { ok: false, error: 'ROOM_FULL' };

    const player = {
      playerId: crypto.randomBytes(8).toString('hex'),
      token: crypto.randomBytes(16).toString('base64url'),
      nickname: clean,
      nameKey: key,
      joinOrder: ++this.joinSeq,
      score: 0,
      correctCount: 0,
      correctTimeMs: 0,
      connected: true,
      // 문제가 열린 뒤에 들어오면 그 문제는 못 풀고 다음 문제부터 답한다.
      eligibleFrom: this.phase === 'open' ? this.questionIndex + 1 : 0,
      last: null,
    };
    this.players.set(player.playerId, player);
    this.tokens.set(player.token, player.playerId);
    this._persist();
    this.emit('players');
    // 인원 수(playerCount)가 모두에게 보이므로 어느 단계에서든 전체에 state를 다시 보낸다.
    // state는 매번 현재 시각으로 새로 만들므로 remainingMs가 맞고, reveal 전에는 정답 정보가 들어가지 않는다.
    this.emit('broadcast');
    return this._joinResult(player, false);
  }

  _joinResult(player, resumed) {
    return {
      ok: true,
      playerId: player.playerId,
      playerToken: player.token,
      nickname: player.nickname,
      resumed,
    };
  }

  setConnected(playerId, connected) {
    const player = this.players.get(playerId);
    if (!player || player.connected === connected) return;
    player.connected = connected;
    this.emit('players');
    if (this.phase === 'open') this._emitProgress();
  }

  answer(playerId, { questionIndex, choiceId } = {}) {
    const player = this.players.get(playerId);
    if (!player) return { ok: false, error: 'NOT_JOINED' };
    // 마감과 경과 시간은 서버 수신 시각으로만 판정한다. 클라이언트가 보낸 시간 값은 쓰지 않는다.
    const receivedAt = this.now();
    if (this.phase !== 'open' || !this.round) return { ok: false, error: 'NOT_OPEN' };
    if (questionIndex !== this.questionIndex) return { ok: false, error: 'NOT_OPEN' };
    if (receivedAt > this.round.openedAt + this.round.durationMs) return { ok: false, error: 'NOT_OPEN' };
    if (player.eligibleFrom > this.questionIndex) return { ok: false, error: 'NOT_OPEN' };
    // 미니게임 항목에는 보기가 없다. 전용 이벤트(player:stop, player:rps)로만 받는다.
    if (this.kind !== 'quiz') return { ok: false, error: 'NOT_OPEN' };
    if (this.round.answers.has(playerId)) return { ok: false, error: 'ALREADY_ANSWERED' };
    if (typeof choiceId !== 'string' || !this.question.choices.some((c) => c.id === choiceId)) {
      return { ok: false, error: 'BAD_CHOICE' };
    }
    this.round.answers.set(playerId, {
      choiceId,
      elapsedMs: clampElapsed(receivedAt - this.round.openedAt, this.round.durationMs),
    });
    this._emitProgress();
    this._revealIfAllAnswered();
    return { ok: true };
  }

  /**
   * 미니게임 제출의 공통 검증. 통과하면 { player, receivedAt }, 아니면 { error }.
   * 판정 순서는 answer()와 같다.
   */
  _miniSubmission(playerId, kind, questionIndex) {
    const player = this.players.get(playerId);
    if (!player) return { error: 'NOT_JOINED' };
    const receivedAt = this.now();
    if (this.phase !== 'open' || !this.round) return { error: 'NOT_OPEN' };
    if (questionIndex !== this.questionIndex) return { error: 'NOT_OPEN' };
    if (receivedAt > this.round.openedAt + this.round.durationMs) return { error: 'NOT_OPEN' };
    if (player.eligibleFrom > this.questionIndex) return { error: 'NOT_OPEN' };
    if (this.kind !== kind) return { error: 'NOT_OPEN' };
    if (this.round.answers.has(playerId)) return { error: 'ALREADY_ANSWERED' };
    return { player, receivedAt };
  }

  /**
   * 7.77초 멈추기: "멈춰!"를 누른 시각 제출. 첫 제출이 확정이다.
   * elapsedMs는 참가자 화면이 잰 값(ms)이고, 서버가 잰 값과 허용 오차 안에서 맞을 때만 쓴다(scoring.stopElapsed).
   * 숫자가 아니면 BAD_INPUT, 숫자인데 범위·허용 오차 밖이면 거절하지 않고 서버 값으로 바꾼다.
   * ack에는 기록을 넣지 않는다(공개 전에는 본인 기록도 알려 주지 않는다).
   */
  submitStop(playerId, { questionIndex, elapsedMs } = {}) {
    const sub = this._miniSubmission(playerId, 'stop', questionIndex);
    if (sub.error) return { ok: false, error: sub.error };
    if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs)) return { ok: false, error: 'BAD_INPUT' };
    const record = stopElapsed(elapsedMs, sub.receivedAt - this.round.openedAt, this.round.durationMs);
    this.round.answers.set(playerId, record);
    this._emitProgress();
    this._revealIfAllAnswered();
    return { ok: true };
  }

  /** 베팅 가위바위보: 손과 판돈 비율 제출. 첫 제출이 확정이다. 판돈·증감은 공개 때 서버가 계산한다. */
  submitRps(playerId, { questionIndex, hand, betPct } = {}) {
    const sub = this._miniSubmission(playerId, 'rps', questionIndex);
    if (sub.error) return { ok: false, error: sub.error };
    if (!RPS_HANDS.includes(hand) || !RPS_BET_OPTIONS.includes(betPct)) return { ok: false, error: 'BAD_INPUT' };
    this.round.answers.set(playerId, { hand, betPct });
    this._emitProgress();
    this._revealIfAllAnswered();
    return { ok: true };
  }

  // ---------------------------------------------------------------- 단계 전환

  _startIntro(index) {
    this._cancelTimer();
    this.questionIndex = index;
    this.phase = 'intro';
    this.round = {
      introEndsAt: this.now() + this.introMs,
      preload: shuffle(questionImageIds(this.question).map(imageUrl)),
      answers: new Map(),
      openedAt: null,
      // 7.77초 멈추기는 목표 시간에서 파생한다(항목의 timeLimitSec은 이전 버전 호환용 값).
      durationMs: this.kind === 'stop'
        ? stopTargetMs(this.question) + STOP_EXTRA_MS
        : this.question.timeLimitSec * 1000,
    };
    this._schedule('intro -> open', () => this._startOpen(), this.introMs);
    this._armWatchdog();
    this._changed();
  }

  _startOpen() {
    if (this.phase !== 'intro') return;
    this.phase = 'open';
    this.round.openedAt = this.now();
    this._schedule('open -> reveal', () => this._reveal(), this.round.durationMs);
    this._armWatchdog();
    this._changed();
    this._emitProgress();
  }

  _eligiblePlayers() {
    return [...this.players.values()].filter((p) => p.eligibleFrom <= this.questionIndex);
  }

  progress() {
    if (this.phase !== 'open' || !this.round) return { answered: 0, total: 0 };
    const answers = this.round.answers;
    const total = this._eligiblePlayers().filter((p) => p.connected || answers.has(p.playerId)).length;
    return { answered: answers.size, total };
  }

  _emitProgress() { this.emit('progress', this.progress()); }

  _revealIfAllAnswered() {
    if (this.phase !== 'open') return;
    const waiting = this._eligiblePlayers().filter((p) => p.connected);
    if (waiting.length === 0) return;
    if (waiting.every((p) => this.round.answers.has(p.playerId))) this._reveal();
  }

  _reveal() {
    if (this.phase !== 'open') return;
    if (this.kind === 'stop') { this._revealStop(); return; }
    if (this.kind === 'rps') { this._revealRps(); return; }
    const q = this.question;
    const { answers, durationMs } = this.round;
    const before = new Map(this._standings().map((p) => [p.playerId, p.rank]));
    const counts = Object.fromEntries(q.choices.map((c) => [c.id, 0]));

    // 먼저 전부 계산하고 그다음에 한꺼번에 반영한다.
    // 계산 중 예외가 나도 점수가 반쯤 반영되지 않고, 타이머가 살아 있어 감시 타이머가 다시 시도할 수 있다.
    const results = [];
    for (const player of this.players.values()) {
      const a = answers.get(player.playerId);
      const correct = !!a && a.choiceId === q.answerChoiceId;
      const gained = a ? scoreFor(correct, a.elapsedMs, durationMs) : 0;
      if (a) counts[a.choiceId] += 1;
      results.push({
        player,
        elapsedMs: a ? a.elapsedMs : 0,
        last: {
          questionIndex: this.questionIndex,
          choiceId: a ? a.choiceId : null,
          correct,
          gained,
          // 그 문제에 답할 자격이 있었는지(문제가 열린 뒤 입장했으면 false)
          canAnswer: player.eligibleFrom <= this.questionIndex,
          // 첫 문제는 비교할 직전 순위가 없다.
          prevRank: this.questionIndex === 0 ? null : before.get(player.playerId),
        },
      });
    }

    this._cancelTimer();
    for (const { player, elapsedMs, last } of results) {
      if (last.correct) {
        player.score += last.gained;
        player.correctCount += 1;
        player.correctTimeMs += elapsedMs;
      }
      player.last = last;
    }
    this.lastCounts = counts;
    this.lastMini = null;
    this.round = null;
    this.phase = 'reveal';
    this._armRevealAuto();
    this._changed();
  }

  /** 미니게임 기록의 공통 부분. choiceId·correct는 일반 문제 기록과 모양을 맞추기 위한 빈 값이다. */
  _miniLast(player, before, fields) {
    return {
      questionIndex: this.questionIndex,
      kind: this.kind,
      choiceId: null,
      correct: false,
      gained: 0,
      canAnswer: player.eligibleFrom <= this.questionIndex,
      prevRank: this.questionIndex === 0 ? null : before.get(player.playerId),
      ...fields,
    };
  }

  /** 계산이 끝난 미니게임 결과를 한꺼번에 반영한다. 미니게임은 score만 바꾼다(정답 수·정답 시간은 그대로). */
  _commitMini(results, mini) {
    this._cancelTimer();
    for (const { player, last } of results) {
      player.score += last.gained;
      player.last = last;
    }
    this.lastCounts = {};
    this.lastMini = mini;
    this.round = null;
    this.phase = 'reveal';
    this._changed();
  }

  _revealStop() {
    const targetMs = stopTargetMs(this.question);
    const { answers } = this.round;
    const before = new Map(this._standings().map((p) => [p.playerId, p.rank]));
    const players = [...this.players.values()].sort((a, b) => a.joinOrder - b.joinOrder);

    // 오차가 같으면 같은 순위·같은 점수이고, 표에서는 입장 순으로 놓는다.
    const ranked = stopResults(
      players.filter((p) => answers.has(p.playerId)).map((p) => ({ player: p, ...answers.get(p.playerId) })),
      targetMs,
    );
    const byPlayer = new Map(ranked.map((r) => [r.player.playerId, r]));
    const results = players.map((player) => {
      const r = byPlayer.get(player.playerId);
      return {
        player,
        last: this._miniLast(player, before, r
          ? { gained: r.gained, elapsedMs: r.elapsedMs, errorMs: r.errorMs, stopRank: r.rank, source: r.source }
          : { elapsedMs: null, errorMs: null, stopRank: null, source: null }),
      };
    });
    this._commitMini(results, {
      kind: 'stop',
      questionIndex: this.questionIndex,
      targetMs,
      records: ranked.map((r) => ({
        rank: r.rank,
        playerId: r.player.playerId,
        nickname: r.player.nickname,
        elapsedMs: r.elapsedMs,
        errorMs: r.errorMs,
        gained: r.gained,
        source: r.source,
        // 서버 측정 경과 − 채택한 기록. 진행자용 기록에만 둔다(참가자용 top·me에는 넣지 않는다).
        lagMs: r.lagMs,
      })),
      noRecordCount: players.length - ranked.length,
    });
  }

  _revealRps() {
    const { answers } = this.round;
    const before = new Map(this._standings().map((p) => [p.playerId, p.rank]));
    const players = [...this.players.values()].sort((a, b) => a.joinOrder - b.joinOrder);
    // 서버 손은 마감 뒤 여기서 처음 정한다. 그 전에는 값이 없으므로 어떤 응답에도 샐 수 없다.
    const houseHand = RPS_HANDS[this.randomInt(RPS_HANDS.length)];
    const hands = Object.fromEntries(RPS_HANDS.map((h) => [h, 0]));
    const outcomes = { win: 0, lose: 0, tie: 0, none: 0 };
    const movers = [];

    const results = players.map((player) => {
      const a = answers.get(player.playerId);
      if (!a) {
        outcomes.none += 1;
        return { player, last: this._miniLast(player, before, { hand: null, betPct: null, stake: 0, outcome: null }) };
      }
      const stake = rpsStake(player.score, a.betPct);
      const outcome = rpsOutcome(a.hand, houseHand);
      const gained = rpsDelta(player.score, stake, outcome);
      hands[a.hand] += 1;
      outcomes[outcome] += 1;
      if (gained !== 0) {
        movers.push({ playerId: player.playerId, nickname: player.nickname, hand: a.hand, stake, delta: gained });
      }
      return { player, last: this._miniLast(player, before, { gained, hand: a.hand, betPct: a.betPct, stake, outcome }) };
    });
    // 많이 딴 순. 증감이 같으면 입장 순(sort는 안정 정렬).
    movers.sort((a, b) => b.delta - a.delta);
    this._commitMini(results, { kind: 'rps', questionIndex: this.questionIndex, houseHand, hands, outcomes, movers });
  }

  /** 지금 문제의 미니게임 결과. 스냅샷이 옛 형식이거나 깨져 결과가 없으면 빈 결과를 돌려준다. */
  _miniResult() {
    const m = this.lastMini;
    if (m && m.kind === this.kind && m.questionIndex === this.questionIndex) return m;
    if (this.kind === 'stop') {
      return { kind: 'stop', targetMs: stopTargetMs(this.question), records: [], noRecordCount: this.players.size };
    }
    return {
      kind: 'rps',
      houseHand: null,
      hands: Object.fromEntries(RPS_HANDS.map((h) => [h, 0])),
      outcomes: { win: 0, lose: 0, tie: 0, none: this.players.size },
      movers: [],
    };
  }

  /** intro/open에 내려보내는 미니게임 설정. 결과에 해당하는 값은 없다. */
  _miniSetup(open) {
    if (this.kind === 'stop') {
      const mini = { kind: 'stop', targetMs: stopTargetMs(this.question) };
      if (open) mini.hideAfterMs = STOP_HIDE_AFTER_MS;
      return mini;
    }
    return { kind: 'rps', betOptions: [...RPS_BET_OPTIONS], minStake: RPS_MIN_STAKE };
  }

  _changed() {
    this._persist();
    this.emit('broadcast');
  }

  // ---------------------------------------------------------------- 조회

  _standings() {
    return rankPlayers([...this.players.values()]);
  }

  _lastOf(player) {
    const l = player.last;
    if (l && l.questionIndex === this.questionIndex) return l;
    // 이 문제의 기록이 없다 = reveal 이후에 입장했다. 답할 자격이 없었다.
    return { choiceId: null, correct: false, gained: 0, prevRank: null, canAnswer: false };
  }

  playerList() {
    return [...this.players.values()]
      .sort((a, b) => a.joinOrder - b.joinOrder)
      .map((p) => ({ playerId: p.playerId, nickname: p.nickname, connected: p.connected }));
  }

  /** 현재 게임이 참조하는 이미지 id (미참조 이미지 정리에서 지우지 않도록). */
  referencedImageIds() {
    if (!this.quiz) return [];
    return this.quiz.questions.flatMap(questionImageIds);
  }

  /**
   * 역할별 state 스냅샷.
   *   view = { role: 'host', origin } | { role: 'player', playerId }
   * reveal 이전 단계에는 정답(correctChoiceId, counts, answerChoiceId)을 절대 넣지 않는다.
   */
  stateFor(view = {}) {
    const isHost = view.role === 'host';
    const state = {
      phase: this.phase,
      questionIndex: this.active ? this.questionIndex : -1,
      questionCount: this.quiz ? this.quiz.questions.length : 0,
      playerCount: this.players.size,
      title: this.quiz ? this.quiz.title : '',
    };
    if (isHost) {
      state.code = this.code;
      state.joinUrl = this.code && view.origin ? `${view.origin}/?code=${this.code}` : null;
    }
    const player = !isHost && view.playerId ? this.players.get(view.playerId) : null;
    if (player) {
      state.me = { playerId: player.playerId, nickname: player.nickname, score: player.score };
    }
    // 입장하지 않은 참가자 소켓에는 공통 필드만 보낸다.
    if (!isHost && !player) return state;

    const standings = () => this._standings();
    const myRank = () => standings().find((p) => p.playerId === player.playerId).rank;
    const kind = this.kind;
    const isMini = kind !== 'quiz';

    switch (this.phase) {
      case 'intro':
        state.kind = kind;
        state.remainingMs = Math.max(0, this.round.introEndsAt - this.now());
        state.preload = this.round.preload;
        if (isMini) state.mini = this._miniSetup(false);
        break;

      case 'open': {
        state.kind = kind;
        if (isMini) {
          // 공개 전에는 다른 사람의 기록·손·판돈도, 본인의 멈춘 기록도 내려보내지 않는다.
          state.mini = this._miniSetup(true);
          state.durationMs = this.round.durationMs;
          state.remainingMs = Math.max(0, this.round.openedAt + this.round.durationMs - this.now());
          if (isHost) state.progress = this.progress();
          if (player) {
            const a = this.round.answers.get(player.playerId);
            if (kind === 'stop') {
              state.me.stopped = !!a;
            } else {
              state.me.hand = a ? a.hand : null;
              state.me.betPct = a ? a.betPct : null;
            }
            state.me.canAnswer = player.eligibleFrom <= this.questionIndex;
          }
          break;
        }
        state.question = publicQuestion(this.question);
        state.durationMs = this.round.durationMs;
        state.remainingMs = Math.max(0, this.round.openedAt + this.round.durationMs - this.now());
        if (isHost) state.progress = this.progress();
        if (player) {
          const a = this.round.answers.get(player.playerId);
          state.me.answeredChoiceId = a ? a.choiceId : null;
          state.me.canAnswer = player.eligibleFrom <= this.questionIndex;
        }
        break;
      }

      case 'reveal': {
        state.kind = kind;
        if (isMini) {
          const m = this._miniResult();
          // 공개 뒤 강퇴된 사람의 닉네임은 표에서도 뺀다(순위 번호는 그대로 둔다).
          const here = (x) => this.players.has(x.playerId);
          const l = player ? this._lastOf(player) : null;
          const mine = l && l.kind === kind ? l : {};
          const own = (name) => (mine[name] == null ? null : mine[name]);
          if (kind === 'stop') {
            const records = m.records.filter(here);
            state.mini = isHost
              ? {
                kind,
                targetMs: m.targetMs,
                // lagMs가 없던 때의 스냅샷에서 복구한 기록은 값을 알 수 없으므로 null로 내려 준다.
                records: records.map((r) => ({ ...r, lagMs: Number.isInteger(r.lagMs) ? r.lagMs : null })),
                noRecordCount: m.noRecordCount,
              }
              : {
                kind,
                targetMs: m.targetMs,
                top: records.slice(0, STOP_TOP_COUNT)
                  .map((r) => ({ rank: r.rank, nickname: r.nickname, elapsedMs: r.elapsedMs, errorMs: r.errorMs })),
                recordCount: records.length,
              };
            if (player) {
              Object.assign(state.me, {
                elapsedMs: own('elapsedMs'), errorMs: own('errorMs'), stopRank: own('stopRank'),
                gained: l.gained, rank: myRank(), canAnswer: l.canAnswer !== false,
              });
            }
          } else {
            state.mini = { kind, houseHand: m.houseHand, outcomes: { ...m.outcomes } };
            if (isHost) {
              state.mini.hands = { ...m.hands };
              state.mini.movers = m.movers.filter(here).map((x) => ({ ...x }));
            }
            if (player) {
              Object.assign(state.me, {
                hand: own('hand'), betPct: own('betPct'), stake: mine.stake || 0, outcome: own('outcome'),
                gained: l.gained, rank: myRank(), canAnswer: l.canAnswer !== false,
              });
            }
          }
          break;
        }
        state.question = publicQuestion(this.question);
        state.correctChoiceId = this.question.answerChoiceId;
        state.counts = { ...this.lastCounts };
        // 자동 전환 타이머가 걸려 있을 때만 남은 시간을 넣는다(꺼져 있거나 미니게임이면 필드 자체가 없다).
        if (this.revealAutoAt != null) state.autoNextMs = Math.max(0, this.revealAutoAt - this.now());
        if (player) {
          const l = this._lastOf(player);
          Object.assign(state.me, {
            choiceId: l.choiceId, correct: l.correct, gained: l.gained, rank: myRank(),
            // 예전 스냅샷의 기록에는 canAnswer가 없다. 그때는 자격이 있었던 것으로 본다.
            canAnswer: l.canAnswer !== false,
          });
        }
        break;
      }

      case 'leaderboard': {
        state.kind = kind;
        const ranked = standings();
        state.ranking = ranked.map((p) => {
          const l = this._lastOf(p);
          return {
            rank: p.rank,
            playerId: p.playerId,
            nickname: p.nickname,
            score: p.score,
            gained: l.gained,
            rankDelta: l.prevRank == null ? 0 : l.prevRank - p.rank,
          };
        });
        if (player) state.me.rank = ranked.find((p) => p.playerId === player.playerId).rank;
        break;
      }

      case 'podium': {
        state.step = this.podiumStep;
        // step 1 = 3위, 2 = 2위, 3 = 1위. 공개된 순위만 내려보낸다.
        state.revealed = standings()
          .filter((p) => p.rank <= 3 && p.rank >= 4 - this.podiumStep)
          .map((p) => ({ rank: p.rank, nickname: p.nickname, score: p.score }));
        break;
      }

      case 'final': {
        const ranked = standings();
        state.ranking = ranked.map((p) => ({
          rank: p.rank,
          playerId: p.playerId,
          nickname: p.nickname,
          score: p.score,
          correctCount: p.correctCount,
          correctTimeMs: p.correctTimeMs,
        }));
        if (player) state.me.rank = ranked.find((p) => p.playerId === player.playerId).rank;
        break;
      }

      default:
        break;
    }
    return state;
  }

  // ---------------------------------------------------------------- 스냅샷

  /**
   * 저장용 스냅샷. intro/open은 저장하지 않고 직전 안정 단계
   * (첫 문제면 lobby, 아니면 직전 문제의 leaderboard)로 적는다.
   * 점수는 reveal에서만 바뀌므로 진행 중이던 문제의 답만 버려진다.
   */
  serialize() {
    if (!this.active) return null;
    let phase = this.phase;
    let questionIndex = this.questionIndex;
    if (phase === 'intro' || phase === 'open') {
      questionIndex -= 1;
      phase = questionIndex < 0 ? 'lobby' : 'leaderboard';
    }
    return {
      version: SNAPSHOT_VERSION,
      savedAt: this.now(),
      code: this.code,
      quiz: this.quiz,
      phase,
      questionIndex,
      podiumStep: this.podiumStep,
      joinSeq: this.joinSeq,
      lastCounts: this.lastCounts,
      lastMini: this.lastMini,
      kickedTokens: [...this.kickedTokens],
      kickedNames: [...this.kickedNames],
      players: [...this.players.values()].map((p) => ({
        playerId: p.playerId,
        token: p.token,
        nickname: p.nickname,
        joinOrder: p.joinOrder,
        score: p.score,
        correctCount: p.correctCount,
        correctTimeMs: p.correctTimeMs,
        last: p.last,
      })),
    };
  }

  /** 스냅샷에서 복구한다. 성공하면 true. */
  restore(snapshot) {
    try {
      if (!snapshot || snapshot.version !== SNAPSHOT_VERSION) return false;
      if (this.now() - Number(snapshot.savedAt) > SNAPSHOT_MAX_AGE_MS) return false;
      const stable = ['lobby', 'reveal', 'leaderboard', 'podium', 'final'];
      if (!stable.includes(snapshot.phase)) return false;
      if (!/^\d{4}$/.test(snapshot.code)) return false;
      const questions = snapshot.quiz && snapshot.quiz.questions;
      if (!Array.isArray(questions) || questions.length === 0) return false;
      const qi = snapshot.questionIndex;
      if (snapshot.phase === 'lobby' ? qi !== -1 : !(Number.isInteger(qi) && qi >= 0 && qi < questions.length)) {
        return false;
      }
      this._clear();
      this.code = snapshot.code;
      this.quiz = snapshot.quiz;
      this.phase = snapshot.phase;
      this.questionIndex = qi;
      this.podiumStep = Number(snapshot.podiumStep) || 0;
      this.lastCounts = snapshot.lastCounts || Object.fromEntries(this.question ? this.question.choices.map((c) => [c.id, 0]) : []);
      // 예전 스냅샷에는 lastMini가 없다.
      this.lastMini = snapshot.lastMini && typeof snapshot.lastMini === 'object' ? snapshot.lastMini : null;
      this.kickedTokens = new Set(snapshot.kickedTokens || []);
      this.kickedNames = new Set((snapshot.kickedNames || []).filter((n) => typeof n === 'string'));
      for (const p of snapshot.players || []) {
        const player = {
          playerId: p.playerId,
          token: p.token,
          nickname: p.nickname,
          nameKey: nameKey(p.nickname),
          joinOrder: p.joinOrder,
          score: p.score,
          correctCount: p.correctCount,
          correctTimeMs: p.correctTimeMs,
          connected: false,
          eligibleFrom: 0,
          last: p.last || null,
        };
        this.players.set(player.playerId, player);
        this.tokens.set(player.token, player.playerId);
      }
      this.joinSeq = Math.max(Number(snapshot.joinSeq) || 0, ...[...this.players.values()].map((p) => p.joinOrder), 0);
      // 자동 전환 시각은 저장하지 않는다. 일반 문제의 reveal에서 복구되면 전체 길이로 다시 건다.
      this._armRevealAuto();
      return true;
    } catch (err) {
      this.log.error('[game] 스냅샷 복구 실패:', err.message);
      this._clear();
      return false;
    }
  }

  async restoreFromStore() {
    if (!this.store) return false;
    let snapshot;
    try {
      snapshot = await this.store.loadSnapshot();
    } catch (err) {
      // 스냅샷을 읽지 못해도 서버는 떠야 한다. 게임만 버리고 문제 데이터는 건드리지 않는다.
      this.log.warn(`[game] 경고: 저장된 게임 스냅샷을 읽지 못해 버리고 게임 없이 시작합니다: ${err.message}`);
      return false;
    }
    return this.restore(snapshot);
  }

  // 저장이 겹치면 마지막 상태만 한 번 더 쓴다(순서 뒤바뀜 방지).
  _persist() {
    if (!this.store) return;
    this._saveDirty = true;
    if (this._saving) return;
    this._saving = true;
    this._savePromise = (async () => {
      while (this._saveDirty) {
        this._saveDirty = false;
        try {
          await this.store.saveSnapshot(this.serialize());
        } catch (err) {
          this.log.error('[game] 스냅샷 저장 실패:', err.message);
        }
      }
      this._saving = false;
    })();
  }

  /** 진행 중인 스냅샷 저장이 끝날 때까지 기다린다(종료·테스트용). */
  flush() { return this._savePromise; }

  /** 타이머만 멈춘다(프로세스 종료용). 상태는 건드리지 않는다. 7.77초 멈추기 제출은 submitStop()이다. */
  stop() { this._cancelTimer(); }

  /** 저장소 전체 삭제 때: 게임을 끝내되 스냅샷은 다시 쓰지 않는다. */
  discard() {
    const had = this.active;
    this._clear();
    if (had) this.emit('reset');
    this.emit('broadcast');
    this.emit('players');
  }
}

module.exports = { Game, sanitizeNickname, kindOf, INTRO_MS, MAX_PLAYERS, SNAPSHOT_MAX_AGE_MS, WATCHDOG_INTERVAL_MS };
