'use strict';

// 로컬 파일 Store. DATABASE_URL이 없을 때(로컬 개발·QA) 쓴다.
//   <dir>/quiz.json, <dir>/snapshot.json, <dir>/images/<id>.bin + <id>.json(메타)
//
// 깨진 파일(잘린 JSON 등)을 만났을 때:
//   snapshot.json  버려도 되는 데이터라 경고를 남기고 지운다. 게임 없이 뜬다.
//   quiz.json      사람이 입력한 문제라 지우지 않는다. quiz.json.broken-<시각>으로 옮겨 보존하고 빈 퀴즈로 뜬다.
//                  옮기지 못하면 예외를 던진다(그대로 두고 빈 퀴즈로 뜨면 다음 저장이 깨진 파일을 덮어써 버린다).

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { isValidImageId } = require('./index');

/** 저장 형식의 최소 모양만 본다: 객체이고 questions가 배열. */
function looksLikeQuiz(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.questions);
}

function createFileStore(dir, { log = console } = {}) {
  const imagesDir = path.join(dir, 'images');
  const quizPath = path.join(dir, 'quiz.json');
  const snapshotPath = path.join(dir, 'snapshot.json');

  async function readJson(file) {
    try {
      return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  // 쓰다가 죽어도 반쯤 쓰인 파일이 남지 않도록 임시 파일에 쓰고 rename한다.
  async function writeAtomic(file, data) {
    const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, file);
  }

  async function unlinkQuiet(file) {
    try { await fs.unlink(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }

  /**
   * quiz.json을 읽는다. 없으면 null. JSON으로 해석되지 않거나 퀴즈 모양이 아니면
   * quiz.json.broken-<시각>으로 옮겨 보존한 뒤 null(빈 퀴즈)을 돌려준다.
   */
  async function loadQuizOrQuarantine() {
    let reason;
    try {
      const quiz = await readJson(quizPath);
      if (quiz === null || looksLikeQuiz(quiz)) return quiz;
      reason = '퀴즈 형식이 아님(questions 배열 없음)';
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      reason = `JSON 해석 실패: ${err.message}`;
    }
    const kept = `${quizPath}.broken-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      await fs.rename(quizPath, kept);
    } catch (err) {
      // 동시에 들어온 다른 호출이 이미 옮겼다.
      if (err.code === 'ENOENT') return null;
      throw new Error(`깨진 quiz.json을 ${kept}(으)로 옮기지 못했습니다(${err.message}). 문제 데이터를 덮어쓰지 않도록 중단합니다.`);
    }
    log.error([
      '[store] ==================== 경고: 문제 데이터 손상 ====================',
      `[store] quiz.json을 읽을 수 없습니다 (${reason}).`,
      `[store] 깨진 파일은 지우지 않고 ${kept} 에 보존했습니다.`,
      '[store] 서버는 문제가 없는 상태(빈 퀴즈)로 동작합니다. 어드민의 가져오기로 백업 파일을 올려 복구하세요.',
      '[store] ================================================================',
    ].join('\n'));
    return null;
  }

  function imagePaths(id) {
    // id를 경로에 쓰기 전에 반드시 형식을 확인한다(경로 탈출 방지).
    if (!isValidImageId(id)) return null;
    return { bin: path.join(imagesDir, `${id}.bin`), meta: path.join(imagesDir, `${id}.json`) };
  }

  return {
    kind: 'file',
    dir,
    async init() {
      await fs.mkdir(imagesDir, { recursive: true });
      // 기동할 때 한 번 읽어 본다. 깨진 quiz.json은 첫 어드민 요청이 아니라 여기서 드러나게 한다.
      await loadQuizOrQuarantine();
    },
    async loadQuiz() { return loadQuizOrQuarantine(); },
    async saveQuiz(quiz) { await writeAtomic(quizPath, JSON.stringify(quiz)); },

    async putImage(id, mime, buf) {
      const p = imagePaths(id);
      if (!p) throw new Error('invalid image id');
      await writeAtomic(p.bin, buf);
      await writeAtomic(p.meta, JSON.stringify({ mime, createdAt: Date.now() }));
    },
    async getImage(id) {
      const p = imagePaths(id);
      if (!p) return null;
      const meta = await readJson(p.meta);
      if (!meta) return null;
      try {
        return { mime: meta.mime, data: await fs.readFile(p.bin) };
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
      }
    },
    async deleteImages(ids) {
      for (const id of ids) {
        const p = imagePaths(id);
        if (!p) continue;
        await unlinkQuiet(p.bin);
        await unlinkQuiet(p.meta);
      }
    },
    async listImages() {
      let names;
      try { names = await fs.readdir(imagesDir); } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
      }
      const out = [];
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0, -5);
        if (!isValidImageId(id)) continue;
        const meta = await readJson(path.join(imagesDir, name));
        if (meta) out.push({ id, createdAt: Number(meta.createdAt) || 0 });
      }
      return out;
    },
    async listImageIds() { return (await this.listImages()).map((i) => i.id); },

    async saveSnapshot(snapshot) {
      if (snapshot == null) return unlinkQuiet(snapshotPath);
      await writeAtomic(snapshotPath, JSON.stringify(snapshot));
    },
    async loadSnapshot() {
      try {
        return await readJson(snapshotPath);
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        // 스냅샷은 진행 중 게임의 복구용일 뿐이라 깨졌으면 버린다. 남겨 두면 재시작할 때마다 다시 걸린다.
        log.warn(`[store] 경고: snapshot.json이 깨져 있어 버립니다 (JSON 해석 실패: ${err.message}). 진행 중이던 게임은 복구되지 않습니다.`);
        await unlinkQuiet(snapshotPath);
        return null;
      }
    },

    async clearAll() {
      await unlinkQuiet(quizPath);
      await unlinkQuiet(snapshotPath);
      await fs.rm(imagesDir, { recursive: true, force: true });
      await fs.mkdir(imagesDir, { recursive: true });
    },
    async close() {},
  };
}

module.exports = { createFileStore };
