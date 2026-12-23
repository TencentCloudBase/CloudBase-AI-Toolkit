// CloudBase 版 @supabase/server：withSupabase / createSupabaseContext，语义对齐 Supabase 官方包。
import { createSupabaseContext, DEFAULT_CORS_HEADERS } from './supabase-server-core.mjs';

export {
  createSupabaseContext,
  verifyAuth,
  createContextClient,
  createAdminClient,
  resolveEnv,
} from './supabase-server-core.mjs';

function corsHeaders(option) {
  if (option === false) return null;
  if (option && typeof option === 'object') return { ...DEFAULT_CORS_HEADERS, ...option };
  return DEFAULT_CORS_HEADERS;
}

function withCors(response, headers) {
  if (!headers) return response;
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(headers)) {
    if (!out.headers.has(k)) out.headers.set(k, v);
  }
  return out;
}

/**
 * 包装 fetch 处理器：先按 auth 模式校验调用方，再把带客户端的 ctx 交给业务处理器。
 * 返回标准 (Request) => Promise<Response>，可直接用于 export default { fetch }。
 */
export function withSupabase(options, handler) {
  const opts = options ?? {};
  const cors = corsHeaders(opts.cors);
  return async (req, ...rest) => {
    if (cors && req.method === 'OPTIONS') {
      return new Response('ok', { headers: cors });
    }
    const { data: ctx, error } = await createSupabaseContext(req, opts);
    if (error) {
      return withCors(
        Response.json(
          { source: '@supabase/server', code: error.code ?? 'UNAUTHORIZED', message: error.message },
          { status: error.status ?? 401 },
        ),
        cors,
      );
    }
    return withCors(await handler(req, ctx, ...rest), cors);
  };
}
