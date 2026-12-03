'use strict';

// 실행 진입점: npm start = node server/index.js

const { createApp } = require('./app');
const { createStore } = require('./store');

async function main() {
  const env = process.env;
  const store = createStore(env);
  await store.init();
  console.log(`[store] ${store.kind === 'pg' ? `Postgres (TLS: ${store.sslMode})` : `로컬 파일 (${store.dir})`}`);

  if (store.kind === 'file' && env.NODE_ENV === 'production') {
    console.warn('[store] 경고: 운영인데 ALLOW_FILE_STORE=1이라 로컬 파일에 저장합니다. 디스크가 없는 호스팅에서는 재시작·재배포·잠들기 때 문제와 사진이 모두 사라집니다.');
  }

  const server = createApp({ store, env });
  const port = await server.start(Number(env.PORT) || 3000);
  console.log(`[http] http://localhost:${port} 에서 실행 중 (참가자 /, 진행자 /host, 어드민 /admin)`);

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(`[http] ${signal} 수신, 종료합니다.`);
    const force = setTimeout(() => process.exit(1), 8000);
    force.unref();
    try {
      await server.close();
      await store.close();
    } catch (err) {
      console.error('[http] 종료 중 오류:', err.message);
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(`[boot] 기동 실패: ${err.message}`);
  process.exit(1);
});
