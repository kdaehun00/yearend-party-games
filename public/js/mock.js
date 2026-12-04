// `?mock=<phase>` 전용. 서버 없이 계약(state 스냅샷, 어드민 API)을 흉내 낸다.
// 실제 문제·사진은 넣지 않는다. 이미지는 즉석에서 만든 data URI 자리표시자다.
import { params, ApiError, h } from './common.js';

const MOCK = params.get('mock') || '';
const CODE = '1234';
const FAST = params.has('fast'); // 문제 시간을 2초로 줄여 전체 흐름을 빨리 돌려 본다

function svgData(label, hue) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="420">`
    + `<rect width="100%" height="100%" fill="hsl(${hue} 40% 30%)"/>`
    + `<circle cx="520" cy="90" r="46" fill="hsl(${hue} 60% 62%)"/>`
    + `<text x="50%" y="56%" font-size="54" fill="#fff6e0" text-anchor="middle" font-family="sans-serif">${label}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const MOCK_IMAGES = {
  mockBody: svgData('본문 이미지 (예시)', 230),
  mockA: svgData('보기 A 이미지', 20),
  mockB: svgData('보기 B 이미지', 150),
  mockC: svgData('보기 C 이미지', 280),
};

const QUIZ = {
  title: '송년회 스피드 퀴즈 (예시)',
  questions: [
    {
      id: 'q1',
      body: { text: '(예시) 글자만 있는 문제입니다. 다음 중 정답으로 지정된 보기는?', imageId: null },
      choices: [
        { id: 'q1a', text: '첫 번째 보기', imageId: null },
        { id: 'q1b', text: '두 번째 보기 (정답)', imageId: null },
        { id: 'q1c', text: '세 번째 보기는 글자가 조금 더 긴 경우입니다', imageId: null },
        { id: 'q1d', text: '네 번째 보기', imageId: null },
      ],
      answerChoiceId: 'q1b',
      timeLimitSec: 20,
    },
    {
      id: 'q2',
      body: { text: '(예시) 본문에 이미지가 있는 문제입니다.', imageId: 'mockBody' },
      choices: [
        { id: 'q2a', text: '그렇다 (정답)', imageId: null },
        { id: 'q2b', text: '아니다', imageId: null },
      ],
      answerChoiceId: 'q2a',
      timeLimitSec: 10,
    },
    {
      id: 'q3',
      body: { text: '(예시) 보기가 이미지인 문제입니다.', imageId: null },
      choices: [
        { id: 'q3a', text: '', imageId: 'mockA' },
        { id: 'q3b', text: '글자와 함께', imageId: 'mockB' },
        { id: 'q3c', text: '', imageId: 'mockC' },
      ],
      answerChoiceId: 'q3c',
      timeLimitSec: 15,
    },
    // 미니게임 항목(계약: type, targetMs, 보기 없음)
    { id: 'm1', type: 'stop', targetMs: 7770, body: { text: '7.77초 멈추기', imageId: null }, choices: [], answerChoiceId: null, timeLimitSec: 13 },
    { id: 'm2', type: 'rps', body: { text: '베팅 가위바위보', imageId: null }, choices: [], answerChoiceId: null, timeLimitSec: 20 },
  ],
};

const kindOfQ = (q) => (q?.type === 'stop' || q?.type === 'rps' ? q.type : 'quiz');
const RPS_BET_OPTIONS = [0, 25, 50, 100];
const RPS_MIN_STAKE = 0;
const STOP_MAX_SCORE = 600;
const STOP_MIN_SCORE = 300;
const STOP_EXTRA_MS = 5000;
// 시뮬레이션으로 정답 공개에 들어오면 이 시간 뒤 순위표로 넘긴다(서버의 REVEAL_AUTO_MS 기본값과 같다).
// 주소로 고른 정적 화면(mock=reveal 등)은 넘기지 않는다.
const REVEAL_AUTO_MS = 2000;
const STOP_HIDE_AFTER_MS = 2000;
const HAND_IDS = ['rock', 'paper', 'scissors'];
const BEATS = { rock: 'scissors', scissors: 'paper', paper: 'rock' };
const rpsOutcome = (hand, house) => (hand === house ? 'tie' : BEATS[hand] === house ? 'win' : 'lose');
const rpsStake = (score, betPct) => (betPct ? Math.max(Math.floor((score * betPct) / 100), RPS_MIN_STAKE) : 0);

const urlOf = (imageId) => (imageId ? MOCK_IMAGES[imageId] || null : null);

/* ---------- 가짜 참가자 ---------- */

const NAMES = ['루돌프', '눈사람', '<b>태그</b>&amp;', '트리장식', '군고구마', '열두글자닉네임테스트용임', '핫초코', '귤한박스',
  '털장갑', '목도리', '벽난로', '캐럴', '종소리', '눈꽃', '썰매', '호두까기', '진저쿠키', '겨울밤', '샴페인', '붕어빵'];

function makePlayers(n) {
  let seed = 7;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const list = Array.from({ length: n }, (_, i) => {
    const correct = rand() > 0.35;
    return {
      playerId: `p${i + 1}`,
      nickname: NAMES[i % NAMES.length] + (i >= NAMES.length ? Math.floor(i / NAMES.length) + 1 : ''),
      connected: i % 9 !== 8,
      score: Math.round(rand() * 4200) + 300,
      gained: correct ? 500 + Math.round(rand() * 500) : 0,
      rankDelta: Math.round((rand() - 0.5) * 8),
      correctCount: 1 + Math.floor(rand() * 5),
      correctTimeMs: 4000 + Math.round(rand() * 30000),
    };
  });
  list.sort((a, b) => b.score - a.score);
  list.forEach((p, i) => {
    p.rank = i + 1;
  });
  return list;
}

/* ---------- 가짜 소켓 ---------- */

function parsePhase(raw) {
  const out = { phase: raw, step: 0, answered: false, variant: '', kind: '' };
  const podium = /^podium(\d)?$/.exec(raw);
  // 미니게임: stop-open, stop-done(이미 누름), stop-reveal, stop-reveal-none, rps-open, rps-done, rps-reveal-lose 등
  const mini = /^(stop|rps)-(intro|open|done|reveal|leaderboard)(?:-(none|lose|tie))?$/.exec(raw);
  if (mini) {
    out.kind = mini[1];
    out.phase = mini[2] === 'done' ? 'open' : mini[2];
    out.answered = mini[2] === 'done';
    out.variant = mini[3] || '';
  } else if (podium) {
    out.phase = 'podium';
    out.step = Math.min(3, Number(podium[1] || 0));
  } else if (raw === 'answered') {
    out.phase = 'open';
    out.answered = true;
  } else if (raw === 'reveal-wrong' || raw === 'reveal-timeout') {
    out.phase = 'reveal';
    out.variant = raw.slice(7);
  } else if (raw === 'join' || raw === 'login') {
    out.phase = raw === 'join' ? 'lobby' : 'idle';
  } else if (!['idle', 'lobby', 'intro', 'open', 'reveal', 'leaderboard', 'final'].includes(raw)) {
    out.phase = 'lobby';
  }
  return out;
}

export function createMockSocket(role) {
  const start = parsePhase(MOCK);
  const n = Math.max(0, Math.min(100, Number(params.get('n') ?? 23)));
  const players = makePlayers(n || 1);
  if (n === 0) players.length = role === 'player' ? 1 : 0;
  const meRank = Math.max(1, Math.min(players.length || 1, Number(params.get('rank') ?? 4)));
  const sim = {
    phase: start.phase,
    qi: start.kind
      ? QUIZ.questions.findIndex((q) => q.type === start.kind)
      : Math.max(0, Math.min(QUIZ.questions.length - 1, Number(params.get('q') ?? 0))),
    step: start.step,
    answered: null,
    stopElapsed: null, // 7.77초 멈추기: 내가 누른 기록(없으면 null)
    hand: null, // 가위바위보: 내가 확정한 손과 판돈 비율
    betPct: null,
    variant: start.variant,
    openEnd: 0,
    autoEnd: 0, // 정답 공개 뒤 자동 전환 예정 시각. 걸려 있지 않으면 0
    entered: false, // 첫 화면(주소로 고른 단계)을 이미 그렸는지
    timer: 0,
    ticker: 0,
    progress: 0,
    joined: false,
  };
  const handlers = {};
  const fire = (ev, data) => (handlers[ev] || []).forEach((fn) => fn(data));
  const me = () => players[meRank - 1] || players[0];
  const question = () => QUIZ.questions[sim.qi];
  const openMs = (q) => (kindOfQ(q) === 'stop' ? q.targetMs + STOP_EXTRA_MS : FAST ? 2000 : q.timeLimitSec * 1000);

  /** 7.77초 멈추기 결과(서버 scoring.stopResults 와 같은 규칙: 오차 절댓값 순, 동률은 같은 순위, STOP_MAX_SCORE~STOP_MIN_SCORE점). */
  function stopResult(q) {
    const mine = role === 'player' ? me() : null;
    const entries = [];
    let none = 0;
    players.forEach((p, i) => {
      if (p === mine) {
        const elapsedMs = sim.variant === 'none' ? null : sim.stopElapsed ?? q.targetMs + 42;
        if (elapsedMs == null) none += 1;
        else entries.push({ p, elapsedMs, source: 'client' });
      } else if (i % 8 === 7) none += 1;
      else if (i % 11 === 3 && players.length > 4) entries.push({ p, elapsedMs: q.targetMs + 12, source: 'client' }); // 동률 예시
      else entries.push({ p, elapsedMs: q.targetMs + ((i * 137) % 1900) - 800 + (i % 2 ? 12 : 0), source: i % 6 === 5 ? 'server' : 'client' });
    });
    entries.forEach((e) => {
      e.errorMs = e.elapsedMs - q.targetMs;
    });
    entries.sort((a, b) => Math.abs(a.errorMs) - Math.abs(b.errorMs));
    const n = entries.length;
    entries.forEach((e, i) => {
      const tied = i > 0 && Math.abs(entries[i - 1].errorMs) === Math.abs(e.errorMs);
      e.rank = tied ? entries[i - 1].rank : i + 1;
      e.gained = n === 1 ? STOP_MAX_SCORE : Math.round(STOP_MAX_SCORE - ((STOP_MAX_SCORE - STOP_MIN_SCORE) * (e.rank - 1)) / (n - 1));
    });
    return { entries, none, mine: entries.find((e) => e.p === mine) || null };
  }

  /** 가위바위보 결과. 서버 손은 바위로 고정(mock). */
  function rpsResult() {
    const houseHand = 'rock';
    const mine = role === 'player' ? me() : null;
    const hands = { rock: 0, paper: 0, scissors: 0 };
    const outcomes = { win: 0, lose: 0, tie: 0, none: 0 };
    const movers = [];
    let my = { hand: null, betPct: null, stake: 0, outcome: null, gained: 0 };
    players.forEach((p, i) => {
      let hand = HAND_IDS[(i * 7 + 1) % 3];
      let betPct = RPS_BET_OPTIONS[(i * 5 + 2) % 4];
      if (p === mine) {
        hand = sim.variant === 'none' ? null : sim.hand ?? { lose: 'scissors', tie: 'rock' }[sim.variant] ?? 'paper';
        betPct = sim.hand ? sim.betPct : 50;
      } else if (i % 9 === 8) hand = null;
      if (!hand) {
        outcomes.none += 1;
        return;
      }
      const stake = rpsStake(p.score, betPct);
      const outcome = rpsOutcome(hand, houseHand);
      const delta = outcome === 'win' ? stake : outcome === 'lose' ? -Math.min(stake, p.score) : 0;
      hands[hand] += 1;
      outcomes[outcome] += 1;
      if (delta) movers.push({ playerId: p.playerId, nickname: p.nickname, hand, stake, delta });
      if (p === mine) my = { hand, betPct, stake, outcome, gained: delta };
    });
    movers.sort((a, b) => b.delta - a.delta);
    return { houseHand, hands, outcomes, movers, my };
  }

  /** 미니게임 항목의 state (intro/open/reveal). 일반 문제와 달리 question·correctChoiceId·counts 가 없다. */
  function buildMini(s, q, kind) {
    const isPlayer = role === 'player';
    const setup = kind === 'stop'
      ? { kind, targetMs: q.targetMs }
      : { kind, betOptions: [...RPS_BET_OPTIONS], minStake: RPS_MIN_STAKE };
    if (sim.phase === 'intro') {
      s.remainingMs = Math.max(0, sim.openEnd - performance.now());
      s.mini = setup;
    } else if (sim.phase === 'open') {
      s.durationMs = openMs(q);
      s.remainingMs = Math.max(0, sim.openEnd - performance.now());
      s.mini = kind === 'stop' ? { ...setup, hideAfterMs: STOP_HIDE_AFTER_MS } : setup;
      if (role === 'host') s.progress = { answered: sim.progress, total: players.length };
      else if (kind === 'stop') Object.assign(s.me, { stopped: sim.stopElapsed != null, canAnswer: sim.stopElapsed == null });
      else Object.assign(s.me, { hand: sim.hand, betPct: sim.hand ? sim.betPct : null, canAnswer: !sim.hand });
    } else if (kind === 'stop') {
      const r = stopResult(q);
      const rows = r.entries.map((e) => ({
        rank: e.rank, playerId: e.p.playerId, nickname: e.p.nickname, elapsedMs: e.elapsedMs, errorMs: e.errorMs, gained: e.gained, source: e.source,
      }));
      if (isPlayer) {
        s.mini = {
          kind, targetMs: q.targetMs, recordCount: rows.length,
          top: rows.slice(0, 3).map(({ rank, nickname, elapsedMs, errorMs }) => ({ rank, nickname, elapsedMs, errorMs })),
        };
        Object.assign(s.me, {
          elapsedMs: r.mine?.elapsedMs ?? null, errorMs: r.mine?.errorMs ?? null, stopRank: r.mine?.rank ?? null,
          gained: r.mine?.gained ?? 0, rank: meRank, canAnswer: true,
        });
      } else s.mini = { kind, targetMs: q.targetMs, records: rows, noRecordCount: r.none };
    } else {
      const r = rpsResult();
      s.mini = { kind, houseHand: r.houseHand, outcomes: r.outcomes };
      if (isPlayer) Object.assign(s.me, { ...r.my, rank: meRank, canAnswer: true });
      else Object.assign(s.mini, { hands: r.hands, movers: r.movers });
    }
    return s;
  }

  function buildState() {
    const q = question();
    const kind = kindOfQ(q);
    const s = {
      phase: sim.phase,
      questionIndex: sim.qi,
      questionCount: QUIZ.questions.length,
      playerCount: players.length,
      title: QUIZ.title,
    };
    if (role === 'host') {
      if (sim.phase !== 'idle') {
        s.code = CODE;
        s.joinUrl = `${location.origin}/?code=${CODE}`;
      }
    } else {
      const p = me();
      s.me = { playerId: p.playerId, nickname: p.nickname, score: p.score };
    }
    if (['intro', 'open', 'reveal', 'leaderboard'].includes(sim.phase)) s.kind = kind;
    if (kind !== 'quiz' && ['intro', 'open', 'reveal'].includes(sim.phase)) return buildMini(s, q, kind);
    const pubQ = {
      body: { text: q.body.text, imageUrl: urlOf(q.body.imageId) },
      choices: q.choices.map((c) => ({ id: c.id, text: c.text, imageUrl: urlOf(c.imageId) })),
    };
    if (sim.phase === 'intro') {
      s.remainingMs = Math.max(0, sim.openEnd - performance.now());
      s.preload = [q.body.imageId, ...q.choices.map((c) => c.imageId)].map(urlOf).filter(Boolean);
    } else if (sim.phase === 'open') {
      s.question = pubQ;
      s.durationMs = FAST ? 2000 : q.timeLimitSec * 1000;
      s.remainingMs = Math.max(0, sim.openEnd - performance.now());
      if (role === 'player') s.me.answeredChoiceId = sim.answered;
    } else if (sim.phase === 'reveal') {
      s.question = pubQ;
      if (sim.autoEnd) s.autoNextMs = Math.max(0, sim.autoEnd - performance.now());
      s.correctChoiceId = q.answerChoiceId;
      s.counts = {};
      q.choices.forEach((c) => {
        s.counts[c.id] = c.id === q.answerChoiceId ? Math.ceil(players.length * 0.5) : Math.floor(players.length * 0.5 / (q.choices.length - 1));
      });
      if (role === 'player') {
        const wrongId = q.choices.find((c) => c.id !== q.answerChoiceId).id;
        let choiceId = sim.answered ?? q.answerChoiceId;
        if (sim.variant === 'wrong') choiceId = wrongId;
        if (sim.variant === 'timeout') choiceId = null;
        const correct = choiceId === q.answerChoiceId;
        Object.assign(s.me, { choiceId, correct, gained: correct ? 812 : 0, rank: meRank });
      }
    } else if (sim.phase === 'leaderboard') {
      // 서버 계약에 맞춘다: 직전 점수 = score - gained(0 이상), rankDelta = 직전 순위 - 현재 순위.
      // 첫 항목은 모두 0점에서 시작하므로 gained = score, rankDelta = 0 이다.
      const first = sim.qi === 0;
      s.ranking = players.map((p, i) => ({
        rank: p.rank, playerId: p.playerId, nickname: p.nickname, score: p.score, rankDelta: 0,
        // 가위바위보 뒤의 순위표에는 잃은 점수(음수)가 섞인다.
        gained: first ? p.score : kind === 'rps' && i % 3 === 1 ? -Math.max(300, p.gained) : Math.min(p.gained, p.score),
      }));
      if (!first) {
        [...s.ranking]
          .sort((a, b) => (b.score - b.gained) - (a.score - a.gained))
          .forEach((r, i) => {
            r.rankDelta = i + 1 - r.rank;
          });
      }
      if (role === 'player') s.me.rank = meRank;
    } else if (sim.phase === 'podium') {
      s.step = sim.step;
      s.revealed = [3, 2, 1].slice(0, sim.step)
        .map((r) => players[r - 1])
        .filter(Boolean)
        .map((p) => ({ rank: p.rank, nickname: p.nickname, score: p.score }));
    } else if (sim.phase === 'final') {
      s.ranking = players.map((p) => ({
        rank: p.rank, playerId: p.playerId, nickname: p.nickname, score: p.score,
        correctCount: p.correctCount, correctTimeMs: p.correctTimeMs,
      }));
    }
    return s;
  }

  const push = () => fire('state', buildState());
  const pushPlayers = () => {
    if (role === 'host') fire('players', { players: players.map(({ playerId, nickname, connected }) => ({ playerId, nickname, connected })) });
  };

  function enter(phase) {
    clearTimeout(sim.timer);
    clearInterval(sim.ticker);
    const live = sim.entered; // 주소로 고른 첫 화면이 아니라 진행하다 들어온 단계인지
    sim.entered = true;
    sim.autoEnd = 0;
    sim.phase = phase;
    if (phase === 'reveal' && live && kindOfQ(question()) === 'quiz') {
      // 일반 문제의 정답 공개만 자동으로 순위표로 넘어간다. 미니게임 결과는 진행자가 넘긴다.
      sim.autoEnd = performance.now() + REVEAL_AUTO_MS;
      sim.timer = setTimeout(() => enter('leaderboard'), REVEAL_AUTO_MS);
    } else if (phase === 'intro') {
      sim.openEnd = performance.now() + 3000;
      sim.timer = setTimeout(() => enter('open'), 3000);
    } else if (phase === 'open') {
      sim.variant = '';
      const done = start.answered && !sim.usedAnswered;
      const kind = kindOfQ(question());
      sim.answered = done && kind === 'quiz' ? question().choices[0].id : null;
      sim.stopElapsed = done && kind === 'stop' ? question().targetMs + 42 : null;
      sim.hand = done && kind === 'rps' ? 'scissors' : null;
      sim.betPct = sim.hand ? 50 : null;
      sim.usedAnswered = true;
      const ms = openMs(question());
      sim.openEnd = performance.now() + ms;
      sim.timer = setTimeout(() => enter('reveal'), ms);
      sim.progress = 0;
      if (role === 'host') {
        sim.ticker = setInterval(() => {
          if (sim.progress < players.length) sim.progress += 1;
          fire('progress', { answered: sim.progress, total: players.length });
        }, 700);
      }
    }
    push();
  }

  function handle(ev, payload, ack) {
    if (ev === 'player:join') {
      if (payload?.code === '0000') return ack({ ok: false, error: 'BAD_CODE' });
      if (payload?.nickname === '중복') return ack({ ok: false, error: 'NAME_TAKEN' });
      if (payload?.nickname === '종료') return ack({ ok: false, error: 'GAME_ENDED' });
      sim.joined = true;
      const p = me();
      if (!payload.playerToken && payload.nickname) p.nickname = payload.nickname;
      ack({ ok: true, playerId: p.playerId, playerToken: 'mock-token', nickname: p.nickname });
      return push();
    }
    if (ev === 'player:stop' || ev === 'player:rps') {
      const kind = ev.slice(7);
      if (sim.phase !== 'open' || payload?.questionIndex !== sim.qi || kindOfQ(question()) !== kind) return ack({ ok: false, error: 'NOT_OPEN' });
      if (sim.stopElapsed != null || sim.hand) return ack({ ok: false, error: 'ALREADY_ANSWERED' });
      if (kind === 'stop') {
        if (!Number.isInteger(payload.elapsedMs) || payload.elapsedMs < 0) return ack({ ok: false, error: 'BAD_INPUT' });
        sim.stopElapsed = payload.elapsedMs;
      } else {
        if (!HAND_IDS.includes(payload.hand) || !RPS_BET_OPTIONS.includes(payload.betPct)) return ack({ ok: false, error: 'BAD_INPUT' });
        sim.hand = payload.hand;
        sim.betPct = payload.betPct;
      }
      ack({ ok: true });
      return push();
    }
    if (ev === 'player:answer') {
      if (sim.phase !== 'open' || payload?.questionIndex !== sim.qi || kindOfQ(question()) !== 'quiz') return ack({ ok: false, error: 'NOT_OPEN' });
      if (sim.answered) return ack({ ok: false, error: 'ALREADY_ANSWERED' });
      if (!question().choices.some((c) => c.id === payload.choiceId)) return ack({ ok: false, error: 'BAD_CHOICE' });
      sim.answered = payload.choiceId;
      ack({ ok: true });
      return push();
    }
    if (ev === 'host:create') {
      sim.qi = 0;
      sim.step = 0;
      ack({ ok: true, code: CODE });
      enter('lobby');
      return pushPlayers();
    }
    if (ev === 'host:next') {
      // 진행자가 보고 누른 단계·문항이 지금과 다르면 넘기지 않는다(자동 전환과 겹친 입력).
      if ((payload?.from !== undefined && payload.from !== sim.phase)
        || (payload?.questionIndex !== undefined && payload.questionIndex !== sim.qi)) {
        return ack({ ok: true, phase: sim.phase, stale: true });
      }
      const last = sim.qi >= QUIZ.questions.length - 1;
      if (sim.phase === 'lobby') enter('intro');
      else if (sim.phase === 'reveal') enter('leaderboard');
      else if (sim.phase === 'leaderboard') {
        if (last) {
          sim.step = 0;
          enter('podium');
        } else {
          sim.qi += 1;
          enter('intro');
        }
      } else if (sim.phase === 'podium') {
        if (sim.step >= 3) enter('final');
        else {
          sim.step += 1;
          push();
        }
      }
      return ack({ ok: true, phase: sim.phase });
    }
    if (ev === 'host:kick') {
      const i = players.findIndex((p) => p.playerId === payload?.playerId);
      if (i >= 0) players.splice(i, 1);
      ack({ ok: true });
      pushPlayers();
      return push();
    }
    if (ev === 'host:end') {
      ack({ ok: true });
      return enter('idle');
    }
    return ack({ ok: false, error: 'UNKNOWN_EVENT' });
  }

  const socket = {
    connected: false,
    mock: true,
    on(ev, fn) {
      (handlers[ev] ||= []).push(fn);
      return socket;
    },
    emit(ev, payload, ack) {
      setTimeout(() => handle(ev, payload, typeof ack === 'function' ? ack : () => {}), 150);
      return socket;
    },
    connect() { return socket; },
    disconnect() { return socket; },
  };

  setTimeout(() => {
    socket.connected = true;
    fire('connect');
    // 참가자에게는 입장 전에도 state 가 먼저 갈 수 있다(화면은 순서에 의존하지 않아야 한다).
    enter(sim.phase);
    pushPlayers();
    if (params.get('offline')) {
      setTimeout(() => {
        socket.connected = false;
        fire('disconnect', 'transport close');
      }, 1500);
    }
  }, 50);

  return socket;
}

/** 참가자 mock: `mock=join` 이 아니면 저장된 토큰이 있는 것처럼 바로 재입장한다. */
export function mockSavedPlayer() {
  return MOCK === 'join' ? null : { code: CODE, playerToken: 'mock-token', nickname: '루돌프' };
}

export function mockQrUrl() {
  return svgData('QR 자리 (mock)', 45);
}

/* ---------- 가짜 어드민 API ---------- */

let authed = MOCK !== 'login';
let seq = 100;
const blobUrls = {};
const withUrls = (quiz) => ({
  title: quiz.title,
  questions: quiz.questions.map(questionOut),
});
function questionOut(q) {
  const u = (id) => (id ? MOCK_IMAGES[id] || blobUrls[id] || null : null);
  return {
    id: q.id,
    ...(q.type ? { type: q.type } : {}),
    ...(q.type === 'stop' ? { targetMs: q.targetMs } : {}),
    body: { text: q.body.text, imageId: q.body.imageId, imageUrl: u(q.body.imageId) },
    choices: q.choices.map((c) => ({ id: c.id, text: c.text, imageId: c.imageId, imageUrl: u(c.imageId) })),
    answerChoiceId: q.answerChoiceId,
    timeLimitSec: q.timeLimitSec,
  };
}
let adminQuiz = JSON.parse(JSON.stringify(QUIZ));

function questionIn(payload, id, prev) {
  if (prev && (prev.type || 'quiz') !== (payload.type || 'quiz')) throw new ApiError(400, 'BAD_REQUEST', '문제 유형은 바꿀 수 없습니다. (mock)');
  if (payload.type === 'stop') {
    const t = payload.targetMs ?? 7770;
    if (!Number.isInteger(t) || t < 1000 || t > 20000) throw new ApiError(400, 'BAD_REQUEST', '목표 시간은 1~20초여야 합니다. (mock)');
    return {
      id: id || `q${++seq}`, type: 'stop', targetMs: t,
      body: { text: `${(t / 1000).toFixed(2)}초 멈추기`, imageId: null }, choices: [], answerChoiceId: null, timeLimitSec: Math.ceil(t / 1000) + 5,
    };
  }
  if (payload.type === 'rps') {
    const t = payload.timeLimitSec ?? 20;
    if (!Number.isInteger(t) || t < 5 || t > 60) throw new ApiError(400, 'BAD_REQUEST', '제한 시간은 5~60초여야 합니다. (mock)');
    return { id: id || `q${++seq}`, type: 'rps', body: { text: '베팅 가위바위보', imageId: null }, choices: [], answerChoiceId: null, timeLimitSec: t };
  }
  if (payload.type != null && payload.type !== 'quiz') throw new ApiError(400, 'BAD_REQUEST', '알 수 없는 문제 유형입니다. (mock)');
  const choices = (payload.choices || []).map((c) => ({ id: `c${++seq}`, text: c.text || '', imageId: c.imageId || null }));
  if (choices.length < 2 || choices.length > 4 || !choices[payload.answerIndex]) {
    throw new ApiError(400, 'BAD_REQUEST', '보기 또는 정답이 올바르지 않습니다. (mock)');
  }
  return {
    id: id || `q${++seq}`,
    body: { text: payload.body?.text || '', imageId: payload.body?.imageId || null },
    choices,
    answerChoiceId: choices[payload.answerIndex].id,
    timeLimitSec: payload.timeLimitSec,
  };
}

export async function mockApi(method, path, body) {
  await new Promise((r) => setTimeout(r, 150));
  const route = `${method} ${path}`;
  if (route === 'POST /api/admin/login') {
    if (body?.password === 'wrong') throw new ApiError(401, 'UNAUTHORIZED', '');
    authed = true;
    return null;
  }
  if (route === 'POST /api/admin/logout') {
    authed = false;
    return null;
  }
  if (!authed) throw new ApiError(401, 'UNAUTHORIZED', '');
  if (route === 'GET /api/admin/session') return { ok: true };
  if (route === 'GET /api/admin/quiz') return withUrls(adminQuiz);
  if (route === 'PUT /api/admin/quiz/title') {
    adminQuiz.title = String(body.title);
    return withUrls(adminQuiz);
  }
  if (route === 'POST /api/admin/questions') {
    const q = questionIn(body);
    adminQuiz.questions.push(q);
    return questionOut(q);
  }
  if (route === 'PUT /api/admin/questions/order') {
    const byId = new Map(adminQuiz.questions.map((q) => [q.id, q]));
    if (body.ids.length !== byId.size || !body.ids.every((id) => byId.has(id))) throw new ApiError(400, 'BAD_ORDER', '');
    adminQuiz.questions = body.ids.map((id) => byId.get(id));
    return withUrls(adminQuiz);
  }
  const m = /^\/api\/admin\/questions\/([^/]+)$/.exec(path);
  if (m) {
    const i = adminQuiz.questions.findIndex((q) => q.id === decodeURIComponent(m[1]));
    if (method === 'DELETE') {
      if (i >= 0) adminQuiz.questions.splice(i, 1);
      return null;
    }
    if (method === 'PUT') {
      if (i < 0) throw new ApiError(404, 'NOT_FOUND', '');
      adminQuiz.questions[i] = questionIn(body, adminQuiz.questions[i].id, adminQuiz.questions[i]);
      return questionOut(adminQuiz.questions[i]);
    }
  }
  if (route === 'POST /api/admin/images') {
    const imageId = `mockUpload${++seq}`;
    blobUrls[imageId] = URL.createObjectURL(body);
    return { imageId, url: blobUrls[imageId] };
  }
  if (route === 'GET /api/admin/export') return { version: 1, quiz: JSON.parse(JSON.stringify(adminQuiz)), images: [] };
  if (route === 'POST /api/admin/import') {
    adminQuiz = JSON.parse(JSON.stringify(body.quiz));
    return withUrls(adminQuiz);
  }
  if (route === 'DELETE /api/admin/data') {
    adminQuiz = { title: '', questions: [] };
    return null;
  }
  throw new ApiError(404, 'NOT_FOUND', `mock 에 없는 경로: ${route}`);
}

/* ---------- phase 이동 막대 ---------- */

const BAR = {
  player: ['join', 'lobby', 'intro', 'open', 'answered', 'reveal', 'reveal-wrong', 'reveal-timeout', 'leaderboard', 'podium2', 'podium3', 'final', 'idle',
    'stop-intro', 'stop-open', 'stop-done', 'stop-reveal', 'stop-reveal-none',
    'rps-intro', 'rps-open', 'rps-done', 'rps-reveal', 'rps-reveal-lose', 'rps-reveal-tie', 'rps-reveal-none', 'rps-leaderboard'],
  host: ['login', 'idle', 'lobby', 'intro', 'open', 'reveal', 'leaderboard', 'podium0', 'podium1', 'podium2', 'podium3', 'final',
    'stop-intro', 'stop-open', 'stop-reveal', 'rps-intro', 'rps-open', 'rps-reveal', 'rps-leaderboard'],
  admin: ['login', 'list'],
};

export function mountMockBar(role) {
  const link = (label, mutate) => {
    const p = new URLSearchParams(location.search);
    mutate(p);
    return h('a', { href: `${location.pathname}?${p}`, text: label });
  };
  const bar = h('nav', { class: 'mockbar' }, h('strong', { text: 'MOCK' }));
  for (const name of BAR[role] || []) {
    const a = link(name, (p) => p.set('mock', name));
    if (name === MOCK) a.className = 'on';
    bar.append(a);
  }
  if (role !== 'admin') {
    bar.append(h('span', { text: '| 문제' }));
    QUIZ.questions.forEach((_, i) => bar.append(link(`q${i}`, (p) => p.set('q', i))));
    bar.append(h('span', { text: '| 인원' }));
    [0, 3, 23, 100].forEach((i) => bar.append(link(`n${i}`, (p) => p.set('n', i))));
    if (role === 'player') {
      bar.append(h('span', { text: '| 내 순위' }));
      [1, 4, 20].forEach((i) => bar.append(link(`r${i}`, (p) => p.set('rank', i))));
      bar.append(link('끊김', (p) => p.set('offline', 1)));
    }
  }
  document.body.classList.add('has-mock');
  document.body.append(bar);
}
