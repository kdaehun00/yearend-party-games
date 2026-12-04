// 어드민: 문제 목록·편집·순서 변경, 내보내기/가져오기, 전체 삭제.
import { $, h, MOCK, LABELS, api, errText, loginView, imgEl, toast, mountMock } from './common.js';

const app = $('#app');
const MAX_SIDE = 1280;
const JPEG_QUALITY = 0.85;
const MAX_UPLOAD = 3 * 1024 * 1024;
const MAX_IMPORT = 60 * 1024 * 1024;

let quiz = { title: '', questions: [] };
let working = false;

/** 문제 미리보기 주소(진행자 화면을 미리보기 소켓으로 연다). index 를 주면 그 문제부터. */
const previewUrl = (index) => `${MOCK ? '/host.html?mock=idle&preview=1' : '/host?preview=1'}${index == null ? '' : `&q=${index}`}`;

const urlOf = (o) => o?.imageUrl || (o?.imageId ? `/img/${encodeURIComponent(o.imageId)}` : null);

/** API 호출 공통 처리: 401 이면 로그인 화면으로, 그 외 오류는 토스트. 실패 시 undefined. */
async function call(method, path, body) {
  try {
    const res = await api(method, path, body);
    return res === null ? true : res;
  } catch (err) {
    if (err.status === 401) showLogin();
    else toast(errText(err), 4000);
    return undefined;
  }
}

function showLogin() {
  document.querySelector('dialog.editor')?.remove();
  app.replaceChildren(loginView({ heading: '문제 관리 로그인', onSuccess: load }));
}

async function load() {
  try {
    const res = await api('GET', '/api/admin/quiz');
    quiz = { title: res?.title || '', questions: Array.isArray(res?.questions) ? res.questions : [] };
    render();
  } catch (err) {
    if (err.status === 401) showLogin();
    else app.replaceChildren(h('p', { class: 'empty', text: errText(err) }));
  }
}

/* ---------- 목록 ---------- */

function summaryOf(q) {
  const type = typeOf(q);
  if (type === 'stop') {
    const targetMs = Number(q.targetMs) || STOP_DEFAULT_MS;
    return `목표 ${(targetMs / 1000).toFixed(2)}초 · 가까울수록 고득점 (${STOP_SCORE_TEXT}점) · 최대 ${((targetMs + 5000) / 1000).toFixed(2)}초`;
  }
  if (type === 'rps') return `판돈 참가만·25%·50%·올인${RPS_MIN_STAKE > 0 ? ` (최소 ${RPS_MIN_STAKE.toLocaleString('ko-KR')}점)` : ''} · ${q.timeLimitSec}초`;
  const choices = Array.isArray(q.choices) ? q.choices : [];
  return quizSummary({ ...q, choices });
}

function quizSummary(q) {
  const n = q.choices.length;
  const ansIdx = q.choices.findIndex((c) => c.id === q.answerChoiceId);
  const ans = q.choices[ansIdx];
  const ansText = ans ? `${LABELS[ansIdx]}${ans.text ? ` ${ans.text}` : ' (이미지)'}` : '미지정';
  return `보기 ${n}개 · 정답 ${ansText} · ${q.timeLimitSec}초`;
}

async function applyOrder(next) {
  if (working) return;
  working = true;
  quiz.questions = next;
  render();
  const res = await call('PUT', '/api/admin/questions/order', { ids: next.map((q) => q.id) });
  working = false;
  if (res === undefined) return void load(); // 실패하면 서버 상태로 되돌린다
  if (Array.isArray(res?.questions)) quiz = { title: res.title ?? quiz.title, questions: res.questions };
  render();
}

function move(from, to) {
  if (to < 0 || to >= quiz.questions.length || from === to) return;
  const next = quiz.questions.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  applyOrder(next);
}

async function removeQuestion(q, index) {
  if (!window.confirm(`${index + 1}번 문제를 삭제할까요?`)) return;
  const res = await call('DELETE', `/api/admin/questions/${encodeURIComponent(q.id)}`);
  if (res === undefined) return;
  quiz.questions = quiz.questions.filter((x) => x.id !== q.id);
  render();
}

let dragFrom = -1;

function questionItem(q, i) {
  const last = quiz.questions.length - 1;
  const li = h('li', {
    class: 'q-item',
    draggable: true,
    ondragstart: (e) => {
      dragFrom = i;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(i));
      li.classList.add('dragging');
    },
    ondragend: () => {
      dragFrom = -1;
      li.classList.remove('dragging');
    },
    ondragover: (e) => {
      if (dragFrom < 0) return;
      e.preventDefault();
      li.classList.add('over');
    },
    ondragleave: () => li.classList.remove('over'),
    ondrop: (e) => {
      e.preventDefault();
      li.classList.remove('over');
      const from = dragFrom;
      dragFrom = -1;
      if (from >= 0) move(from, i);
    },
  },
  h('span', { class: 'grip', title: '끌어서 순서 변경', 'aria-hidden': 'true', text: '⠿' }),
  h('span', { class: 'no', text: String(i + 1) }),
  h('div', { class: 'summary' },
    imgEl(urlOf(q.body), 'thumb', ''),
    h('div', { class: 'txt' },
      h('strong', {},
        typeOf(q) === 'quiz' ? null : h('span', { class: 'type-tag', text: '미니게임' }),
        typeOf(q) === 'quiz' ? q.body?.text || '(이미지 문제)' : q.body?.text || MINI_TYPES[typeOf(q)].name),
      h('small', { text: summaryOf(q) }))),
  h('div', { class: 'acts' },
    h('button', { class: 'btn small', type: 'button', text: '▲', title: '위로', 'aria-label': '위로', disabled: i === 0 || working, onclick: () => move(i, i - 1) }),
    h('button', { class: 'btn small', type: 'button', text: '▼', title: '아래로', 'aria-label': '아래로', disabled: i === last || working, onclick: () => move(i, i + 1) }),
    // draggable 을 꺼서 링크를 끌어도 행 순서 변경이 시작되지 않게 한다.
    h('a', { class: 'btn small', href: previewUrl(i), target: '_blank', rel: 'noopener', draggable: 'false', text: '미리보기', 'aria-label': `${i + 1}번 문제 미리보기` }),
    h('button', { class: 'btn small', type: 'button', text: '수정', onclick: () => (typeOf(q) === 'quiz' ? openEditor(q) : openMiniEditor(typeOf(q), q)) }),
    h('button', { class: 'btn small danger', type: 'button', text: '삭제', onclick: () => removeQuestion(q, i) })));
  return li;
}

function render() {
  const title = h('input', { type: 'text', maxlength: '100', placeholder: '예: 2026 송년회 퀴즈', value: quiz.title });
  const saveTitle = h('button', {
    class: 'btn', type: 'submit', text: '제목 저장',
  });
  const titleForm = h('form', {
    class: 'title-row card',
    onsubmit: async (e) => {
      e.preventDefault();
      saveTitle.disabled = true;
      const res = await call('PUT', '/api/admin/quiz/title', { title: title.value.trim() });
      saveTitle.disabled = false;
      if (res === undefined) return;
      quiz.title = res?.title ?? title.value.trim();
      toast('제목을 저장했습니다.');
    },
  }, h('label', { class: 'field' }, h('span', { text: '퀴즈 제목 (진행자 화면 상단에 표시)' }), title), saveTitle);

  const importInput = h('input', {
    type: 'file', accept: 'application/json,.json', hidden: true,
    onchange: () => {
      const file = importInput.files?.[0];
      importInput.value = '';
      if (file) importQuiz(file);
    },
  });

  const list = quiz.questions.length
    ? h('ol', { class: 'q-list' }, quiz.questions.map(questionItem))
    : h('p', { class: 'empty card', text: '등록된 문제가 없습니다. "문제 추가"로 시작하세요.' });

  app.replaceChildren(
    h('header', { class: 'admin-head' },
      h('h1', { text: '문제 관리' }),
      quiz.questions.length
        ? h('a', { class: 'btn small', href: previewUrl(), target: '_blank', rel: 'noopener', text: '문제 미리보기' })
        : null,
      h('a', { class: 'btn small', href: MOCK ? '/host.html?mock=idle' : '/host', text: '진행자 화면 열기' }),
      h('button', {
        class: 'btn small', type: 'button', text: '로그아웃',
        onclick: async () => {
          await call('POST', '/api/admin/logout');
          showLogin();
        },
      })),
    titleForm,
    h('div', { class: 'tools' },
      h('strong', { text: `문제 ${quiz.questions.length}개` }),
      h('span', { class: 'muted', text: '위에서부터 출제됩니다. 진행 중인 게임에는 반영되지 않습니다.' }),
      h('span', { class: 'grow' }),
      Object.entries(MINI_TYPES).map(([type, t]) => h('button', { class: 'btn', type: 'button', text: t.addLabel, onclick: () => openMiniEditor(type, null) })),
      h('button', { class: 'btn primary', type: 'button', text: '문제 추가', onclick: () => openEditor(null) })),
    list,
    h('div', { class: 'tools card' },
      h('strong', { text: '백업·정리' }),
      h('span', { class: 'grow' }),
      MOCK
        ? h('button', { class: 'btn small', type: 'button', text: '내보내기', onclick: exportMock })
        : h('a', { class: 'btn small', href: '/api/admin/export', download: 'quiz-export.json', text: '내보내기' }),
      h('button', { class: 'btn small', type: 'button', text: '가져오기', onclick: () => importInput.click() }),
      importInput,
      h('button', { class: 'btn small danger', type: 'button', text: '전체 삭제', onclick: wipe })));
}

/* ---------- 내보내기·가져오기·전체 삭제 ---------- */

async function exportMock() {
  const data = await call('GET', '/api/admin/export');
  if (data === undefined) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
  const a = h('a', { href: url, download: 'quiz-export.json' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importQuiz(file) {
  if (file.size > MAX_IMPORT) return void toast('파일이 60MB를 넘습니다.', 4000);
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    return void toast('JSON 파일을 읽을 수 없습니다.', 4000);
  }
  if (data?.version !== 1 || !data.quiz || !Array.isArray(data.quiz.questions)) {
    return void toast('내보내기로 만든 파일이 아닙니다.', 4000);
  }
  const msg = `현재 문제 ${quiz.questions.length}개와 이미지를 모두 지우고, 파일의 문제 ${data.quiz.questions.length}개로 교체할까요?`;
  if (!window.confirm(msg)) return;
  const res = await call('POST', '/api/admin/import', data);
  if (res === undefined) return;
  toast('가져오기를 마쳤습니다.');
  load();
}

async function wipe() {
  const typed = window.prompt('문제·이미지·게임 기록을 모두 삭제합니다. 되돌릴 수 없습니다.\n계속하려면 "삭제"를 입력하세요.');
  if (typed === null) return;
  if (typed.trim() !== '삭제') return void toast('입력이 일치하지 않아 취소했습니다.');
  const res = await call('DELETE', '/api/admin/data');
  if (res === undefined) return;
  toast('모두 삭제했습니다.');
  load();
}

/* ---------- 이미지 ---------- */

function decodeViaImg(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('decode'));
    };
    img.src = url;
  });
}

/** 긴 변 1280px 이하 JPEG 로 다시 그린다. 용량을 줄이고 EXIF(위치 정보 등)를 없앤다. */
async function reencode(file) {
  let src;
  try {
    src = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    try {
      src = await decodeViaImg(file);
    } catch {
      throw new Error('이 이미지는 열 수 없습니다. JPG·PNG·WebP·GIF 파일을 써 주세요.');
    }
  }
  const sw = src.naturalWidth || src.width;
  const sh = src.naturalHeight || src.height;
  if (!sw || !sh) throw new Error('이미지 크기를 알 수 없습니다.');
  const scale = Math.min(1, MAX_SIDE / Math.max(sw, sh));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(sw * scale));
  canvas.height = Math.max(1, Math.round(sh * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff'; // 투명 배경은 흰색으로
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
  src.close?.();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
  if (!blob) throw new Error('이미지를 변환하지 못했습니다.');
  if (blob.size > MAX_UPLOAD) throw new Error('변환 후에도 3MB를 넘습니다. 더 작은 이미지를 써 주세요.');
  return blob;
}

/* ---------- 편집 대화상자 ---------- */

const blankChoice = () => ({ text: '', imageId: null, imageUrl: null });

function openEditor(q) {
  const draft = q
    ? {
      id: q.id,
      text: q.body?.text || '',
      imageId: q.body?.imageId || null,
      imageUrl: urlOf(q.body),
      // 보기 id 를 그대로 돌려보내야 서버가 수정 때 id 를 유지한다.
      choices: q.choices.map((c) => ({ id: c.id, text: c.text || '', imageId: c.imageId || null, imageUrl: urlOf(c) })),
      answerIndex: q.choices.findIndex((c) => c.id === q.answerChoiceId),
      timeLimitSec: q.timeLimitSec || 20,
    }
    : { id: null, text: '', imageId: null, imageUrl: null, choices: [blankChoice(), blankChoice()], answerIndex: -1, timeLimitSec: 20 };
  let uploading = 0;
  let saving = false;
  let message = '';

  const dialog = h('dialog', { class: 'editor', onclose: () => dialog.remove() });

  function imagePicker(target, label) {
    const input = h('input', {
      type: 'file', accept: 'image/jpeg,image/png,image/webp,image/gif',
      onchange: async () => {
        const file = input.files?.[0];
        input.value = '';
        if (!file) return;
        uploading += 1;
        message = '이미지 올리는 중…';
        paint();
        try {
          const blob = await reencode(file);
          const res = await api('POST', '/api/admin/images', blob);
          target.imageId = res.imageId;
          target.imageUrl = res.url || `/img/${encodeURIComponent(res.imageId)}`;
          message = '';
        } catch (err) {
          if (err.status === 401) {
            dialog.close();
            return void showLogin();
          }
          message = errText(err);
        } finally {
          uploading -= 1;
        }
        paint();
      },
    });
    return h('div', { class: 'img-row' },
      imgEl(target.imageUrl, 'preview', `${label} 미리보기`),
      h('button', { class: 'btn small', type: 'button', text: target.imageId ? '이미지 변경' : '이미지 추가', disabled: uploading > 0, onclick: () => input.click() }),
      target.imageId ? h('button', {
        class: 'btn small danger', type: 'button', text: '이미지 제거',
        onclick: () => {
          target.imageId = null;
          target.imageUrl = null;
          paint();
        },
      }) : null,
      input);
  }

  function choiceRow(c, i) {
    return h('div', { class: `c-row${draft.answerIndex === i ? ' is-answer' : ''}` },
      h('label', { class: 'pick' },
        h('input', {
          type: 'radio', name: 'answer', checked: draft.answerIndex === i,
          onchange: () => {
            draft.answerIndex = i;
            paint();
          },
        }),
        h('span', { text: '정답' })),
      h('span', { class: 'label-badge', text: LABELS[i] }),
      h('div', { class: 'c-fields' },
        h('input', {
          type: 'text', maxlength: '100', placeholder: `보기 ${LABELS[i]} 글자 (이미지만 써도 됩니다)`, 'aria-label': `보기 ${LABELS[i]}`,
          value: c.text,
          oninput: (e) => {
            c.text = e.target.value;
          },
        }),
        imagePicker(c, `보기 ${LABELS[i]}`)),
      h('button', {
        class: 'btn small danger', type: 'button', text: '보기 삭제', disabled: draft.choices.length <= 2,
        onclick: () => {
          draft.choices.splice(i, 1);
          if (draft.answerIndex === i) draft.answerIndex = -1;
          else if (draft.answerIndex > i) draft.answerIndex -= 1;
          paint();
        },
      }));
  }

  function validate() {
    if (!draft.text.trim() && !draft.imageId) return '문제 글자나 이미지 중 하나는 넣어 주세요.';
    if (draft.choices.length < 2 || draft.choices.length > 4) return '보기는 2~4개여야 합니다.';
    const emptyAt = draft.choices.findIndex((c) => !c.text.trim() && !c.imageId);
    if (emptyAt >= 0) return `보기 ${LABELS[emptyAt]}에 글자나 이미지를 넣어 주세요.`;
    if (draft.answerIndex < 0 || draft.answerIndex >= draft.choices.length) return '정답 보기를 선택해 주세요.';
    const t = Number(draft.timeLimitSec);
    if (!Number.isInteger(t) || t < 5 || t > 60) return '제한 시간은 5~60초 사이 정수여야 합니다.';
    return '';
  }

  async function saveDraft() {
    if (saving || uploading > 0) return;
    message = validate();
    if (message) return void paint();
    saving = true;
    paint();
    const payload = {
      body: { text: draft.text.trim(), imageId: draft.imageId },
      choices: draft.choices.map((c) => ({ ...(c.id ? { id: c.id } : {}), text: c.text.trim(), imageId: c.imageId })),
      answerIndex: draft.answerIndex,
      timeLimitSec: Number(draft.timeLimitSec),
    };
    try {
      const saved = draft.id
        ? await api('PUT', `/api/admin/questions/${encodeURIComponent(draft.id)}`, payload)
        : await api('POST', '/api/admin/questions', payload);
      if (draft.id) quiz.questions = quiz.questions.map((x) => (x.id === draft.id ? saved : x));
      else quiz.questions = [...quiz.questions, saved];
      dialog.close();
      render();
      toast('저장했습니다.');
    } catch (err) {
      saving = false;
      if (err.status === 401) {
        dialog.close();
        return void showLogin();
      }
      message = errText(err);
      paint();
    }
  }

  function paint() {
    const form = h('form', {
      method: 'dialog',
      onsubmit: (e) => {
        e.preventDefault();
        saveDraft();
      },
    },
    h('h2', { text: draft.id ? '문제 수정' : '문제 추가' }),
    h('fieldset', {},
      h('legend', { text: '문제' }),
      h('textarea', {
        maxlength: '500', placeholder: '문제 내용 (이미지만 써도 됩니다)', 'aria-label': '문제 내용', value: draft.text,
        oninput: (e) => {
          draft.text = e.target.value;
        },
      }),
      imagePicker(draft, '문제')),
    h('fieldset', {},
      h('legend', { text: `보기 (${draft.choices.length}/4) · 정답을 하나 선택하세요` }),
      draft.choices.map(choiceRow),
      h('div', {}, h('button', {
        class: 'btn small', type: 'button', text: '보기 추가', disabled: draft.choices.length >= 4,
        onclick: () => {
          draft.choices.push(blankChoice());
          paint();
        },
      }))),
    h('label', { class: 'time-row' },
      h('span', { text: '제한 시간' }),
      h('input', {
        type: 'number', min: '5', max: '60', step: '1', value: String(draft.timeLimitSec),
        oninput: (e) => {
          draft.timeLimitSec = e.target.value;
        },
      }),
      h('span', { class: 'muted', text: '초 (5~60)' })),
    h('div', { class: 'editor-foot' },
      h('p', { class: 'form-msg', role: 'alert', text: message }),
      h('button', { class: 'btn', type: 'button', text: '취소', onclick: () => dialog.close() }),
      h('button', { class: 'btn primary', type: 'submit', text: saving ? '저장 중…' : '저장', disabled: saving || uploading > 0 })));
    dialog.replaceChildren(form);
  }

  paint();
  document.body.append(dialog);
  dialog.showModal();
}

/* ---------- 미니게임 항목 ---------- */

const MINI_TYPES = {
  stop: { name: '7.77초 멈추기', addLabel: '7.77초 멈추기 추가' },
  rps: { name: '베팅 가위바위보', addLabel: '베팅 가위바위보 추가' },
};
const typeOf = (q) => (q?.type === 'stop' || q?.type === 'rps' ? q.type : 'quiz');
const STOP_MIN_MS = 1000;
const STOP_MAX_MS = 20000;
const STOP_DEFAULT_MS = 7770;
// 안내 문구에 쓰는 배점·최소 판돈. server/scoring.js 의 STOP_MAX_SCORE·STOP_MIN_SCORE·RPS_MIN_STAKE 와 같아야 한다.
const STOP_MAX_SCORE = 600;
const STOP_MIN_SCORE = 300;
const RPS_MIN_STAKE = 0; // 0이면 최소 판돈 안내를 표시하지 않는다
const STOP_SCORE_TEXT = `${STOP_MAX_SCORE.toLocaleString('ko-KR')}~${STOP_MIN_SCORE.toLocaleString('ko-KR')}`;

/** 미니게임 추가·수정 대화상자. 유형은 만들 때 정해지고 수정으로 바꿀 수 없다. */
function openMiniEditor(type, q) {
  const draft = {
    id: q?.id || null,
    seconds: ((Number(q?.targetMs) || STOP_DEFAULT_MS) / 1000).toFixed(2),
    timeLimitSec: String(q?.timeLimitSec || 20),
  };
  let saving = false;
  let message = '';
  const dialog = h('dialog', { class: 'editor mini', onclose: () => dialog.remove() });

  /** 입력값을 서버에 보낼 본문으로 바꾼다. 잘못된 값이면 { error }. */
  function payloadOf() {
    if (type === 'stop') {
      const sec = Number(draft.seconds);
      const targetMs = Math.round(sec * 100) * 10; // 0.01초 단위
      if (!String(draft.seconds).trim() || !Number.isFinite(sec) || targetMs < STOP_MIN_MS || targetMs > STOP_MAX_MS) {
        return { error: '목표 시간은 1.00~20.00초 사이여야 합니다.' };
      }
      return { type, targetMs };
    }
    const t = Number(draft.timeLimitSec);
    if (!Number.isInteger(t) || t < 5 || t > 60) return { error: '제한 시간은 5~60초 사이 정수여야 합니다.' };
    return { type, timeLimitSec: t };
  }

  async function saveDraft() {
    if (saving) return;
    const payload = payloadOf();
    message = payload.error || '';
    if (message) return void paint();
    saving = true;
    paint();
    try {
      const saved = draft.id
        ? await api('PUT', `/api/admin/questions/${encodeURIComponent(draft.id)}`, payload)
        : await api('POST', '/api/admin/questions', payload);
      if (draft.id) quiz.questions = quiz.questions.map((x) => (x.id === draft.id ? saved : x));
      else quiz.questions = [...quiz.questions, saved];
      dialog.close();
      render();
      toast('저장했습니다.');
    } catch (err) {
      saving = false;
      if (err.status === 401) {
        dialog.close();
        return void showLogin();
      }
      message = errText(err);
      paint();
    }
  }

  function paint() {
    const field = type === 'stop'
      ? h('label', { class: 'time-row' },
        h('span', { text: '목표 시간' }),
        h('input', {
          type: 'number', min: '1', max: '20', step: '0.01', inputmode: 'decimal', value: draft.seconds, 'aria-label': '목표 시간(초)',
          oninput: (e) => {
            draft.seconds = e.target.value;
          },
        }),
        h('span', { class: 'muted', text: '초 (1.00~20.00)' }))
      : h('label', { class: 'time-row' },
        h('span', { text: '제한 시간' }),
        h('input', {
          type: 'number', min: '5', max: '60', step: '1', value: draft.timeLimitSec, 'aria-label': '제한 시간(초)',
          oninput: (e) => {
            draft.timeLimitSec = e.target.value;
          },
        }),
        h('span', { class: 'muted', text: '초 (5~60)' }));
    const notes = type === 'stop'
      ? [
        '3·2·1 뒤에 모든 화면에서 타이머가 동시에 시작되고, 숫자는 2초 뒤에 가려집니다.',
        `목표 시간에 가깝게 멈춘 순서로 ${STOP_SCORE_TEXT}점을 받습니다. 누르지 않으면 0점입니다.`,
        '목표 시간에서 5초가 지나면 자동으로 마감됩니다.',
      ]
      : [
        '참가자가 판돈(참가만·25%·50%·올인)과 손을 골라 서버와 한 판 겨룹니다.',
        `이기면 판돈만큼 얻고, 지면 판돈만큼 잃고, 비기면 그대로입니다.${RPS_MIN_STAKE > 0 ? ` 최소 판돈은 ${RPS_MIN_STAKE.toLocaleString('ko-KR')}점입니다.` : ' 판돈은 현재 점수의 비율로 정해지며 0점이면 변동이 없습니다.'}`,
        '한 항목이 한 판입니다. 여러 판을 하려면 항목을 여러 개 추가하세요.',
      ];
    const form = h('form', {
      method: 'dialog',
      onsubmit: (e) => {
        e.preventDefault();
        saveDraft();
      },
    },
    h('h2', { text: `${MINI_TYPES[type].name} ${draft.id ? '수정' : '추가'}` }),
    field,
    h('ul', { class: 'mini-notes' }, notes.map((text) => h('li', { text }))),
    h('div', { class: 'editor-foot' },
      h('p', { class: 'form-msg', role: 'alert', text: message }),
      h('button', { class: 'btn', type: 'button', text: '취소', onclick: () => dialog.close() }),
      h('button', { class: 'btn primary', type: 'submit', text: saving ? '저장 중…' : '저장', disabled: saving })));
    dialog.replaceChildren(form);
  }

  paint();
  document.body.append(dialog);
  dialog.showModal();
  dialog.querySelector('input')?.select();
}

mountMock('admin');
load();
