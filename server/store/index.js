'use strict';

/**
 * Store 인터페이스 (모든 메서드는 Promise 반환)
 *
 *   init()                       준비(테이블·디렉터리 생성)
 *   loadQuiz()                   -> Quiz | null
 *   saveQuiz(quiz)
 *   putImage(id, mime, buf)
 *   getImage(id)                 -> { mime, data: Buffer } | null
 *   deleteImages(ids)
 *   listImageIds()               -> string[]
 *   listImages()                 -> [{ id, createdAt(ms) }]   (미참조 이미지 정리용)
 *   saveSnapshot(snapshot|null)  null이면 삭제
 *   loadSnapshot()               -> object | null
 *   clearAll()                   문제·이미지·스냅샷 전체 삭제
 *   close()
 *
 * 구현: DATABASE_URL이 있으면 Postgres(pg.js), 없으면 로컬 파일(file.js).
 * 운영(NODE_ENV=production)에서 DATABASE_URL이 없으면 ALLOW_FILE_STORE=1일 때만 파일 Store를 만든다.
 * memory는 테스트용이다.
 */

const path = require('node:path');

// 이미지 id: crypto.randomBytes(16)의 base64url = 22자
const IMAGE_ID_RE = /^[A-Za-z0-9_-]{22}$/;

function isValidImageId(id) {
  return typeof id === 'string' && IMAGE_ID_RE.test(id);
}

function createMemoryStore() {
  let quiz = null;
  let snapshot = null;
  const images = new Map();
  const clone = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));
  return {
    kind: 'memory',
    async init() {},
    async loadQuiz() { return clone(quiz); },
    async saveQuiz(q) { quiz = clone(q); },
    async putImage(id, mime, buf) {
      images.set(id, { mime, data: Buffer.from(buf), createdAt: Date.now() });
    },
    async getImage(id) {
      const img = images.get(id);
      return img ? { mime: img.mime, data: img.data } : null;
    },
    async deleteImages(ids) { for (const id of ids) images.delete(id); },
    async listImageIds() { return [...images.keys()]; },
    async listImages() {
      return [...images.entries()].map(([id, v]) => ({ id, createdAt: v.createdAt }));
    },
    async saveSnapshot(s) { snapshot = clone(s); },
    async loadSnapshot() { return clone(snapshot); },
    async clearAll() { quiz = null; snapshot = null; images.clear(); },
    async close() {},
    // 테스트에서 생성 시각을 조작할 때만 쓴다.
    _setImageCreatedAt(id, ms) { const img = images.get(id); if (img) img.createdAt = ms; },
  };
}

function createStore(env = process.env) {
  if (env.DATABASE_URL) {
    const { createPgStore } = require('./pg');
    return createPgStore(env.DATABASE_URL, env);
  }
  // 운영에서 파일 Store로 뜨면 디스크 없는 호스팅에서 재시작 때 문제·사진이 전부 사라진다.
  if (env.NODE_ENV === 'production' && env.ALLOW_FILE_STORE !== '1') {
    throw new Error('운영(NODE_ENV=production)에서는 DATABASE_URL 환경 변수가 반드시 필요합니다. 로컬 파일 저장을 의도했다면 ALLOW_FILE_STORE=1을 지정하세요.');
  }
  const { createFileStore } = require('./file');
  const dir = env.DATA_DIR || path.join(__dirname, '..', '..', 'data');
  return createFileStore(dir);
}

module.exports = { createStore, createMemoryStore, isValidImageId, IMAGE_ID_RE };
