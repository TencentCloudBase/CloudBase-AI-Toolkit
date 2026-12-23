// CloudBase 版 @supabase/server/adapters/hono：Hono 中间件，ctx 放到 c.var.supabaseContext。
import { createSupabaseContext } from './supabase-server-core.mjs';

export function withSupabase(options = {}) {
  return async (c, next) => {
    const { data, error } = await createSupabaseContext(c.req.raw, options);
    if (error) {
      return c.json({ source: '@supabase/server', code: error.code ?? 'UNAUTHORIZED', message: error.message }, error.status ?? 401);
    }
    c.set('supabaseContext', data);
    await next();
  };
}
