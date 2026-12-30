/**
 * LearnHarness 免费体验模型代理（Supabase Edge Function）。
 *
 * 设计边界（2026-12-29）：
 *  - 上游 Key 只存在 Supabase Secrets（FREE_LLM_API_KEY），永不进入客户端/安装包。
 *  - 客户端用随机安装 ID 放在 URL 路径中（/v1/dev/<installId>/...），无需用户登录；
 *    代理按「设备 + IP + 全局」三层日限额保护发布者额度，默认 50 / 150 / 1000。
 *  - 不保存消息/提示词；只把设备 ID、IP 加盐 SHA-256 后写入限额计数表，并清理 7 天前计数。
 *  - 只暴露固定的上游模型；客户端给出的 model 一律忽略，请求字段白名单转发。
 *  - 白名单包含 thinking：客户端显式提供时透传给上游（免费体验发现卡生成用它关闭 GLM 思考模式）；
 *    未提供时保持上游默认，不改变普通对话行为。
 *  - 只支持 /v1/dev/<id>/models 与 /v1/dev/<id>/chat/completions，不提供任意 URL 代理。
 *  - 该函数以 --no-verify-jwt 部署；安全性依赖随机安装 ID + 日限额 + 全局预算，不当作机密接口。
 */

const UPSTREAM_BASE = (Deno.env.get("FREE_LLM_UPSTREAM_BASE_URL") ?? "https://open.bigmodel.cn/api/paas/v4").replace(/\/+$/, "");
const UPSTREAM_KEY = (Deno.env.get("FREE_LLM_API_KEY") ?? "").trim();
const UPSTREAM_MODEL = (Deno.env.get("FREE_LLM_MODEL") ?? "glm-4.5-flash").trim();
const CLIENT_MODEL_ID = "glm-4.5-flash";
const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
const SERVICE_ROLE = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();
const HASH_SALT = (Deno.env.get("FREE_LLM_HASH_SALT") ?? "").trim();
const DEVICE_LIMIT = positiveInt(Deno.env.get("FREE_LLM_DEVICE_LIMIT"), 50);
const IP_LIMIT = positiveInt(Deno.env.get("FREE_LLM_IP_LIMIT"), 150);
const GLOBAL_LIMIT = positiveInt(Deno.env.get("FREE_LLM_GLOBAL_LIMIT"), 1000);
const MAX_OUTPUT_TOKENS = 4096;
const MAX_BODY_CHARS = 2_000_000;
const CLIENT_MODEL_CREATED = 1798502400;

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "authorization,apikey,content-type,x-client-info",
  "access-control-expose-headers": "x-lh-free-device-remaining,x-lh-free-ip-remaining,x-lh-free-global-remaining",
  "cache-control": "no-store",
};

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "content-type": "application/json; charset=utf-8", ...extra },
  });
}

function oaiError(status: number, message: string, code: string): Response {
  return json(status, { error: { message, type: "learnharness_free_llm", code } });
}

function shanghaiDay(now = Date.now()): string {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 取 Edge Function 前的客户端 IP；只用于哈希限额，不记录原始值。 */
function clientIp(req: Request): string {
  const headers = req.headers;
  const raw = headers.get("x-forwarded-for") || headers.get("cf-connecting-ip") || headers.get("x-real-ip") || "";
  const first = raw.split(",")[0]?.trim() || "";
  if (!first) return "unknown";
  // Strip IPv4 port; keep IPv6 as-is.
  return first.replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/, "$1").slice(0, 80);
}

/** 解析 /v1/dev/<installId>/...；返回 null 表示路径不合法。 */
function routeOf(url: URL): { installId: string; rest: string } | null {
  const parts = url.pathname.split("/").filter(Boolean);
  const idx = parts.lastIndexOf("dev");
  if (idx < 0 || idx + 1 >= parts.length) return null;
  const installId = parts[idx + 1];
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(installId)) return null;
  return { installId, rest: parts.slice(idx + 2).join("/") };
}

interface QuotaResult {
  allowed: boolean;
  scope?: string;
  device?: number;
  ip?: number;
  global?: number;
  deviceLimit?: number;
  ipLimit?: number;
  globalLimit?: number;
}

async function consumeQuota(deviceHash: string, ipHash: string): Promise<QuotaResult | null> {
  if (!SUPABASE_URL || !SERVICE_ROLE || !HASH_SALT) return null;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/consume_free_llm_quota`, {
      method: "POST",
      headers: {
        apikey: SERVICE_ROLE,
        authorization: `Bearer ${SERVICE_ROLE}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        p_day: shanghaiDay(),
        p_device: deviceHash,
        p_ip: ipHash,
        p_device_limit: DEVICE_LIMIT,
        p_ip_limit: IP_LIMIT,
        p_global_limit: GLOBAL_LIMIT,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === "object" ? (data as QuotaResult) : null;
  } catch {
    return null;
  }
}

function quotaHeaders(q: QuotaResult): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof q.device === "number") out["x-lh-free-device-remaining"] = String(Math.max(0, DEVICE_LIMIT - q.device));
  if (typeof q.ip === "number") out["x-lh-free-ip-remaining"] = String(Math.max(0, IP_LIMIT - q.ip));
  if (typeof q.global === "number") out["x-lh-free-global-remaining"] = String(Math.max(0, GLOBAL_LIMIT - q.global));
  return out;
}

function quotaMessage(scope: string | undefined): string {
  const which = scope === "ip" ? "同一网络" : scope === "global" ? "今日全局" : "本设备";
  const zh = scope === "global"
    ? "今日免费体验额度已用完，请在设置中配置自己的 API Key 继续使用。"
    : `今日免费体验额度已用完（${which}每日限额），请在设置中配置自己的 API Key 继续使用。`;
  return `${zh} Free usage limit reached; add your own API key in Settings to continue.`;
}

function modelsResponse(): Response {
  return json(200, {
    object: "list",
    data: [{
      id: CLIENT_MODEL_ID,
      object: "model",
      created: CLIENT_MODEL_CREATED,
      owned_by: "learnharness",
      name: "免费体验",
      max_tokens: MAX_OUTPUT_TOKENS,
      context_window: 128000,
    }],
  });
}

/** 白名单转发；绝不把客户端 model 或任意 URL 透传给上游。 */
function upstreamBody(raw: Record<string, unknown>): Record<string, unknown> | null {
  if (!Array.isArray(raw.messages) || raw.messages.length === 0) return null;
  const out: Record<string, unknown> = {
    model: UPSTREAM_MODEL,
    messages: raw.messages,
    stream: raw.stream === true,
  };
  const rawMax = raw.max_tokens ?? raw.max_completion_tokens;
  const n = Number(rawMax);
  out.max_tokens = Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), MAX_OUTPUT_TOKENS) : MAX_OUTPUT_TOKENS;
  for (const key of ["tools", "tool_choice", "temperature", "top_p", "stop", "presence_penalty", "frequency_penalty", "response_format", "parallel_tool_calls", "seed", "thinking"]) {
    if (raw[key] !== undefined) out[key] = raw[key];
  }
  if (Array.isArray(out.tools) && out.tools.length === 0) delete out.tools;
  return out;
}

async function handleChat(req: Request, quota: QuotaResult): Promise<Response> {
  if (!UPSTREAM_KEY) return oaiError(503, "免费体验服务尚未配置，请稍后重试或使用自己的 API Key。", "free_not_configured");
  const text = await req.text();
  if (text.length > MAX_BODY_CHARS) return oaiError(413, "请求内容过大，请缩短上下文后重试。", "request_too_large");
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return oaiError(400, "请求格式无效。", "invalid_json"); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return oaiError(400, "请求格式无效。", "invalid_body");
  const body = upstreamBody(raw as Record<string, unknown>);
  if (!body) return oaiError(400, "缺少有效的 messages。", "invalid_messages");
  const streaming = body.stream === true;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), streaming ? 150_000 : 90_000);
  try {
    const upstream = await fetch(`${UPSTREAM_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${UPSTREAM_KEY}`,
        "content-type": "application/json",
        accept: streaming ? "text/event-stream" : "application/json",
      },
      body: JSON.stringify(body),
      signal: abort.signal,
    });
    if (!upstream.ok) {
      const detail = (await upstream.text().catch(() => "")).slice(0, 600);
      // 不把上游密钥/内部堆栈返回给客户端；仅保留可诊断的上游错误文本。
      const status = upstream.status === 429 ? 429 : upstream.status === 400 ? 400 : 502;
      const msg = upstream.status === 429
        ? "上游免费模型当前繁忙或达到提供方限额，请稍后重试。"
        : `上游模型请求失败（${upstream.status}）。${detail ? " " + detail.replace(/\s+/g, " ").slice(0, 240) : ""}`;
      return json(status, { error: { message: msg, type: "upstream_error", code: `upstream_${upstream.status}` } }, quotaHeaders(quota));
    }
    const headers: Record<string, string> = { ...CORS, ...quotaHeaders(quota) };
    const contentType = upstream.headers.get("content-type") ?? (streaming ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8");
    headers["content-type"] = contentType;
    // 流式/非流式都直接转发 response body，避免缓冲整段 SSE。
    return new Response(upstream.body, { status: 200, headers });
  } catch (error) {
    const aborted = error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
    return json(aborted ? 504 : 502, { error: { message: aborted ? "上游模型响应超时，请重试。" : "无法连接上游模型，请稍后重试。", type: "upstream_error", code: aborted ? "upstream_timeout" : "upstream_unreachable" } }, quotaHeaders(quota));
  } finally {
    clearTimeout(timer);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const url = new URL(req.url);
  const route = routeOf(url);
  // 无 dev 路径时只提供健康检查，不代理任何请求。
  if (!route) {
    if (req.method === "GET") return json(200, { ok: true, service: "learnharness-free-llm", model: CLIENT_MODEL_ID });
    return oaiError(404, "Not found", "not_found");
  }
  const isModels = req.method === "GET" && (route.rest === "models" || route.rest.endsWith("/models"));
  const isChat = req.method === "POST" && (route.rest === "chat/completions" || route.rest.endsWith("/chat/completions"));
  if (isModels) return modelsResponse();
  if (!isChat) return oaiError(404, "Not found", "not_found");

  const ip = clientIp(req);
  const salt = HASH_SALT;
  if (!salt) return oaiError(503, "免费体验服务尚未配置，请稍后重试或使用自己的 API Key。", "free_not_configured");
  const deviceHash = await sha256Hex(`device:${route.installId}:${salt}`);
  const ipHash = await sha256Hex(`ip:${ip}:${salt}`);
  const quota = await consumeQuota(deviceHash, ipHash);
  if (!quota) return oaiError(503, "免费体验限额服务暂时不可用，请稍后重试或使用自己的 API Key。", "quota_unavailable");
  if (!quota.allowed) return oaiError(429, quotaMessage(quota.scope), "free_quota_exhausted");
  return handleChat(req, quota);
});
