// CloudBase 版 @supabase/server/core：随函数一起打包，在 Node 云函数中提供与 Supabase 一致的
// verifyAuth / createContextClient / createAdminClient / resolveEnv。
// 客户端走 CloudBase 的 Supabase 兼容端点（/supabase），密钥来自部署时注入的环境变量
// （标准 SUPABASE_* 名称优先，其次是 CloudBase 保留前缀规避用的 CB_SUPABASE_*）。
import { timingSafeEqual } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

function env(name) {
  const v = process.env[name];
  if (v !== undefined && v !== '') return v;
  const cb = process.env['CB_' + name];
  return cb !== undefined && cb !== '' ? cb : undefined;
}

function parseKeyMap(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** 解析运行环境：URL、具名 publishable / secret key 字典 */
export function resolveEnv(overrides = {}) {
  const url = overrides.url ?? env('SUPABASE_URL') ?? env('CLOUDBASE_GATEWAY_URL') ?? process.env.CB_GATEWAY_URL ?? '';
  const publishableKeys = { ...parseKeyMap(env('SUPABASE_PUBLISHABLE_KEYS')) };
  const defaultPublishable = env('SUPABASE_PUBLISHABLE_KEY') ?? env('SUPABASE_ANON_KEY');
  if (defaultPublishable && !publishableKeys.default) publishableKeys.default = defaultPublishable;
  const secretKeys = { ...parseKeyMap(env('SUPABASE_SECRET_KEYS')) };
  const defaultSecret = env('SUPABASE_SECRET_KEY') ?? env('SUPABASE_SERVICE_ROLE_KEY') ?? process.env.CB_API_KEY;
  if (defaultSecret && !secretKeys.default) secretKeys.default = defaultSecret;
  return {
    url: url.replace(/\/+$/, ''),
    publishableKeys: { ...publishableKeys, ...(overrides.publishableKeys ?? {}) },
    secretKeys: { ...secretKeys, ...(overrides.secretKeys ?? {}) },
  };
}

function authError(message, status = 401, code = 'UNAUTHORIZED') {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) {
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

function bearerToken(req) {
  const header = req.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1].trim() : undefined;
}

function decodeJwtPayload(token) {
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

/** auth 模式：user | none | secret[:name|*] | publishable[:name|*] */
function parseMode(mode) {
  const [kind, name] = String(mode).split(':');
  return { kind, name: name ?? 'default', raw: String(mode) };
}

function matchKey(apikey, keys, name) {
  if (!apikey) return undefined;
  const entries = name === '*' ? Object.entries(keys) : keys[name] ? [[name, keys[name]]] : [];
  for (const [keyName, value] of entries) {
    if (value && safeEqual(apikey, value)) return keyName;
  }
  return undefined;
}

async function verifyUser(req, cfg) {
  const token = bearerToken(req);
  if (!token) {
    throw req.headers.get('apikey')
      ? authError('[@supabase/server] 该端点只接受用户令牌（Authorization: Bearer <jwt>），apikey 无法满足 auth 模式 "user"', 401, 'UNUSABLE_CREDENTIAL')
      : authError('[@supabase/server] 缺少用户访问令牌（Authorization: Bearer <jwt>）', 401, 'MISSING_CREDENTIAL');
  }
  const anonKey = cfg.publishableKeys.default ?? Object.values(cfg.publishableKeys)[0];
  if (!cfg.url || !anonKey) {
    throw authError('[@supabase/server] 函数运行环境缺少 SUPABASE_URL / publishable key，无法校验用户令牌', 500, 'MISCONFIGURED');
  }
  // 用 CloudBase 兼容端点 /auth/v1/user 校验令牌，等价于 Supabase 的 getUser
  const client = createClient(cfg.url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data?.user) throw authError(`[@supabase/server] 用户令牌无效或已过期${error?.message ? '：' + error.message : ''}`, 401, 'INVALID_JWT');
  const jwtClaims = decodeJwtPayload(token) ?? {};
  const user = data.user;
  return {
    authMode: 'user',
    token,
    jwtClaims,
    userClaims: {
      id: user.id ?? jwtClaims.sub,
      email: user.email ?? jwtClaims.email,
      role: user.role ?? jwtClaims.role ?? 'authenticated',
      ...(user.phone ? { phone: user.phone } : {}),
    },
  };
}

/**
 * 按声明的 auth 模式校验调用方，返回 { data, error }。
 * data: { authMode, token?, keyName?, userClaims, jwtClaims }
 */
export async function verifyAuth(req, options = {}, overrides) {
  const cfg = resolveEnv(overrides);
  const modes = Array.isArray(options.auth) ? options.auth : [options.auth ?? 'user'];
  const apikey = req.headers.get('apikey') ?? undefined;
  let lastError;
  for (const raw of modes) {
    const mode = parseMode(raw);
    try {
      if (mode.kind === 'none') {
        return { data: { authMode: 'none', userClaims: null, jwtClaims: null }, error: null };
      }
      if (mode.kind === 'user') {
        return { data: await verifyUser(req, cfg), error: null };
      }
      if (mode.kind === 'secret' || mode.kind === 'publishable') {
        const keys = mode.kind === 'secret' ? cfg.secretKeys : cfg.publishableKeys;
        const keyName = matchKey(apikey, keys, mode.name);
        if (!keyName) {
          throw apikey
            ? authError(`[@supabase/server] apikey 不匹配 auth 模式 "${mode.raw}" 配置的任何 key`, 401, 'INVALID_API_KEY')
            : authError(`[@supabase/server] 缺少 apikey（auth 模式 "${mode.raw}"）`, 401, 'MISSING_CREDENTIAL');
        }
        return {
          data: { authMode: mode.raw, keyName, userClaims: null, jwtClaims: null },
          error: null,
        };
      }
      throw authError(`[@supabase/server] 不支持的 auth 模式：${mode.raw}`, 500, 'INVALID_AUTH_MODE');
    } catch (err) {
      lastError = err;
    }
  }
  return { data: null, error: lastError ?? authError('[@supabase/server] 未通过鉴权') };
}

/** 作用于调用者身份的客户端（RLS 生效）：user 模式带上用户令牌，否则用 publishable key 匿名访问 */
export function createContextClient(auth, overrides) {
  const cfg = resolveEnv(overrides);
  const anonKey = cfg.publishableKeys.default ?? Object.values(cfg.publishableKeys)[0] ?? '';
  const headers = auth?.token ? { Authorization: `Bearer ${auth.token}` } : {};
  return createClient(cfg.url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers },
  });
}

/** 绕过 RLS 的管理客户端：使用 CloudBase API Key（对应 Supabase secret / service_role key） */
export function createAdminClient(overrides) {
  const cfg = resolveEnv(overrides);
  const secret = cfg.secretKeys.default ?? Object.values(cfg.secretKeys)[0] ?? '';
  return createClient(cfg.url, secret, { auth: { persistSession: false, autoRefreshToken: false } });
}

export async function createSupabaseContext(req, options = {}) {
  const { data: auth, error } = await verifyAuth(req, options, options.env);
  if (error) return { data: null, error };
  return {
    data: {
      supabase: createContextClient(auth, options.env),
      supabaseAdmin: createAdminClient(options.env),
      userClaims: auth.userClaims,
      jwtClaims: auth.jwtClaims,
      authMode: auth.authMode,
    },
    error: null,
  };
}

export const DEFAULT_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
};
