'use strict';

// Postgres Store. Render Postgres, Supabase 등 외부 Postgres 모두 DATABASE_URL 하나로 붙는다.
//
// 풀러(트랜잭션 모드) 경유에서도 안전하도록 지키는 규칙:
//   - 이름 있는 prepared statement를 쓰지 않는다(pool.query에 name을 주지 않는다).
//   - 세션 상태(SET, LISTEN, 임시 테이블, advisory lock)에 의존하지 않는다.
//   - 모든 쿼리는 단일 문장이고, 여러 문장에 걸친 트랜잭션을 쓰지 않는다.

const fs = require('node:fs');

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '']);
const SSL_QUERY_KEYS = ['sslmode', 'ssl', 'sslcert', 'sslkey', 'sslrootcert', 'uselibpqcompat'];

/**
 * TLS 설정을 정한다. 우선순위: PGSSL 환경 변수 > URL의 sslmode > 호스트로 자동 판단.
 *
 *   disable (off/false/0)        TLS 없이 접속
 *   require (on/true/1/prefer)   TLS로 암호화, 서버 인증서는 검증하지 않음
 *   verify  (verify-ca/verify-full) TLS + 인증서 검증. PGSSL_CA(PEM 파일 경로)가 있으면 그 CA로 검증
 *
 * 자동 판단: localhost이거나 점이 없는 호스트(같은 사설망의 내부 호스트명)면 disable, 그 밖은 require.
 *
 * pg는 연결 문자열의 sslmode를 직접 해석해 명시 설정을 덮어쓰므로,
 * 여기서 정한 값만 적용되도록 URL에서 ssl 관련 파라미터를 떼어 낸 문자열을 함께 돌려준다.
 */
function resolveSsl(databaseUrl, env = {}) {
  let connectionString = databaseUrl;
  let host = null;
  let urlMode = null;
  try {
    const u = new URL(databaseUrl);
    host = u.hostname;
    urlMode = u.searchParams.get('sslmode');
    if (!urlMode && u.searchParams.has('ssl')) urlMode = u.searchParams.get('ssl') || 'require';
    for (const k of SSL_QUERY_KEYS) u.searchParams.delete(k);
    connectionString = u.toString();
  } catch {
    // URL로 해석되지 않는 문자열(유닉스 소켓 등)은 그대로 pg에 넘긴다.
  }

  const mode = normalizeMode(env.PGSSL) || normalizeMode(urlMode) || autoMode(host);
  let ssl = false;
  if (mode === 'require') ssl = { rejectUnauthorized: false };
  if (mode === 'verify') {
    ssl = { rejectUnauthorized: true };
    if (env.PGSSL_CA) ssl.ca = fs.readFileSync(env.PGSSL_CA, 'utf8');
  }
  return { connectionString, ssl, mode };
}

function normalizeMode(value) {
  if (value == null) return null;
  const v = String(value).trim().toLowerCase();
  if (v === '') return null;
  if (['disable', 'off', 'false', '0', 'no', 'allow'].includes(v)) return 'disable';
  if (['require', 'on', 'true', '1', 'yes', 'prefer', 'no-verify'].includes(v)) return 'require';
  if (['verify', 'verify-ca', 'verify-full'].includes(v)) return 'verify';
  throw new Error(`알 수 없는 PGSSL/sslmode 값: ${value} (disable | require | verify 중 하나)`);
}

function autoMode(host) {
  if (host == null) return 'disable';
  if (LOCAL_HOSTS.has(host) || !host.includes('.')) return 'disable';
  return 'require';
}

function createPgStore(databaseUrl, env = process.env) {
  const { Pool } = require('pg');
  const { connectionString, ssl, mode } = resolveSsl(databaseUrl, env);
  const max = Math.max(1, Math.min(20, Number(env.PG_POOL_MAX) || 5));
  const pool = new Pool({
    connectionString,
    ssl,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  // 유휴 연결이 끊겨도 프로세스가 죽지 않게 한다.
  pool.on('error', (err) => console.error('[pg] 유휴 연결 오류:', err.message));

  const q = (text, values) => pool.query(text, values);

  async function getKv(key) {
    const { rows } = await q('SELECT value FROM kv WHERE key = $1', [key]);
    return rows.length ? rows[0].value : null;
  }
  async function setKv(key, value) {
    await q(
      'INSERT INTO kv (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [key, JSON.stringify(value)],
    );
  }

  return {
    kind: 'pg',
    sslMode: mode,
    poolMax: max,
    async init() {
      await q('CREATE TABLE IF NOT EXISTS kv (key text PRIMARY KEY, value jsonb NOT NULL)');
      await q(
        'CREATE TABLE IF NOT EXISTS images (id text PRIMARY KEY, mime text NOT NULL, data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now())',
      );
    },
    async loadQuiz() { return getKv('quiz'); },
    async saveQuiz(quiz) { await setKv('quiz', quiz); },

    async putImage(id, mime, buf) {
      await q(
        'INSERT INTO images (id, mime, data) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data',
        [id, mime, buf],
      );
    },
    async getImage(id) {
      const { rows } = await q('SELECT mime, data FROM images WHERE id = $1', [id]);
      return rows.length ? { mime: rows[0].mime, data: rows[0].data } : null;
    },
    async deleteImages(ids) {
      if (!ids.length) return;
      await q('DELETE FROM images WHERE id = ANY($1::text[])', [ids]);
    },
    async listImages() {
      const { rows } = await q('SELECT id, created_at FROM images ORDER BY created_at');
      return rows.map((r) => ({ id: r.id, createdAt: new Date(r.created_at).getTime() }));
    },
    async listImageIds() { return (await this.listImages()).map((i) => i.id); },

    async saveSnapshot(snapshot) {
      if (snapshot == null) { await q('DELETE FROM kv WHERE key = $1', ['snapshot']); return; }
      await setKv('snapshot', snapshot);
    },
    async loadSnapshot() { return getKv('snapshot'); },

    async clearAll() {
      await q('DELETE FROM kv');
      await q('DELETE FROM images');
    },
    async close() { await pool.end(); },
  };
}

module.exports = { createPgStore, resolveSsl };
