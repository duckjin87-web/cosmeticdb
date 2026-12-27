/* 신규처 등록평가 — Cloudflare Workers 진입점
   - 화면 파일(index.html 등)은 정적 자산(assets)으로 바로 제공됩니다.
   - /api/* 요청만 이 코드가 받아 공유 저장 API(functions/api/[[path]].js)로 넘깁니다.
   Pages로 배포할 때는 functions/ 폴더가 그대로 쓰이므로 이 파일은 필요 없습니다. */
import { onRequest } from './functions/api/[[path]].js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      const path = url.pathname.slice(5).split('/').filter(Boolean).map(decodeURIComponent);
      return onRequest({ request, env, params: { path } });
    }
    return env.ASSETS.fetch(request);
  },
};
