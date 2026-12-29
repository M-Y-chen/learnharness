/**
 * LearnHarness「理阶 Pro」账号/状态接口（Supabase Edge Function）。
 *
 * 部署：--no-verify-jwt（本函数内校验 Supabase 用户 JWT）。
 * 契约：docs/pro-tier.md（与 PRO-CONTRACT.md v1 一致）。
 *
 * 边界：
 *  - 只读写 Pro 相关表/RPC；不触碰免费体验（free-llm / free_llm_usage / FREE_LLM_*）与同步数据。
 *  - 所有表只通过 service_role 访问；客户端只拿结果 JSON，不直连 Pro 表。
 *  - 绝不记录/返回 Supabase access token、Pro token 明文、service_role、数据库细节；日志只有用户哈希。
 *  - 不保存邮箱/昵称等 PII；auth/v1/user 只取 id。
 *  - Pro 访问令牌：明文 ljpro_<64 hex> 只在响应里返回一次，数据库只存 SHA-256 hex；
 *    新旧 token 并存（多设备），每用户最多保留 10 个未撤销 token（由 issue_pro_token 自动撤销最旧的）。
 */
const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
const SERVICE_ROLE = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();
// 校验用户 JWT 用 anon/publishable key 作为 apikey；不得用 service_role 代替用户 token。
const ANON_KEY = (Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ?? "").trim();

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "authorization,apikey,content-type,x-client-info",
  "cache-control": "no-store",
};

const MSG = {
  loginRequired: "Pro 功能需要先登录账号。",
  invalidCode: "兑换码无效或已被使用。",
  notActive: "理阶 Pro 尚未开通或已到期。",
  invalidRequest: "Pro 请求格式无效，请检查后重试。",
  methodNotAllowed: "不支持的请求方法。",
  notFound: "Pro 接口不存在。",
  tooLarge: "Pro 请求内容过大。",
  internal: "Pro 服务暂时不可用，请稍后重试。",
  unavailable: "Pro 服务暂时不可用，请稍后重试或使用免费体验/自带 Key。",
  notConfigured: "Pro 服务尚未配置，请稍后重试或使用免费体验/自带 Key。",
};

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "content-type": "application/json; charset=utf-8", ...extra },
  });
}

function proError(status: number, message: string, code: string, extra: Record<string, string> = {}): Response {
  return json(status, { error: { message, type: "lijie_pro", code } }, extra);
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 日志用用户假名：不可逆，不含邮箱等 PII。 */
async function userRef(userId: string): Promise<string> {
  return "pu_" + (await sha256Hex(`pro-account:${userId}`)).slice(0, 12);
}

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 300);
  return String(error).slice(0, 300);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 调用 PostgREST RPC（service_role；只由本函数使用，绝不下发客户端）。 */
async function rpc<T = unknown>(name: string, args: Record<string, unknown>, timeoutMs = 8000): Promise<T> {
  if (!SUPABASE_URL || !SERVICE_ROLE) throw new Error("supabase service env missing");
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: SERVICE_ROLE,
      authorization: `Bearer ${SERVICE_ROLE}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    // 只保留状态与前 160 字符错误摘要；不含请求体/密钥。
    throw new Error(`rpc ${name} -> ${res.status} ${text.replace(/\s+/g, " ").slice(0, 160)}`);
  }
  if (!text) return undefined as T;
  return JSON.parse(text) as T;
}

interface ProStatus {
  active: boolean;
  plan: string;
  planName: string;
  priceCny: number;
  activeUntil: string | null;
  activeUntilMs: number | null;
  periodStart: string | null;
  periodStartMs: number | null;
  periodEnd: string | null;
  periodEndMs: number | null;
  limits: { inputTokens: number; outputTokens: number; requests: number };
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number; requests: number };
  remaining: { inputTokens: number; outputTokens: number; requests: number };
  hasToken: boolean;
}

interface AuthOk {
  userId: string;
}

/** 校验 Supabase 用户 JWT：GET {SUPABASE_URL}/auth/v1/user。仅取 id。 */
async function authenticate(req: Request): Promise<AuthOk | Response> {
  const header = (req.headers.get("authorization") ?? "").trim();
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  const token = match?.[1] ?? "";
  if (!token || token.split(".").length !== 3) return proError(401, MSG.loginRequired, "pro_login_required");
  if (!SUPABASE_URL || !ANON_KEY) {
    console.error("[pro-account] auth env missing");
    return proError(503, MSG.notConfigured, "pro_service_not_configured");
  }
  let res: Response;
  try {
    res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      method: "GET",
      headers: { apikey: ANON_KEY, authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    console.error("[pro-account] auth service unreachable", errorText(error));
    return proError(503, MSG.unavailable, "pro_service_unavailable");
  }
  if (!res.ok) return proError(401, MSG.loginRequired, "pro_login_required");
  let user: unknown = null;
  try {
    user = await res.json();
  } catch {
    return proError(401, MSG.loginRequired, "pro_login_required");
  }
  const id = user && typeof user === "object" ? (user as Record<string, unknown>).id : null;
  if (typeof id !== "string" || !/^[0-9a-fA-F-]{36}$/.test(id)) {
    return proError(401, MSG.loginRequired, "pro_login_required");
  }
  return { userId: id };
}

async function readStatus(userId: string): Promise<ProStatus> {
  const status = await rpc<ProStatus>("get_pro_status", { p_user: userId });
  if (!status || typeof status !== "object" || typeof status.active !== "boolean") {
    throw new Error("get_pro_status returned unexpected payload");
  }
  return status;
}

/** 生成 ljpro_<64 hex>，数据库只存 SHA-256。明文只出现在本次响应中。 */
function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `ljpro_${hex}`;
}

/** 签发新 token（旧 token 不撤销；超过 10 个未撤销时由 RPC 撤销最旧的）。网络类失败重试 1 次。 */
async function issueToken(userId: string, ref: string): Promise<string> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const token = generateToken();
    try {
      const hash = await sha256Hex(token);
      await rpc("issue_pro_token", { p_user: userId, p_token_hash: hash });
      return token;
    } catch (error) {
      lastError = error;
      console.error(`[pro-account] issue_token failed user=${ref} attempt=${attempt}`, errorText(error));
      if (attempt < 2) await sleep(150);
    }
  }
  throw lastError ?? new Error("issue_pro_token failed");
}

/** 路由：取 pathname 中最后一个 pro-account 之后的子路径（兼容带 /functions/v1/pro-account 前缀）。 */
function restOfPath(pathname: string): string[] | null {
  const parts = pathname.split("/").filter(Boolean);
  const idx = parts.lastIndexOf("pro-account");
  if (idx < 0) return null;
  return parts.slice(idx + 1);
}

async function handleGet(rest: string[], userId: string, ref: string): Promise<Response> {
  if (rest.length > 1 || (rest.length === 1 && rest[0] !== "status")) {
    return proError(404, MSG.notFound, "pro_not_found");
  }
  try {
    const status = await readStatus(userId);
    return json(200, status);
  } catch (error) {
    console.error(`[pro-account] status failed user=${ref}`, errorText(error));
    return proError(500, MSG.internal, "pro_internal_error");
  }
}

interface RedeemResult {
  ok?: boolean;
  error?: string;
  days?: number;
  active_until?: string;
  period_started_at?: string;
  period_ends_at?: string;
}

async function handleRedeem(body: Record<string, unknown>, userId: string, ref: string): Promise<Response> {
  const code = typeof body.code === "string" ? body.code : "";
  let result: RedeemResult;
  try {
    result = await rpc<RedeemResult>("redeem_pro_code", { p_user: userId, p_code: code });
  } catch (error) {
    console.error(`[pro-account] redeem rpc failed user=${ref}`, errorText(error));
    return proError(500, MSG.internal, "pro_internal_error");
  }
  if (!result || result.ok !== true) {
    // 过期/已用/不存在对外统一为同一提示（避免枚举）；日志只写原因类别。
    console.info(`[pro-account] redeem rejected user=${ref} reason=${result?.error ?? "unknown"}`);
    return proError(400, MSG.invalidCode, "pro_invalid_code");
  }

  let token: string;
  try {
    token = await issueToken(userId, ref);
  } catch (error) {
    // 兑换码已消耗但凭证签发失败：记录可诊断日志（不含 token），让客户端重试 issue_token。
    console.error(`[pro-account] redeem ok but token issue failed user=${ref}`, errorText(error));
    return proError(500, MSG.internal, "pro_internal_error");
  }

  try {
    const status = await readStatus(userId);
    console.info(
      `[pro-account] redeem ok user=${ref} days=${result.days ?? 0} active_until=${result.active_until ?? ""} hasToken=${status.hasToken}`,
    );
    return json(200, { ...status, issuedToken: token, message: "已开通理阶 Pro。" });
  } catch (error) {
    // 极少数情况：兑换与签发已成功，但状态读取失败。仍返回 issuedToken 让客户端能继续，状态字段回退为
    // 兑换成功回执（active=true，hasToken=true），避免“码已用但用户拿不到凭证”。
    console.error(`[pro-account] status after redeem failed user=${ref}`, errorText(error));
    const fallback = fallbackStatusAfterRedeem(result);
    if (fallback) return json(200, { ...fallback, issuedToken: token, message: "已开通理阶 Pro。" });
    return proError(500, MSG.internal, "pro_internal_error");
  }
}

/** 仅在兑换成功但重读状态失败时使用的降级回执；正常路径不会走到。 */
function fallbackStatusAfterRedeem(result: RedeemResult): ProStatus | null {
  const until = result.active_until ?? null;
  const start = result.period_started_at ?? null;
  const end = result.period_ends_at ?? null;
  if (!until || !start || !end) return null;
  const ms = (iso: string | null): number | null => {
    if (!iso) return null;
    const n = Date.parse(iso);
    return Number.isFinite(n) ? n : null;
  };
  return {
    active: true,
    plan: "pro_monthly",
    planName: "理阶 Pro（月）",
    priceCny: 29.0,
    activeUntil: until,
    activeUntilMs: ms(until),
    periodStart: start,
    periodStartMs: ms(start),
    periodEnd: end,
    periodEndMs: ms(end),
    limits: { inputTokens: 2000000, outputTokens: 300000, requests: 1500 },
    usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, requests: 0 },
    remaining: { inputTokens: 2000000, outputTokens: 300000, requests: 1500 },
    hasToken: true,
  };
}

async function handleIssueToken(userId: string, ref: string): Promise<Response> {
  let status: ProStatus;
  try {
    status = await readStatus(userId);
  } catch (error) {
    console.error(`[pro-account] status failed user=${ref}`, errorText(error));
    return proError(500, MSG.internal, "pro_internal_error");
  }
  if (!status.active) return proError(403, MSG.notActive, "pro_not_active");

  let token: string;
  try {
    token = await issueToken(userId, ref);
  } catch (error) {
    console.error(`[pro-account] issue_token failed user=${ref}`, errorText(error));
    return proError(500, MSG.internal, "pro_internal_error");
  }

  try {
    const fresh = await readStatus(userId);
    console.info(`[pro-account] issue_token ok user=${ref} hasToken=${fresh.hasToken}`);
    return json(200, { ...fresh, issuedToken: token, message: "已获取 Pro 凭证。" });
  } catch (error) {
    console.error(`[pro-account] status after issue failed user=${ref}`, errorText(error));
    return json(200, { ...status, hasToken: true, issuedToken: token, message: "已获取 Pro 凭证。" });
  }
}

async function handlePost(req: Request, rest: string[], userId: string, ref: string): Promise<Response> {
  if (rest.length > 0) return proError(404, MSG.notFound, "pro_not_found");

  let text: string;
  try {
    text = await req.text();
  } catch {
    return proError(400, MSG.invalidRequest, "pro_invalid_request");
  }
  if (text.length > 16_384) return proError(413, MSG.tooLarge, "pro_request_too_large");

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return proError(400, MSG.invalidRequest, "pro_invalid_request");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return proError(400, MSG.invalidRequest, "pro_invalid_request");
  }
  const obj = body as Record<string, unknown>;
  const action = obj.action;
  if (action === "redeem") return handleRedeem(obj, userId, ref);
  if (action === "issue_token") return handleIssueToken(userId, ref);
  return proError(400, MSG.invalidRequest, "pro_invalid_request");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  try {
    const url = new URL(req.url);
    const rest = restOfPath(url.pathname);
    if (!rest) return proError(404, MSG.notFound, "pro_not_found");

    // 方法优先于鉴权：不支持的动词统一 405。
    if (req.method !== "GET" && req.method !== "POST") {
      return proError(405, MSG.methodNotAllowed, "pro_method_not_allowed", { allow: "GET, POST, OPTIONS" });
    }
    if (!SUPABASE_URL || !SERVICE_ROLE) {
      console.error("[pro-account] service env missing");
      return proError(503, MSG.notConfigured, "pro_service_not_configured");
    }

    const auth = await authenticate(req);
    if (auth instanceof Response) return auth;
    const ref = await userRef(auth.userId);

    if (req.method === "GET") return await handleGet(rest, auth.userId, ref);
    return await handlePost(req, rest, auth.userId, ref);
  } catch (error) {
    console.error("[pro-account] unhandled error", errorText(error));
    return proError(500, MSG.internal, "pro_internal_error");
  }
});
