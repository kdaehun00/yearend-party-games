'use strict';

// 어드민 REST: 문제 CRUD·순서, 이미지 업로드 검증, 내보내기·가져오기, 전체 삭제, QR, 미참조 이미지 정리.

const crypto = require('node:crypto');
const express = require('express');
const QRCode = require('qrcode');
const { isValidImageId } = require('./store');
const { STOP_TARGET_DEFAULT_MS, STOP_TARGET_MIN_MS, STOP_TARGET_MAX_MS, STOP_EXTRA_MS } = require('./scoring');

const IMAGE_MAX_BYTES = 3 * 1024 * 1024;
const IMPORT_MAX = '60mb';
const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const ORPHAN_IMAGE_AGE_MS = 60 * 60 * 1000;
const TITLE_MAX = 100;
const BODY_TEXT_MAX = 500;
const CHOICE_TEXT_MAX = 100;
const MAX_QUESTIONS = 200;
const TIME_MIN = 5;
const TIME_MAX = 60;
const TIME_DEFAULT = 20;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const bad = (message) => new HttpError(400, 'VALIDATION', message);

/** 매직 바이트로 실제 형식을 판별한다. 지원하지 않는 형식(SVG 포함)은 null. */
function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  const head = buf.subarray(0, 6).toString('latin1');
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

const newId = (bytes) => crypto.randomBytes(bytes).toString('hex');
const newImageId = () => crypto.randomBytes(16).toString('base64url');
const imageUrl = (imageId) => (imageId ? `/img/${imageId}` : null);
const emptyQuiz = () => ({ title: '', questions: [] });

function cleanText(value, max, label) {
  if (value == null) return '';
  if (typeof value !== 'string') throw bad(`${label}은(는) 문자열이어야 합니다.`);
  const text = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if ([...text].length > max) throw bad(`${label}은(는) ${max}자 이하여야 합니다.`);
  return text;
}

function cleanImageId(value, imageIds, label) {
  if (value == null || value === '') return null;
  if (!isValidImageId(value) || !imageIds.has(value)) throw bad(`${label}의 이미지를 찾을 수 없습니다.`);
  return value;
}

function cleanTimeLimit(value) {
  if (value == null) return TIME_DEFAULT;
  if (!Number.isInteger(value) || value < TIME_MIN || value > TIME_MAX) {
    throw bad(`제한 시간은 ${TIME_MIN}~${TIME_MAX}초의 정수여야 합니다.`);
  }
  return value;
}

// ---- 미니게임 항목
// 일반 문제와 같은 골격(body, choices, answerChoiceId, timeLimitSec)으로 저장한다. 보기는 비워 두고
// 문구·제한 시간은 서버가 만든다. 그래서 이미지 정리·미리보기·이전 버전 서버가 이 항목을 만나도 깨지지 않는다.
const MINI_TYPES = ['stop', 'rps'];
const RPS_BODY_TEXT = '베팅 가위바위보';

/** 항목 종류. type이 없으면 일반 문제(quiz)다. 모르는 값이면 400. */
function cleanType(value, label) {
  if (value == null || value === 'quiz') return 'quiz';
  if (!MINI_TYPES.includes(value)) throw bad(`${label}의 type은 quiz, stop, rps 중 하나여야 합니다.`);
  return value;
}

function cleanTargetMs(value) {
  if (value == null) return STOP_TARGET_DEFAULT_MS;
  if (!Number.isInteger(value) || value < STOP_TARGET_MIN_MS || value > STOP_TARGET_MAX_MS) {
    throw bad(`목표 시간(targetMs)은 ${STOP_TARGET_MIN_MS}~${STOP_TARGET_MAX_MS}의 정수(ms)여야 합니다.`);
  }
  return value;
}

/** 미니게임 항목의 저장 형식. stop은 targetMs만, rps는 timeLimitSec만 입력에서 받는다. */
function miniQuestion(type, id, input) {
  if (type === 'stop') {
    const targetMs = cleanTargetMs(input.targetMs);
    return {
      id,
      type,
      targetMs,
      body: { text: `${(targetMs / 1000).toFixed(2)}초 멈추기`, imageId: null },
      choices: [],
      answerChoiceId: null,
      // 실제 진행 시간은 targetMs에서 파생한다. 이 값은 type을 모르는 이전 버전 서버를 위한 것이다.
      timeLimitSec: Math.ceil(targetMs / 1000) + STOP_EXTRA_MS / 1000,
    };
  }
  return {
    id,
    type,
    body: { text: RPS_BODY_TEXT, imageId: null },
    choices: [],
    answerChoiceId: null,
    timeLimitSec: cleanTimeLimit(input.timeLimitSec),
  };
}

/**
 * 어드민 입력(id 없는 Question, 정답은 answerIndex)을 저장 형식으로 바꾼다.
 * 수정일 때 보기에 기존 id가 그대로 오면 유지하고, 없거나 모르는 id면 새로 발급한다.
 * type이 stop·rps면 미니게임 항목으로 정리한다. 수정으로 type을 바꿀 수는 없다.
 */
function normalizeQuestionInput(input, existing, imageIds) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('요청 본문이 올바르지 않습니다.');
  const type = cleanType(input.type, '항목');
  const existingType = existing && MINI_TYPES.includes(existing.type) ? existing.type : 'quiz';
  if (existing && type !== existingType) {
    throw bad('항목의 type은 바꿀 수 없습니다. 지우고 새로 추가하세요.');
  }
  if (type !== 'quiz') return miniQuestion(type, existing ? existing.id : newId(8), input);
  const bodyIn = input.body && typeof input.body === 'object' ? input.body : {};
  const body = {
    text: cleanText(bodyIn.text, BODY_TEXT_MAX, '문제 문구'),
    imageId: cleanImageId(bodyIn.imageId, imageIds, '문제'),
  };
  if (!body.text && !body.imageId) throw bad('문제에는 문구나 이미지 중 하나 이상이 필요합니다.');

  if (!Array.isArray(input.choices) || input.choices.length < 2 || input.choices.length > 4) {
    throw bad('보기는 2~4개여야 합니다.');
  }
  const keepable = new Set(existing ? existing.choices.map((c) => c.id) : []);
  const used = new Set();
  const choices = input.choices.map((c, i) => {
    if (!c || typeof c !== 'object') throw bad(`보기 ${i + 1}이(가) 올바르지 않습니다.`);
    const choice = {
      id: null,
      text: cleanText(c.text, CHOICE_TEXT_MAX, `보기 ${i + 1}`),
      imageId: cleanImageId(c.imageId, imageIds, `보기 ${i + 1}`),
    };
    if (!choice.text && !choice.imageId) throw bad(`보기 ${i + 1}에는 문구나 이미지 중 하나 이상이 필요합니다.`);
    choice.id = typeof c.id === 'string' && keepable.has(c.id) && !used.has(c.id) ? c.id : null;
    if (choice.id) used.add(choice.id);
    return choice;
  });
  for (const choice of choices) {
    if (choice.id) continue;
    let id;
    do { id = newId(6); } while (used.has(id) || keepable.has(id));
    choice.id = id;
    used.add(id);
  }

  let answerIndex = input.answerIndex;
  if (answerIndex == null && typeof input.answerChoiceId === 'string') {
    // 조회한 문제를 그대로 되돌려 보낸 경우를 받아 준다.
    const idx = choices.findIndex((c) => c.id === input.answerChoiceId);
    if (idx >= 0) answerIndex = idx;
  }
  if (!Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex >= choices.length) {
    throw bad('answerIndex는 보기 범위 안의 정수여야 합니다.');
  }

  return {
    id: existing ? existing.id : newId(8),
    body,
    choices,
    answerChoiceId: choices[answerIndex].id,
    timeLimitSec: cleanTimeLimit(input.timeLimitSec),
  };
}

/** 가져오기 파일의 quiz를 검증하고 저장 형식으로 정리한다(id는 파일 값을 유지). */
function normalizeImportedQuiz(quiz, imageIds) {
  if (!quiz || typeof quiz !== 'object') throw bad('quiz가 없습니다.');
  if (!Array.isArray(quiz.questions) || quiz.questions.length > MAX_QUESTIONS) throw bad('questions가 올바르지 않습니다.');
  const questionIds = new Set();
  const questions = quiz.questions.map((q, qi) => {
    const label = `문제 ${qi + 1}`;
    if (!q || typeof q !== 'object') throw bad(`${label}이(가) 올바르지 않습니다.`);
    if (typeof q.id !== 'string' || !ID_RE.test(q.id) || questionIds.has(q.id)) throw bad(`${label}의 id가 올바르지 않습니다.`);
    questionIds.add(q.id);
    const type = cleanType(q.type, label);
    if (type !== 'quiz') return miniQuestion(type, q.id, q);
    const bodyIn = q.body && typeof q.body === 'object' ? q.body : {};
    const body = {
      text: cleanText(bodyIn.text, BODY_TEXT_MAX, `${label} 문구`),
      imageId: cleanImageId(bodyIn.imageId, imageIds, label),
    };
    if (!body.text && !body.imageId) throw bad(`${label}에는 문구나 이미지 중 하나 이상이 필요합니다.`);
    if (!Array.isArray(q.choices) || q.choices.length < 2 || q.choices.length > 4) throw bad(`${label}의 보기는 2~4개여야 합니다.`);
    const choiceIds = new Set();
    const choices = q.choices.map((c, ci) => {
      const cl = `${label} 보기 ${ci + 1}`;
      if (!c || typeof c !== 'object') throw bad(`${cl}이(가) 올바르지 않습니다.`);
      if (typeof c.id !== 'string' || !ID_RE.test(c.id) || choiceIds.has(c.id)) throw bad(`${cl}의 id가 올바르지 않습니다.`);
      choiceIds.add(c.id);
      const choice = { id: c.id, text: cleanText(c.text, CHOICE_TEXT_MAX, cl), imageId: cleanImageId(c.imageId, imageIds, cl) };
      if (!choice.text && !choice.imageId) throw bad(`${cl}에는 문구나 이미지 중 하나 이상이 필요합니다.`);
      return choice;
    });
    if (!choiceIds.has(q.answerChoiceId)) throw bad(`${label}의 정답이 보기에 없습니다.`);
    return { id: q.id, body, choices, answerChoiceId: q.answerChoiceId, timeLimitSec: cleanTimeLimit(q.timeLimitSec) };
  });
  return { title: cleanText(quiz.title, TITLE_MAX, '제목'), questions };
}

function referencedImageIds(quiz) {
  const ids = new Set();
  for (const q of (quiz && quiz.questions) || []) {
    if (q.body.imageId) ids.add(q.body.imageId);
    for (const c of q.choices) if (c.imageId) ids.add(c.imageId);
  }
  return ids;
}

/** 어드민 응답용: 정답 포함, 이미지마다 imageUrl 추가. */
function decorateQuestion(q) {
  if (MINI_TYPES.includes(q.type)) {
    const mini = {
      id: q.id,
      type: q.type,
      body: { text: q.body.text, imageId: null, imageUrl: null },
      choices: [],
      answerChoiceId: null,
      timeLimitSec: q.timeLimitSec,
    };
    if (q.type === 'stop') mini.targetMs = q.targetMs;
    return mini;
  }
  return {
    id: q.id,
    body: { text: q.body.text, imageId: q.body.imageId, imageUrl: imageUrl(q.body.imageId) },
    choices: q.choices.map((c) => ({ id: c.id, text: c.text, imageId: c.imageId, imageUrl: imageUrl(c.imageId) })),
    answerChoiceId: q.answerChoiceId,
    timeLimitSec: q.timeLimitSec,
  };
}
const decorateQuiz = (quiz) => ({ title: quiz.title, questions: quiz.questions.map(decorateQuestion) });

function createAdminRouter({ store, auth, game, publicOrigin, now = Date.now }) {
  const router = express.Router();
  const json = express.json({ limit: '200kb' });
  const bigJson = express.json({ limit: IMPORT_MAX });
  const rawImage = express.raw({ type: () => true, limit: IMAGE_MAX_BYTES });

  // 읽고-고치고-쓰기가 겹치지 않도록 수정 요청을 한 줄로 세운다.
  let chain = Promise.resolve();
  const locked = (fn) => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };

  const loadQuiz = async () => (await store.loadQuiz()) || emptyQuiz();
  const knownImageIds = async () => new Set(await store.listImageIds());

  /** 문제에서 참조되지 않고 1시간 이상 지난 이미지를 지운다. 진행 중인 게임이 쓰는 이미지는 남긴다. */
  async function cleanupImages(quiz) {
    const keep = referencedImageIds(quiz);
    for (const id of game.referencedImageIds()) keep.add(id);
    const cutoff = now() - ORPHAN_IMAGE_AGE_MS;
    const stale = (await store.listImages()).filter((i) => !keep.has(i.id) && i.createdAt < cutoff).map((i) => i.id);
    if (stale.length) await store.deleteImages(stale);
    return stale;
  }

  async function saveQuiz(quiz) {
    await store.saveQuiz(quiz);
    try { await cleanupImages(quiz); } catch (err) { console.error('[admin] 이미지 정리 실패:', err.message); }
  }

  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  // ---- 인증
  router.post('/admin/login', json, auth.loginHandler);
  router.post('/admin/logout', auth.logoutHandler);
  router.get('/admin/session', auth.requireAdmin, (req, res) => res.json({ ok: true }));

  // 아래는 모두 쿠키 필요. 본문을 읽기 전에 인증부터 본다.
  router.use(['/admin', '/host'], auth.requireAdmin);

  // ---- 문제
  router.get('/admin/quiz', async (req, res) => {
    res.json(decorateQuiz(await loadQuiz()));
  });

  router.put('/admin/quiz/title', json, async (req, res) => {
    const title = cleanText(req.body && req.body.title, TITLE_MAX, '제목');
    const quiz = await locked(async () => {
      const q = await loadQuiz();
      q.title = title;
      await saveQuiz(q);
      return q;
    });
    res.json(decorateQuiz(quiz));
  });

  router.post('/admin/questions', json, async (req, res) => {
    const question = await locked(async () => {
      const quiz = await loadQuiz();
      if (quiz.questions.length >= MAX_QUESTIONS) throw bad(`문제는 최대 ${MAX_QUESTIONS}개입니다.`);
      const q = normalizeQuestionInput(req.body, null, await knownImageIds());
      quiz.questions.push(q);
      await saveQuiz(quiz);
      return q;
    });
    res.status(201).json(decorateQuestion(question));
  });

  // ':id'보다 먼저 등록해야 'order'가 문제 id로 해석되지 않는다.
  router.put('/admin/questions/order', json, async (req, res) => {
    const ids = req.body && req.body.ids;
    const quiz = await locked(async () => {
      const q = await loadQuiz();
      const byId = new Map(q.questions.map((x) => [x.id, x]));
      const valid = Array.isArray(ids)
        && ids.length === byId.size
        && new Set(ids).size === ids.length
        && ids.every((id) => byId.has(id));
      if (!valid) throw bad('ids는 전체 문제 id의 순열이어야 합니다.');
      q.questions = ids.map((id) => byId.get(id));
      await saveQuiz(q);
      return q;
    });
    res.json(decorateQuiz(quiz));
  });

  router.put('/admin/questions/:id', json, async (req, res) => {
    const question = await locked(async () => {
      const quiz = await loadQuiz();
      const index = quiz.questions.findIndex((x) => x.id === req.params.id);
      if (index < 0) throw new HttpError(404, 'NOT_FOUND', '문제를 찾을 수 없습니다.');
      const q = normalizeQuestionInput(req.body, quiz.questions[index], await knownImageIds());
      quiz.questions[index] = q;
      await saveQuiz(quiz);
      return q;
    });
    res.json(decorateQuestion(question));
  });

  router.delete('/admin/questions/:id', async (req, res) => {
    await locked(async () => {
      const quiz = await loadQuiz();
      const remaining = quiz.questions.filter((x) => x.id !== req.params.id);
      if (remaining.length === quiz.questions.length) throw new HttpError(404, 'NOT_FOUND', '문제를 찾을 수 없습니다.');
      quiz.questions = remaining;
      await saveQuiz(quiz);
    });
    res.status(204).end();
  });

  // ---- 이미지
  router.post('/admin/images', (req, res, next) => {
    const declared = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_MIME.includes(declared)) {
      return next(new HttpError(400, 'BAD_IMAGE', 'Content-Type은 image/jpeg, image/png, image/webp, image/gif 중 하나여야 합니다.'));
    }
    req.declaredMime = declared;
    return next();
  }, rawImage, async (req, res) => {
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) throw new HttpError(400, 'BAD_IMAGE', '이미지 본문이 비어 있습니다.');
    // 선언한 형식이 아니라 실제 바이트로 판별한다. SVG·위장 파일은 여기서 걸린다.
    const actual = sniffImage(buf);
    if (!actual || actual !== req.declaredMime) {
      throw new HttpError(400, 'BAD_IMAGE', '이미지 내용이 선언한 형식과 다르거나 지원하지 않는 형식입니다.');
    }
    const imageId = newImageId();
    await store.putImage(imageId, actual, buf);
    res.status(201).json({ imageId, url: imageUrl(imageId) });
  });

  // ---- 내보내기 / 가져오기 / 전체 삭제
  router.get('/admin/export', async (req, res) => {
    const quiz = await loadQuiz();
    const images = [];
    for (const id of referencedImageIds(quiz)) {
      const img = await store.getImage(id);
      if (img) images.push({ id, mime: img.mime, base64: img.data.toString('base64') });
    }
    const stamp = new Date(now()).toISOString().slice(0, 10).replace(/-/g, '');
    res.set('Content-Disposition', `attachment; filename="quiz-export-${stamp}.json"`);
    res.json({ version: 1, quiz, images });
  });

  router.post('/admin/import', bigJson, async (req, res) => {
    const data = req.body;
    if (!data || typeof data !== 'object' || data.version !== 1) throw bad('지원하지 않는 내보내기 파일입니다(version 1만 지원).');
    if (!Array.isArray(data.images)) throw bad('images가 올바르지 않습니다.');
    const images = new Map();
    for (const img of data.images) {
      if (!img || !isValidImageId(img.id) || images.has(img.id)) throw bad('이미지 id가 올바르지 않습니다.');
      if (!ALLOWED_MIME.includes(img.mime) || typeof img.base64 !== 'string') throw bad('이미지 형식이 올바르지 않습니다.');
      const buf = Buffer.from(img.base64, 'base64');
      if (buf.length === 0 || buf.length > IMAGE_MAX_BYTES) throw bad('이미지 크기가 올바르지 않습니다(최대 3MB).');
      if (sniffImage(buf) !== img.mime) throw bad('이미지 내용이 선언한 형식과 다릅니다.');
      images.set(img.id, { mime: img.mime, buf });
    }
    const quiz = normalizeImportedQuiz(data.quiz, new Set(images.keys()));

    await locked(async () => {
      // 새 이미지를 먼저 넣고, 문제를 바꾼 뒤, 남은 옛 이미지를 지운다(중간에 실패해도 참조가 깨지지 않게).
      for (const [id, img] of images) await store.putImage(id, img.mime, img.buf);
      await store.saveQuiz(quiz);
      const keep = new Set(images.keys());
      for (const id of game.referencedImageIds()) keep.add(id);
      const stale = (await store.listImageIds()).filter((id) => !keep.has(id));
      if (stale.length) await store.deleteImages(stale);
    });
    res.json(decorateQuiz(quiz));
  });

  router.delete('/admin/data', async (req, res) => {
    await locked(async () => {
      // 진행 중인 게임도 끝낸다. 그러지 않으면 다음 단계 전환 때 스냅샷이 다시 저장된다.
      game.discard();
      await game.flush();
      await store.clearAll();
    });
    res.status(204).end();
  });

  // ---- 진행자 QR
  router.get('/host/qr.svg', async (req, res) => {
    if (!game.active) throw new HttpError(404, 'NO_GAME', '진행 중인 게임이 없습니다.');
    const origin = publicOrigin || `${req.protocol}://${req.get('host')}`;
    const svg = await QRCode.toString(`${origin}/?code=${game.code}`, {
      type: 'svg', margin: 1, errorCorrectionLevel: 'M',
    });
    res.type('image/svg+xml').send(svg);
  });

  return router;
}

module.exports = {
  createAdminRouter, HttpError, sniffImage, normalizeQuestionInput, normalizeImportedQuiz,
  referencedImageIds, IMAGE_MAX_BYTES, ALLOWED_MIME,
};
