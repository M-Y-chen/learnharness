/**
 * LearnHarness「理阶 Pro」模型与语音识别代理（Supabase Edge Function）。
 *
 * 部署：--no-verify-jwt（本函数内校验 Pro 访问令牌 ljpro_...）。
 * 契约：docs/pro-tier.md（与 PRO-CONTRACT.md v1 一致）。
 *
 * 边界：
 *  - 上游 Key 只存在 Supabase Secrets（PRO_LLM_API_KEY），永不进入客户端/日志/错误响应。
 *  - 认证：Authorization: Bearer ljpro_<64 hex>，SHA-256 后查 pro_access_tokens（未撤销），更新 last_used_at。
 *  - 授权：pro_entitlements.active_until > now()；额度：用户周期 + 全局月（北京时间）。
 *  - 强制上游模型 = PRO_LLM_UPSTREAM_MODEL（默认 deepseek-v4-pro）；客户端 model 一律忽略。
 *  - 白名单转发；不保存/不记录 messages 正文；日志只含用户假名哈希、usage 数字、状态与错误类别。
 *  - 流式：逐块透传 SSE，同时增量解析 data: 行取 usage；累计 content/reasoning_content/tool_calls
 *    用于缺失 usage 或客户端中断时的估算。流结束（含中断/异常）在关闭响应前 await 记账；
 *    记账失败只写 console.error，绝不把已成功的模型响应变成错误。
 *  - 语音识别 POST /v1/tools/asr：multipart file（16k 单声道 PCM16 WAV，≤PRO_ASR_MAX_SECONDS 秒 /
 *    ≤PRO_ASR_MAX_BYTES 字节）；每 30 天最多 PRO_ASR_PERIOD_LIMIT 次，计入现有 Pro 请求额度。
 *    通过校验后原子消耗语音次数并记录 1 次 Pro 请求（tokens=0；上游失败/超时不退还，仍计 1 次请求）；
 *    上游单次调用不重试。不保存/不记录音频与转写文本；日志只含用户假名哈希、时长、状态与错误类别。
 *  - 不触碰免费体验（free-llm / FREE_LLM_* / free_llm_usage）与同步数据。
 */
const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
const SERVICE_ROLE = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();

const UPSTREAM_BASE = (Deno.env.get("PRO_LLM_UPSTREAM_BASE_URL") ?? "https://api.deepseek.com").trim().replace(/\/+$/, "");
const UPSTREAM_KEY = (Deno.env.get("PRO_LLM_API_KEY") ?? "").trim();
const UPSTREAM_MODEL = (Deno.env.get("PRO_LLM_UPSTREAM_MODEL") ?? "deepseek-v4-pro").trim();
const REASONING_EFFORT_DEFAULT = (Deno.env.get("PRO_LLM_REASONING_EFFORT") ?? "high").trim();

const MAX_INPUT_TOKENS = positiveInt(Deno.env.get("PRO_MAX_INPUT_TOKENS"), 131_072);
const MAX_OUTPUT_TOKENS = positiveInt(Deno.env.get("PRO_MAX_OUTPUT_TOKENS"), 16_384);
const MAX_BODY_CHARS = positiveInt(Deno.env.get("PRO_MAX_BODY_CHARS"), 1_200_000);
const GLOBAL_INPUT_LIMIT = positiveInt(Deno.env.get("PRO_GLOBAL_MONTHLY_INPUT_TOKENS"), 20_000_000);
const GLOBAL_OUTPUT_LIMIT = positiveInt(Deno.env.get("PRO_GLOBAL_MONTHLY_OUTPUT_TOKENS"), 3_000_000);
const GLOBAL_REQUEST_LIMIT = positiveInt(Deno.env.get("PRO_GLOBAL_MONTHLY_REQUESTS"), 5_000);
const UPSTREAM_TIMEOUT_MS = positiveInt(Deno.env.get("PRO_UPSTREAM_TIMEOUT_MS"), 180_000);

// 语音识别（Pro ASR）：可选环境变量，均有默认值；不需要新 Secret，上游复用 PRO_LLM_API_KEY。
const ASR_PERIOD_LIMIT = positiveInt(Deno.env.get("PRO_ASR_PERIOD_LIMIT"), 300);
const ASR_MAX_SECONDS = positiveInt(Deno.env.get("PRO_ASR_MAX_SECONDS"), 60);
const ASR_MAX_BYTES = positiveInt(Deno.env.get("PRO_ASR_MAX_BYTES"), 8 * 1024 * 1024);
const ASR_TIMEOUT_MS = positiveInt(Deno.env.get("PRO_ASR_TIMEOUT_MS"), 45_000);
const ASR_SAMPLE_RATE = 16_000;
const ASR_CHANNELS = 1;
const ASR_BITS_PER_SAMPLE = 16;
const ASR_BYTES_PER_SECOND = ASR_SAMPLE_RATE * ASR_CHANNELS * (ASR_BITS_PER_SAMPLE / 8); // 32000
// multipart 边界与各段头部的合理开销；文件本身的 8 MiB 上限在解析后单独校验。
const ASR_MULTIPART_OVERHEAD_BYTES = 64 * 1024;

const MODEL_NAME = "理阶 Pro";
const MODEL_CREATED = 1798502400;
const ALLOWED_ROLES = new Set(["system", "user", "assistant", "tool", "developer"]);
const FORWARD_KEYS = ["tools", "tool_choice", "temperature", "top_p", "stop", "response_format", "thinking", "reasoning_effort"] as const;

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "authorization,apikey,content-type,x-client-info",
  "access-control-expose-headers":
    "x-lj-pro-input-remaining,x-lj-pro-output-remaining,x-lj-pro-requests-remaining,x-lj-pro-accounted",
  "cache-control": "no-store",
};

const MSG = {
  tokenInvalid: "Pro 凭证无效或已失效，请在「设置 → 理阶 Pro」重新获取。",
  notActive: "理阶 Pro 尚未开通或已到期，请在「设置 → 理阶 Pro」续费或切回免费体验/自带 Key。",
  userQuota: "本月 Pro 额度已用完（输入/输出/请求达到上限），下个周期重置；可切回免费体验或自带 Key。",
  globalQuota: "本月 Pro 服务总额度已用完，请下月再试或切回免费体验/自带 Key。",
  notConfigured: "Pro 服务尚未配置，请稍后重试或使用免费体验/自带 Key。",
  unavailable: "Pro 服务暂时不可用，请稍后重试或使用免费体验/自带 Key。",
  invalidRequest: "Pro 请求格式无效，请检查后重试。",
  tooLarge: "Pro 请求内容过大，请缩短后重试。",
  contextTooLarge: "Pro 请求上下文过长，请新建会话或缩短内容后重试。",
  upstreamBusy: "Pro 上游模型当前繁忙，请稍后重试。",
  upstreamError: "Pro 上游模型请求失败，请稍后重试。",
  upstreamTimeout: "Pro 上游模型响应超时，请稍后重试。",
  internal: "Pro 服务暂时不可用，请稍后重试。",
  methodNotAllowed: "不支持的请求方法。",
  notFound: "Pro 接口不存在。",
  asrQuota: `本周期 Pro 语音识别次数已用完（每 30 天最多 ${ASR_PERIOD_LIMIT} 次），下个周期重置；可切回免费体验、自带 Key 或使用本地语音识别。`,
  asrTooLarge: `录音文件过大（上限 ${Math.floor(ASR_MAX_BYTES / (1024 * 1024))} MiB），请缩短后重试。`,
  asrTooLong: `录音时长超过上限（最多 ${ASR_MAX_SECONDS} 秒），请缩短后重试。`,
  asrInvalidAudio: `录音格式无效，请上传不超过 ${ASR_MAX_SECONDS} 秒的 16 kHz 单声道 PCM16 WAV 音频。`,
  asrInvalidRequest: "Pro 语音请求格式无效，请使用 multipart/form-data 的 file 字段上传 WAV 音频。",
  asrUpstreamFailed: "Pro 语音识别服务暂时不可用，请稍后重试或使用自己的 Key / 本地模型。",
  asrUpstreamTimeout: "Pro 语音识别服务响应超时，请稍后重试或使用自己的 Key / 本地模型。",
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

function proError(status: number, message: string, code: string, extra: Record<string, string> = {}): Response {
  return json(status, { error: { message, type: "lijie_pro", code } }, extra);
}

function methodNotAllowed(allow = "GET, POST, OPTIONS"): Response {
  return proError(405, MSG.methodNotAllowed, "pro_method_not_allowed", { allow });
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 300);
  return String(error).slice(0, 300);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 北京时间月份 YYYY-MM（全局额度按月统计）。 */
function shanghaiMonth(now = Date.now()): string {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 7);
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
    // 仅记录状态与截断的上游数据库错误摘要；不含请求体/密钥。
    throw new Error(`rpc ${name} -> ${res.status} ${text.replace(/\s+/g, " ").slice(0, 160)}`);
  }
  if (!text) return undefined as T;
  return JSON.parse(text) as T;
}

interface ProStatus {
  active: boolean;
  periodStart: string | null;
  limits: { inputTokens: number; outputTokens: number; requests: number };
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number; requests: number };
  remaining: { inputTokens: number; outputTokens: number; requests: number };
}

interface GlobalStatus {
  inputTokens?: number;
  outputTokens?: number;
  requests?: number;
}

async function readStatus(userId: string): Promise<ProStatus> {
  const status = await rpc<ProStatus>("get_pro_status", { p_user: userId });
  if (!status || typeof status !== "object" || typeof status.active !== "boolean" || typeof status.limits !== "object" || typeof status.usage !== "object" || typeof status.remaining !== "object") {
    throw new Error("get_pro_status returned unexpected payload");
  }
  return status;
}

function remainingHeaders(remaining: Partial<ProStatus["remaining"]> | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!remaining) return out;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
  if (remaining.inputTokens !== undefined) out["x-lj-pro-input-remaining"] = String(num(remaining.inputTokens));
  if (remaining.outputTokens !== undefined) out["x-lj-pro-output-remaining"] = String(num(remaining.outputTokens));
  if (remaining.requests !== undefined) out["x-lj-pro-requests-remaining"] = String(num(remaining.requests));
  return out;
}

interface AuthOk {
  userId: string;
}

/** 校验 Pro 访问令牌：格式 → SHA-256 → authenticate_pro_token（未撤销 + 更新 last_used_at）。 */
async function authenticateProToken(req: Request): Promise<AuthOk | Response> {
  const header = (req.headers.get("authorization") ?? "").trim();
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  const token = match?.[1] ?? "";
  // 只接受 ljpro_ + 64 位小写 hex；格式不符直接 401，不查库。
  if (!/^ljpro_[0-9a-f]{64}$/.test(token)) {
    return proError(401, MSG.tokenInvalid, "pro_token_invalid");
  }
  let hash: string;
  try {
    hash = await sha256Hex(token);
  } catch {
    return proError(503, MSG.unavailable, "pro_service_unavailable");
  }
  try {
    const result = await rpc<{ ok?: boolean; userId?: string }>("authenticate_pro_token", { p_token_hash: hash });
    if (!result || result.ok !== true || typeof result.userId !== "string") {
      return proError(401, MSG.tokenInvalid, "pro_token_invalid");
    }
    return { userId: result.userId };
  } catch (error) {
    console.error("[pro-llm] token lookup failed", errorText(error));
    return proError(503, MSG.unavailable, "pro_service_unavailable");
  }
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

/** 取 pathname 中最后一个 pro-llm 之后的段（兼容 /functions/v1/pro-llm 前缀）。 */
function restOfPath(pathname: string): string[] | null {
  const parts = pathname.split("/").filter(Boolean);
  const idx = parts.lastIndexOf("pro-llm");
  if (idx < 0) return null;
  const rest = parts.slice(idx + 1);
  if (rest[0] === "v1") rest.shift();
  return rest;
}

function kindOf(rest: string[]): "health" | "models" | "chat" | "asr" | null {
  if (rest.length === 0) return "health";
  if (rest.length === 1 && rest[0] === "models") return "models";
  if (rest.length === 2 && rest[0] === "chat" && rest[1] === "completions") return "chat";
  if (rest.length === 2 && rest[0] === "tools" && rest[1] === "asr") return "asr";
  return null;
}

// ---------------------------------------------------------------------------
// 输入校验与 token 估算
// ---------------------------------------------------------------------------

interface ChatMessage {
  role: string;
  content?: unknown;
  tool_calls?: unknown;
  [key: string]: unknown;
}

function validateMessages(value: unknown): value is ChatMessage[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const msg = item as Record<string, unknown>;
    if (typeof msg.role !== "string" || !ALLOWED_ROLES.has(msg.role)) return false;
    const content = msg.content;
    const contentOk =
      typeof content === "string" ||
      (Array.isArray(content) &&
        content.every(
          (part) => part && typeof part === "object" && !Array.isArray(part) && typeof (part as Record<string, unknown>).type === "string",
        ));
    // 仅 assistant 允许 content 为空/null（例如带 tool_calls 的历史消息）。
    const nullOk = msg.role === "assistant" && (content === undefined || content === null);
    if (!contentOk && !nullOk) return false;
    if (msg.tool_calls !== undefined && !Array.isArray(msg.tool_calls)) return false;
  }
  return true;
}

/** 估算文本 token：CJK/非 ASCII ≈ 1 token/字，ASCII ≈ 1/4 token（偏保守，用于上下文上限与缺失 usage 的兜底）。 */
function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let wide = 0;
  let ascii = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 128) ascii++;
    else wide++;
  }
  return wide + Math.ceil(ascii / 4);
}

function estimateMessagesTokens(messages: ChatMessage[]): number {
  let total = 16; // 对话引导开销
  for (const message of messages) {
    total += 8; // 每条消息开销
    total += estimateTextTokens(typeof message.role === "string" ? message.role : "");
    const content = message.content;
    if (typeof content === "string") {
      total += estimateTextTokens(content);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if (typeof p.text === "string") total += estimateTextTokens(p.text);
        else if (p.type === "image_url" || p.type === "input_image") total += 800;
        else if (p.type === "input_audio") total += 400;
        else total += 32;
      }
    }
    if (Array.isArray(message.tool_calls)) {
      try {
        total += Math.ceil(JSON.stringify(message.tool_calls).length / 4) + 8;
      } catch {
        total += 64;
      }
    }
  }
  return total;
}

// ---------------------------------------------------------------------------
// usage 解析与估算
// ---------------------------------------------------------------------------

interface RawUsage {
  prompt: number | null;
  completion: number | null;
  cacheHit: number | null;
  cacheMiss: number | null;
  reasoning: number | null;
}

interface NormalizedUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheMissTokens: number;
  reasoningTokens: number;
  source: "upstream" | "mixed" | "estimate";
}

function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** 从上游响应/SSE chunk 的 usage 字段提取（DeepSeek：prompt_cache_hit_tokens / prompt_cache_miss_tokens / completion_tokens_details.reasoning_tokens）。 */
function extractRawUsage(obj: Record<string, unknown>): RawUsage | null {
  const usage = asObject(obj.usage);
  if (!usage) return null;
  const promptDetails = asObject(usage.prompt_tokens_details);
  const completionDetails = asObject(usage.completion_tokens_details);
  const prompt = numOrNull(usage.prompt_tokens);
  const completion = numOrNull(usage.completion_tokens);
  const cacheHit = numOrNull(usage.prompt_cache_hit_tokens) ?? numOrNull(promptDetails?.cached_tokens);
  const cacheMiss = numOrNull(usage.prompt_cache_miss_tokens);
  const reasoning = numOrNull(completionDetails?.reasoning_tokens);
  if (prompt === null && completion === null && cacheHit === null && cacheMiss === null) return null;
  return { prompt, completion, cacheHit, cacheMiss, reasoning };
}

/** 将上游 usage 与估算合并：上游有的字段优先；缺失部分用估算兜底（保证限额不可被绕过）。 */
function finalizeUsage(raw: RawUsage | null, promptEstimate: number, completionEstimate: number): NormalizedUsage {
  const prompt = Math.max(0, raw?.prompt ?? promptEstimate);
  const completion = Math.max(0, raw?.completion ?? completionEstimate);
  const cacheHit = Math.min(prompt, Math.max(0, raw?.cacheHit ?? 0));
  const cacheMiss = Math.max(0, raw?.cacheMiss ?? prompt - cacheHit);
  const reasoning = Math.min(completion, Math.max(0, raw?.reasoning ?? 0));
  let source: NormalizedUsage["source"];
  if (raw === null) source = "estimate";
  else if (raw.prompt === null || raw.completion === null) source = "mixed";
  else source = "upstream";
  return {
    promptTokens: prompt,
    completionTokens: completion,
    cachedTokens: cacheHit,
    cacheMissTokens: cacheMiss,
    reasoningTokens: reasoning,
    source,
  };
}

/** 流式 SSE 增量解析：逐行取 `data:` 的 JSON，记录最后一个非空 usage 并累计输出字符。 */
class SseUsageParser {
  private buffer = "";
  private content = "";
  private reasoning = "";
  private toolArgs = "";
  rawUsage: RawUsage | null = null;

  feed(text: string): void {
    if (!text) return;
    try {
      this.buffer += text;
      let idx = this.buffer.indexOf("\n");
      while (idx >= 0) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, "");
        this.buffer = this.buffer.slice(idx + 1);
        this.handleLine(line);
        idx = this.buffer.indexOf("\n");
      }
      // 防御：异常情况下单行过长（非 SSE），避免内存无限增长。
      if (this.buffer.length > 8_000_000) this.buffer = "";
    } catch {
      // 解析异常绝不影响透传。
    }
  }

  finish(): void {
    try {
      if (this.buffer) {
        const line = this.buffer.replace(/\r$/, "");
        this.buffer = "";
        this.handleLine(line);
      }
    } catch {
      // ignore
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]" || !payload.startsWith("{")) return;
    let obj: unknown;
    try {
      obj = JSON.parse(payload);
    } catch {
      return;
    }
    const record = asObject(obj);
    if (!record) return;
    const raw = extractRawUsage(record);
    if (raw) this.rawUsage = raw;
    const choices = record.choices;
    if (!Array.isArray(choices)) return;
    for (const choice of choices) {
      const delta = asObject(asObject(choice)?.delta);
      if (!delta) continue;
      if (typeof delta.content === "string") this.content += delta.content;
      if (typeof delta.reasoning_content === "string") this.reasoning += delta.reasoning_content;
      const toolCalls = delta.tool_calls;
      if (Array.isArray(toolCalls)) {
        for (const tc of toolCalls) {
          const args = asObject(asObject(tc)?.function)?.arguments;
          if (typeof args === "string") this.toolArgs += args;
        }
      }
    }
  }

  completionEstimate(): number {
    return estimateTextTokens(this.content) + estimateTextTokens(this.reasoning) + estimateTextTokens(this.toolArgs);
  }
}

function estimateCompletionFromResponse(obj: unknown): number {
  const record = asObject(obj);
  if (!record) return 0;
  const choices = record.choices;
  if (!Array.isArray(choices)) return 0;
  let text = "";
  for (const choice of choices) {
    const msg = asObject(asObject(choice)?.message);
    if (!msg) continue;
    if (typeof msg.content === "string") text += msg.content;
    if (typeof msg.reasoning_content === "string") text += msg.reasoning_content;
    const toolCalls = msg.tool_calls;
    if (Array.isArray(toolCalls)) {
      for (const tc of toolCalls) {
        const args = asObject(asObject(tc)?.function)?.arguments;
        if (typeof args === "string") text += args;
      }
    }
  }
  return estimateTextTokens(text);
}

// ---------------------------------------------------------------------------
// 记账
// ---------------------------------------------------------------------------

async function recordUsage(args: {
  userId: string;
  userRef: string;
  periodStart: string;
  usage: NormalizedUsage;
  stream: boolean;
  outcome: string;
}): Promise<boolean> {
  const { usage } = args;
  const payload = {
    p_user: args.userId,
    p_period_started_at: args.periodStart,
    p_input: Math.max(0, Math.round(usage.promptTokens)),
    p_output: Math.max(0, Math.round(usage.completionTokens)),
    p_cached: Math.max(0, Math.round(usage.cachedTokens)),
    p_requests: 1,
    p_month: shanghaiMonth(),
  };
  const logBase = {
    user: args.userRef,
    stream: args.stream,
    outcome: args.outcome,
    source: usage.source,
    promptTokens: payload.p_input,
    completionTokens: payload.p_output,
    cachedTokens: payload.p_cached,
    cacheMissTokens: Math.max(0, Math.round(usage.cacheMissTokens)),
    reasoningTokens: Math.max(0, Math.round(usage.reasoningTokens)),
    requests: payload.p_requests,
    month: payload.p_month,
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await rpc("record_pro_usage", payload, 6000);
      console.info("[pro-llm] usage recorded " + JSON.stringify({ ...logBase, ok: true, attempt }));
      return true;
    } catch (error) {
      // 记账失败不得影响已成功的模型响应；只记录日志（无正文/密钥）。
      console.error("[pro-llm] ACCOUNTING_FAILED " + JSON.stringify({ ...logBase, ok: false, attempt, error: errorText(error) }));
      if (attempt < 2) await sleep(150);
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// /models
// ---------------------------------------------------------------------------

async function handleModels(userId: string): Promise<Response> {
  let status: ProStatus;
  try {
    status = await readStatus(userId);
  } catch (error) {
    console.error("[pro-llm] status failed (models)", errorText(error));
    return proError(503, MSG.unavailable, "pro_service_unavailable");
  }
  if (!status.active) return proError(403, MSG.notActive, "pro_not_active", remainingHeaders(status.remaining));
  return json(
    200,
    {
      object: "list",
      data: [
        {
          id: UPSTREAM_MODEL,
          object: "model",
          created: MODEL_CREATED,
          owned_by: "lijie",
          name: MODEL_NAME,
          // 返回实际生效上限（不是上游模型原生 1M 窗口），与 PRO_MAX_INPUT_TOKENS / PRO_MAX_OUTPUT_TOKENS 一致。
          context_window: MAX_INPUT_TOKENS,
          max_tokens: MAX_OUTPUT_TOKENS,
        },
      ],
    },
    remainingHeaders(status.remaining),
  );
}

// ---------------------------------------------------------------------------
// /chat/completions
// ---------------------------------------------------------------------------

function userQuotaExhausted(status: ProStatus): boolean {
  const used = status.usage;
  const limit = status.limits;
  const over = (u: unknown, l: unknown): boolean => {
    const usedNum = typeof u === "number" && Number.isFinite(u) ? u : 0;
    const limitNum = typeof l === "number" && Number.isFinite(l) ? l : 0;
    return usedNum >= limitNum;
  };
  return (
    over(used.inputTokens, limit.inputTokens) ||
    over(used.outputTokens, limit.outputTokens) ||
    over(used.requests, limit.requests)
  );
}

function globalQuotaExhausted(global: GlobalStatus | null | undefined): boolean {
  const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  if (!global) return false;
  return n(global.inputTokens) >= GLOBAL_INPUT_LIMIT || n(global.outputTokens) >= GLOBAL_OUTPUT_LIMIT || n(global.requests) >= GLOBAL_REQUEST_LIMIT;
}

/** 截断并清洗上游错误摘要：解析 error.message，去空白、去 key、限长 200；不写入日志（只回给同一请求方）。 */
function summarizeUpstreamError(text: string): string {
  let summary = "";
  try {
    const obj = asObject(JSON.parse(text));
    const err = asObject(obj?.error);
    if (err && typeof err.message === "string") summary = err.message;
    else if (typeof obj?.message === "string") summary = obj.message;
  } catch {
    // 非 JSON：使用原文
  }
  if (!summary) summary = text;
  summary = summary.replace(/\s+/g, " ").trim();
  if (UPSTREAM_KEY) summary = summary.split(UPSTREAM_KEY).join("[已隐藏]");
  summary = summary.replace(/Bearer\s+\S+/gi, "Bearer [已隐藏]");
  return summary.slice(0, 200);
}

function buildUpstreamBody(input: Record<string, unknown>, streaming: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {
    model: UPSTREAM_MODEL,
    messages: input.messages,
    stream: streaming,
  };
  if (streaming) out.stream_options = { include_usage: true };

  // max_tokens：取客户端值并限制到上限；缺省即设为上限（避免思考模式走 64K 默认）。
  const rawMax = Number(input.max_tokens);
  out.max_tokens = Number.isFinite(rawMax) && rawMax >= 1 ? Math.min(Math.floor(rawMax), MAX_OUTPUT_TOKENS) : MAX_OUTPUT_TOKENS;

  for (const key of FORWARD_KEYS) {
    const value = input[key];
    if (value !== undefined && value !== null) out[key] = value;
  }
  if (Array.isArray(out.tools) && out.tools.length === 0) delete out.tools;
  // 客户端未指定思考模式时，使用服务端默认推理强度（契约默认 high；可用 Secret 调整）。
  if (out.thinking === undefined && out.reasoning_effort === undefined && REASONING_EFFORT_DEFAULT) {
    out.reasoning_effort = REASONING_EFFORT_DEFAULT;
  }
  return out;
}

function streamUpstream(args: {
  upstream: Response;
  userId: string;
  userRef: string;
  periodStart: string;
  promptEstimate: number;
  headers: Record<string, string>;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout>;
  timedOut: { value: boolean };
}): Response {
  const reader = args.upstream.body!.getReader();
  const decoder = new TextDecoder();
  const parser = new SseUsageParser();
  let recording: Promise<boolean> | null = null;

  /** 记账只做一次；在关闭/中断响应前 await，记账失败也不抛出（只写日志）。 */
  const finish = (outcome: string): Promise<boolean> => {
    if (recording) return recording;
    try {
      const tail = decoder.decode();
      if (tail) parser.feed(tail);
      parser.finish();
    } catch {
      // ignore
    }
    clearTimeout(args.timer);
    const usage = finalizeUsage(parser.rawUsage, args.promptEstimate, parser.completionEstimate());
    recording = recordUsage({
      userId: args.userId,
      userRef: args.userRef,
      periodStart: args.periodStart,
      usage,
      stream: true,
      outcome,
    });
    return recording;
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            // 先增量解析再透传；解析异常绝不影响透传（SseUsageParser 内部已吞掉异常）。
            try {
              parser.feed(decoder.decode(value, { stream: true }));
            } catch {
              // ignore
            }
            controller.enqueue(value);
          }
        }
        // 流正常结束：先 await 记账，再关闭响应流（确保记账在函数生命周期内完成）。
        await finish("completed");
        try {
          controller.close();
        } catch {
          // 客户端已先行取消
        }
      } catch (error) {
        const outcome = args.timedOut.value ? "timeout" : "upstream_error";
        console.error(
          "[pro-llm] stream interrupted " + JSON.stringify({ user: args.userRef, outcome, error: errorText(error) }),
        );
        // 部分输出可能已交付/已生成：按估算记一次账（requests=1），失败只记录日志。
        await finish(outcome);
        try {
          controller.error(error);
        } catch {
          // ignore
        }
        try {
          await reader.cancel(error);
        } catch {
          // ignore
        }
      }
    },
    async cancel(reason) {
      // 客户端中断：中止上游，按已累计的 content/reasoning 估算（至少输入估算），并计 1 次请求。
      try {
        args.abort.abort();
      } catch {
        // ignore
      }
      try {
        await reader.cancel(reason);
      } catch {
        // ignore
      }
      await finish("client_abort");
    },
  });

  const headers: Record<string, string> = {
    ...CORS,
    ...args.headers,
    "content-type": args.upstream.headers.get("content-type") ?? "text/event-stream; charset=utf-8",
  };
  return new Response(stream, { status: 200, headers });
}

async function handleChat(req: Request, userId: string): Promise<Response> {
  const userRef = "lj_" + (await sha256Hex(userId)).slice(0, 24);

  // 1) 授权：entitlement + plan
  let status: ProStatus;
  try {
    status = await readStatus(userId);
  } catch (error) {
    console.error("[pro-llm] status failed " + JSON.stringify({ user: userRef, error: errorText(error) }));
    return proError(503, MSG.unavailable, "pro_service_unavailable");
  }
  if (!status.active) {
    return proError(403, MSG.notActive, "pro_not_active", remainingHeaders(status.remaining));
  }
  const rem = remainingHeaders(status.remaining);

  // 2) 上游 Key 是否配置（未配置 → 503；不消耗额度、不调用上游）
  if (!UPSTREAM_KEY || !UPSTREAM_BASE) {
    console.error("[pro-llm] PRO_LLM_API_KEY not configured");
    return proError(503, MSG.notConfigured, "pro_service_not_configured", rem);
  }

  // 3) 额度检查（发送上游前）：用户周期 → 全局月
  if (userQuotaExhausted(status)) {
    console.info("[pro-llm] user quota exhausted " + JSON.stringify({ user: userRef, usage: status.usage, limits: status.limits }));
    return proError(429, MSG.userQuota, "pro_quota_exhausted", rem);
  }
  let global: GlobalStatus;
  try {
    global = await rpc<GlobalStatus>("get_pro_global_status", { p_month: shanghaiMonth() });
  } catch (error) {
    console.error("[pro-llm] global status failed " + JSON.stringify({ user: userRef, error: errorText(error) }));
    return proError(503, MSG.unavailable, "pro_service_unavailable", rem);
  }
  if (globalQuotaExhausted(global)) {
    console.info("[pro-llm] global quota exhausted " + JSON.stringify({ user: userRef, global }));
    return proError(429, MSG.globalQuota, "pro_global_quota_exhausted", rem);
  }

  // 4) 请求体：字符数上限 → JSON → messages 校验 → 输入 token 估算
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_CHARS * 4 + 4096) {
    return proError(413, MSG.tooLarge, "pro_request_too_large", rem);
  }
  let text: string;
  try {
    text = await req.text();
  } catch {
    return proError(400, MSG.invalidRequest, "pro_invalid_request", rem);
  }
  if (text.length > MAX_BODY_CHARS) return proError(413, MSG.tooLarge, "pro_request_too_large", rem);

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return proError(400, MSG.invalidRequest, "pro_invalid_request", rem);
  }
  const input = asObject(raw);
  if (!input) return proError(400, MSG.invalidRequest, "pro_invalid_request", rem);
  if (!validateMessages(input.messages)) {
    return proError(400, MSG.invalidRequest, "pro_invalid_request", rem);
  }
  const messages = input.messages as ChatMessage[];

  const upstreamBody = buildUpstreamBody(input, input.stream === true);
  const streaming = upstreamBody.stream === true;

  let promptEstimate = estimateMessagesTokens(messages);
  if (upstreamBody.tools !== undefined) {
    try {
      promptEstimate += estimateTextTokens(JSON.stringify(upstreamBody.tools));
    } catch {
      // ignore
    }
  }
  if (promptEstimate > MAX_INPUT_TOKENS) {
    console.info("[pro-llm] context too large " + JSON.stringify({ user: userRef, estimatedPromptTokens: promptEstimate, max: MAX_INPUT_TOKENS }));
    return proError(413, MSG.contextTooLarge, "pro_context_too_large", rem);
  }

  // 5) 调用上游（稳定假名 user_id 用于 KV cache 隔离；不得含 PII）
  const userPseudo = "lj_" + (await sha256Hex(userId)).slice(0, 24);
  upstreamBody.user_id = userPseudo;

  const abort = new AbortController();
  const timedOut = { value: false };
  const timer = setTimeout(() => {
    timedOut.value = true;
    abort.abort();
  }, UPSTREAM_TIMEOUT_MS);

  let upstream: Response;
  try {
    upstream = await fetch(`${UPSTREAM_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${UPSTREAM_KEY}`,
        "content-type": "application/json",
        accept: streaming ? "text/event-stream" : "application/json",
      },
      body: JSON.stringify(upstreamBody),
      signal: abort.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    const timeout = timedOut.value;
    console.error("[pro-llm] upstream fetch failed " + JSON.stringify({ user: userRef, timeout, error: errorText(error) }));
    // 上游未成功返回：不计请求、不记账。
    return timeout
      ? proError(504, MSG.upstreamTimeout, "pro_upstream_timeout", rem)
      : proError(502, MSG.upstreamError, "pro_upstream_error", rem);
  }

  // 6) 上游非 2xx：429 → 429；其他 → 502（不记账、不计请求）
  if (!upstream.ok) {
    clearTimeout(timer);
    const detail = await upstream.text().catch(() => "");
    console.error("[pro-llm] upstream non-2xx " + JSON.stringify({ user: userRef, status: upstream.status }));
    if (upstream.status === 429) {
      return proError(429, MSG.upstreamBusy, "pro_upstream_busy", rem);
    }
    const summary = summarizeUpstreamError(detail);
    return proError(
      502,
      `Pro 上游模型请求失败（${upstream.status}）。${summary ? " " + summary : ""}`,
      "pro_upstream_error",
      rem,
    );
  }

  // 7) 非流式：读完 → 解析 usage → await 记账 → 透传响应体
  if (!streaming) {
    let bodyText: string;
    try {
      bodyText = await upstream.text();
    } catch (error) {
      clearTimeout(timer);
      const timeout = timedOut.value;
      console.error("[pro-llm] upstream read failed " + JSON.stringify({ user: userRef, timeout, error: errorText(error) }));
      return timeout
        ? proError(504, MSG.upstreamTimeout, "pro_upstream_timeout", rem)
        : proError(502, MSG.upstreamError, "pro_upstream_error", rem);
    }
    clearTimeout(timer);

    let rawUsage: RawUsage | null = null;
    let completionEstimate = 0;
    try {
      const parsed: unknown = JSON.parse(bodyText);
      const record = asObject(parsed);
      if (record) {
        rawUsage = extractRawUsage(record);
        completionEstimate = estimateCompletionFromResponse(parsed);
      }
    } catch {
      // 非 JSON 或异常：按估算兜底
    }
    const usage = finalizeUsage(rawUsage, promptEstimate, completionEstimate);
    const recorded = await recordUsage({
      userId,
      userRef,
      periodStart: status.periodStart ?? new Date().toISOString(),
      usage,
      stream: false,
      outcome: "completed",
    });
    const headers: Record<string, string> = {
      ...CORS,
      ...rem,
      "content-type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
      "x-lj-pro-accounted": recorded ? "ok" : "failed",
    };
    return new Response(bodyText, { status: 200, headers });
  }

  // 8) 流式：逐块透传 + 增量解析；结束/中断时 await 记账
  if (!upstream.body) {
    clearTimeout(timer);
    console.error("[pro-llm] upstream empty body " + JSON.stringify({ user: userRef }));
    return proError(502, MSG.upstreamError, "pro_upstream_error", rem);
  }
  return streamUpstream({
    upstream,
    userId,
    userRef,
    periodStart: status.periodStart ?? new Date().toISOString(),
    promptEstimate,
    headers: rem,
    abort,
    timer,
    timedOut,
  });
}

// ---------------------------------------------------------------------------
// /tools/asr（语音识别代理）
// ---------------------------------------------------------------------------

/** 上游 ASR 地址：沿用 PRO_LLM_UPSTREAM_BASE_URL；base 已以 /v1 结尾时不重复拼接。 */
function asrUpstreamUrl(): string {
  return UPSTREAM_BASE.endsWith("/v1") ? `${UPSTREAM_BASE}/tools/asr` : `${UPSTREAM_BASE}/v1/tools/asr`;
}

interface AsrWavInfo {
  durationMs: number;
  audioBytes: number;
}

type AsrWavResult = { ok: true; info: AsrWavInfo } | { ok: false; reason: "invalid" | "too_long" };

/**
 * 校验并测量 WAV：仅接受 16 kHz / 单声道 / PCM16（RIFF/WAVE）。
 * 逐块解析 fmt/data（兼容 System.Speech 的 18 字节 fmt 扩展与 Android 的 44 字节头）；
 * 时长按 data 块实际字节数计算（向下取整到毫秒，与 Android WavEncoder 一致），不信任头部以外的声明。
 */
function parseAsrWav(bytes: Uint8Array): AsrWavResult {
  const invalid: AsrWavResult = { ok: false, reason: "invalid" };
  if (bytes.byteLength < 44) return invalid;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (offset: number): string =>
    String.fromCharCode(
      bytes[offset] ?? 0,
      bytes[offset + 1] ?? 0,
      bytes[offset + 2] ?? 0,
      bytes[offset + 3] ?? 0,
    );
  if (ascii(0) !== "RIFF" || ascii(8) !== "WAVE") return invalid;
  const riffSize = view.getUint32(4, true);
  if (riffSize < 4) return invalid;
  const riffEnd = 8 + riffSize;
  if (riffEnd > bytes.byteLength) return invalid;

  let fmtOk = false;
  let audioBytes: number | null = null;
  let offset = 12;
  while (offset + 8 <= riffEnd) {
    const id = ascii(offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + size;
    if (end > riffEnd) return invalid;
    if (id === "fmt ") {
      if (size < 16) return invalid;
      const format = view.getUint16(start, true);
      const channels = view.getUint16(start + 2, true);
      const sampleRate = view.getUint32(start + 4, true);
      const byteRate = view.getUint32(start + 8, true);
      const blockAlign = view.getUint16(start + 12, true);
      const bits = view.getUint16(start + 14, true);
      if (
        format !== 1 ||
        channels !== ASR_CHANNELS ||
        sampleRate !== ASR_SAMPLE_RATE ||
        byteRate !== ASR_BYTES_PER_SECOND ||
        blockAlign !== (ASR_CHANNELS * ASR_BITS_PER_SAMPLE) / 8 ||
        bits !== ASR_BITS_PER_SAMPLE
      ) {
        return invalid;
      }
      fmtOk = true;
    } else if (id === "data") {
      if (audioBytes === null) {
        audioBytes = size;
        // 常见顺序为 fmt 后紧跟 data；两者齐备即可返回（忽略 data 之后/RIFF 之外的附加信息）。
        if (fmtOk) break;
      }
    }
    offset = end + (size & 1); // RIFF 块按偶数对齐
  }
  if (!fmtOk || audioBytes === null) return invalid;
  if (audioBytes <= 0 || audioBytes % 2 !== 0) return invalid;
  const durationMs = Math.floor((audioBytes * 1000) / ASR_BYTES_PER_SECOND);
  if (durationMs <= 0) return invalid;
  if (audioBytes > ASR_MAX_SECONDS * ASR_BYTES_PER_SECOND) return { ok: false, reason: "too_long" };
  return { ok: true, info: { durationMs, audioBytes } };
}

type AsrBodyRead = { ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false; reason: "too_large" | "unreadable" };

/** 读取请求体并强制字节上限（优先 content-length 预检，无/伪造 content-length 时按流累计）。 */
async function readAsrBody(req: Request, limit: number): Promise<AsrBodyRead> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) return { ok: false, reason: "too_large" };
  if (!req.body) return { ok: true, bytes: new Uint8Array(0) };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

/** 构造上游 multipart：固定字段 file、文件名 voice.wav、audio/wav；客户端文件名不参与转发。 */
function buildAsrMultipart(wav: Uint8Array): { body: Uint8Array<ArrayBuffer>; contentType: string } {
  const boundary = `lijie-pro-asr-${crypto.randomUUID()}`;
  const encoder = new TextEncoder();
  const head = encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="voice.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.byteLength + wav.byteLength + tail.byteLength);
  body.set(head, 0);
  body.set(wav, head.byteLength);
  body.set(tail, head.byteLength + wav.byteLength);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

/**
 * 已消耗语音额度的请求记 1 次现有 Pro 请求（tokens=0、requests=1、month=北京时间、periodStart 原样）。
 * 上游失败/超时也保留这 1 次请求计数（不退还语音次数）；记账失败只写日志，不改变响应。
 */
async function recordAsrUsage(args: {
  userId: string;
  userRef: string;
  periodStart: string;
  durationMs: number;
  outcome: string;
}): Promise<boolean> {
  const payload = {
    p_user: args.userId,
    p_period_started_at: args.periodStart,
    p_input: 0,
    p_output: 0,
    p_cached: 0,
    p_requests: 1,
    p_month: shanghaiMonth(),
  };
  const logBase = {
    user: args.userRef,
    channel: "asr",
    outcome: args.outcome,
    durationMs: args.durationMs,
    requests: payload.p_requests,
    month: payload.p_month,
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await rpc("record_pro_usage", payload, 6000);
      console.info("[pro-llm] usage recorded " + JSON.stringify({ ...logBase, ok: true, attempt }));
      return true;
    } catch (error) {
      console.error(
        "[pro-llm] ACCOUNTING_FAILED " + JSON.stringify({ ...logBase, ok: false, attempt, error: errorText(error) }),
      );
      if (attempt < 2) await sleep(150);
    }
  }
  return false;
}

async function handleAsr(req: Request, userId: string): Promise<Response> {
  const userRef = "lj_" + (await sha256Hex(userId)).slice(0, 24);

  // 1) 授权：entitlement + plan（与 chat 相同）
  let status: ProStatus;
  try {
    status = await readStatus(userId);
  } catch (error) {
    console.error("[pro-llm] status failed (asr) " + JSON.stringify({ user: userRef, error: errorText(error) }));
    return proError(503, MSG.unavailable, "pro_service_unavailable");
  }
  const rem = remainingHeaders(status.remaining);
  if (!status.active) return proError(403, MSG.notActive, "pro_not_active", rem);

  // 2) 上游配置（复用 PRO_LLM_API_KEY；未配置不消耗任何额度）
  if (!UPSTREAM_KEY || !UPSTREAM_BASE) {
    console.error("[pro-llm] PRO_LLM_API_KEY not configured (asr)");
    return proError(503, MSG.notConfigured, "pro_service_not_configured", rem);
  }
  if (typeof status.periodStart !== "string" || !status.periodStart) {
    console.error("[pro-llm] pro status missing periodStart (asr) " + JSON.stringify({ user: userRef }));
    return proError(503, MSG.unavailable, "pro_service_unavailable", rem);
  }
  const periodStart = status.periodStart;

  // 3) 现有用户/全局请求额度（发送上游前；与 chat 一致）
  if (userQuotaExhausted(status)) {
    console.info(
      "[pro-llm] user quota exhausted (asr) " + JSON.stringify({ user: userRef, usage: status.usage, limits: status.limits }),
    );
    return proError(429, MSG.userQuota, "pro_quota_exhausted", rem);
  }
  let global: GlobalStatus;
  try {
    global = await rpc<GlobalStatus>("get_pro_global_status", { p_month: shanghaiMonth() });
  } catch (error) {
    console.error("[pro-llm] global status failed (asr) " + JSON.stringify({ user: userRef, error: errorText(error) }));
    return proError(503, MSG.unavailable, "pro_service_unavailable", rem);
  }
  if (globalQuotaExhausted(global)) {
    console.info("[pro-llm] global quota exhausted (asr) " + JSON.stringify({ user: userRef, global }));
    return proError(429, MSG.globalQuota, "pro_global_quota_exhausted", rem);
  }

  // 4) 请求体：multipart/form-data；总字节上限 = 文件上限 + 合理的 multipart 开销
  const contentType = (req.headers.get("content-type") ?? "").trim();
  if (contentType.split(";")[0].trim().toLowerCase() !== "multipart/form-data") {
    return proError(400, MSG.asrInvalidRequest, "pro_invalid_request", rem);
  }
  const bodyLimit = ASR_MAX_BYTES + ASR_MULTIPART_OVERHEAD_BYTES;
  const body = await readAsrBody(req, bodyLimit);
  if (!body.ok) {
    if (body.reason === "too_large") {
      console.info("[pro-llm] asr request too large " + JSON.stringify({ user: userRef, bodyLimit }));
      return proError(413, MSG.asrTooLarge, "pro_asr_too_large", rem);
    }
    return proError(400, MSG.asrInvalidRequest, "pro_invalid_request", rem);
  }

  // 5) multipart 解析：只读取 file 字段（文件名忽略；其他字段忽略）
  let form: FormData;
  try {
    form = await new Response(body.bytes, { headers: { "content-type": contentType } }).formData();
  } catch {
    return proError(400, MSG.asrInvalidRequest, "pro_invalid_request", rem);
  }
  let file: File | null = null;
  let fileCount = 0;
  for (const [name, value] of form.entries()) {
    if (name !== "file") continue;
    if (typeof value === "string") return proError(400, MSG.asrInvalidRequest, "pro_invalid_request", rem);
    fileCount += 1;
    if (fileCount === 1) file = value;
  }
  if (!file || fileCount !== 1) {
    return proError(400, MSG.asrInvalidRequest, "pro_invalid_request", rem);
  }
  if (file.size > ASR_MAX_BYTES) {
    console.info("[pro-llm] asr file too large " + JSON.stringify({ user: userRef, bytes: file.size }));
    return proError(413, MSG.asrTooLarge, "pro_asr_too_large", rem);
  }
  if (file.size === 0) return proError(400, MSG.asrInvalidAudio, "pro_asr_invalid_audio", rem);
  let wavBytes: Uint8Array;
  try {
    wavBytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return proError(400, MSG.asrInvalidRequest, "pro_invalid_request", rem);
  }
  if (wavBytes.byteLength > ASR_MAX_BYTES) {
    return proError(413, MSG.asrTooLarge, "pro_asr_too_large", rem);
  }

  // 6) WAV 格式与实际时长校验；任何无效请求都在消耗语音额度之前返回
  const wav = parseAsrWav(wavBytes);
  if (!wav.ok) {
    if (wav.reason === "too_long") {
      console.info("[pro-llm] asr audio too long " + JSON.stringify({ user: userRef, maxSeconds: ASR_MAX_SECONDS }));
      return proError(413, MSG.asrTooLong, "pro_asr_too_long", rem);
    }
    console.info("[pro-llm] asr invalid audio " + JSON.stringify({ user: userRef, bytes: wavBytes.byteLength }));
    return proError(400, MSG.asrInvalidAudio, "pro_asr_invalid_audio", rem);
  }
  const { durationMs } = wav.info;

  // 7) 原子消耗本周期语音次数（RPC 行锁；无效请求不会到达这里）
  let quota: { ok?: boolean; used?: number; limit?: number; remaining?: number };
  try {
    quota = await rpc("consume_pro_asr_quota", {
      p_user: userId,
      p_period_started_at: periodStart,
      p_limit: ASR_PERIOD_LIMIT,
    });
  } catch (error) {
    console.error("[pro-llm] asr quota failed " + JSON.stringify({ user: userRef, durationMs, error: errorText(error) }));
    return proError(503, MSG.unavailable, "pro_service_unavailable", rem);
  }
  if (!quota || typeof quota !== "object" || typeof quota.ok !== "boolean") {
    console.error("[pro-llm] asr quota unexpected payload " + JSON.stringify({ user: userRef, durationMs }));
    return proError(503, MSG.unavailable, "pro_service_unavailable", rem);
  }
  if (quota.ok !== true) {
    console.info(
      "[pro-llm] asr quota exhausted " +
        JSON.stringify({ user: userRef, durationMs, used: quota.used ?? null, limit: quota.limit ?? null }),
    );
    return proError(429, MSG.asrQuota, "pro_asr_quota_exhausted", rem);
  }
  console.info(
    "[pro-llm] asr quota consumed " +
      JSON.stringify({
        user: userRef,
        durationMs,
        used: quota.used ?? null,
        limit: quota.limit ?? null,
        remaining: quota.remaining ?? null,
      }),
  );

  // 8) 已接受请求：先记 1 次 Pro 请求（tokens=0）；之后上游失败/超时也不退还、不重复计请求。
  const recorded = await recordAsrUsage({ userId, userRef, periodStart, durationMs, outcome: "asr_accepted" });
  const acceptedHeaders: Record<string, string> = { ...rem, "x-lj-pro-accounted": recorded ? "ok" : "failed" };

  // 9) 上游 ASR：单次调用、不重试；超时默认 45s
  const multipart = buildAsrMultipart(wavBytes);
  const abort = new AbortController();
  const timedOut = { value: false };
  const timer = setTimeout(() => {
    timedOut.value = true;
    abort.abort();
  }, ASR_TIMEOUT_MS);
  const startedAt = Date.now();
  let upstream: Response;
  try {
    upstream = await fetch(asrUpstreamUrl(), {
      method: "POST",
      headers: {
        authorization: `Bearer ${UPSTREAM_KEY}`,
        "content-type": multipart.contentType,
        accept: "application/json",
      },
      body: multipart.body,
      signal: abort.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    const timeout = timedOut.value;
    console.error(
      "[pro-llm] asr upstream fetch failed " +
        JSON.stringify({ user: userRef, durationMs, timeout, elapsedMs: Date.now() - startedAt, error: errorText(error) }),
    );
    return timeout
      ? proError(504, MSG.asrUpstreamTimeout, "pro_asr_upstream_timeout", acceptedHeaders)
      : proError(502, MSG.asrUpstreamFailed, "pro_asr_upstream_failed", acceptedHeaders);
  }

  if (!upstream.ok) {
    clearTimeout(timer);
    // 上游错误正文可能含账号信息：不读取、不记录，仅记录状态。
    try {
      await upstream.body?.cancel();
    } catch {
      // ignore
    }
    console.error(
      "[pro-llm] asr upstream non-2xx " +
        JSON.stringify({ user: userRef, durationMs, status: upstream.status, elapsedMs: Date.now() - startedAt }),
    );
    return proError(502, MSG.asrUpstreamFailed, "pro_asr_upstream_failed", acceptedHeaders);
  }

  let upstreamText: string;
  try {
    upstreamText = await upstream.text();
  } catch (error) {
    clearTimeout(timer);
    const timeout = timedOut.value;
    console.error(
      "[pro-llm] asr upstream read failed " +
        JSON.stringify({ user: userRef, durationMs, timeout, elapsedMs: Date.now() - startedAt, error: errorText(error) }),
    );
    return timeout
      ? proError(504, MSG.asrUpstreamTimeout, "pro_asr_upstream_timeout", acceptedHeaders)
      : proError(502, MSG.asrUpstreamFailed, "pro_asr_upstream_failed", acceptedHeaders);
  }
  clearTimeout(timer);

  // 10) 只取上游 JSON 的 text；duration_ms 使用 WAV 实测时长
  let text: string | null = null;
  try {
    const parsed = asObject(JSON.parse(upstreamText));
    if (parsed && typeof parsed.text === "string") text = parsed.text.trim();
  } catch {
    // 非 JSON → 502
  }
  if (text === null) {
    console.error(
      "[pro-llm] asr upstream invalid response " +
        JSON.stringify({
          user: userRef,
          durationMs,
          bytes: upstreamText.length,
          elapsedMs: Date.now() - startedAt,
        }),
    );
    return proError(502, MSG.asrUpstreamFailed, "pro_asr_upstream_failed", acceptedHeaders);
  }
  console.info(
    "[pro-llm] asr completed " +
      JSON.stringify({
        user: userRef,
        durationMs,
        status: 200,
        textChars: text.length,
        elapsedMs: Date.now() - startedAt,
      }),
  );
  return json(200, { text, duration_ms: durationMs }, acceptedHeaders);
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  try {
    const url = new URL(req.url);
    const rest = restOfPath(url.pathname);
    if (!rest) return proError(404, MSG.notFound, "pro_not_found");
    const kind = kindOf(rest);
    if (!kind) return proError(404, MSG.notFound, "pro_not_found");

    // 健康检查（无鉴权、不返回任何配置值以外的信息）。
    if (kind === "health") {
      if (req.method === "GET") return json(200, { ok: true, service: "lijie-pro-llm", model: UPSTREAM_MODEL });
      return methodNotAllowed();
    }
    if (kind === "models" && req.method !== "GET") return methodNotAllowed();
    if (kind === "chat" && req.method !== "POST") return methodNotAllowed();
    if (kind === "asr" && req.method !== "POST") return methodNotAllowed("POST, OPTIONS");

    if (!SUPABASE_URL || !SERVICE_ROLE) {
      console.error("[pro-llm] service env missing");
      return proError(503, MSG.unavailable, "pro_service_unavailable");
    }

    const auth = await authenticateProToken(req);
    if (auth instanceof Response) return auth;

    if (kind === "models") return await handleModels(auth.userId);
    if (kind === "asr") return await handleAsr(req, auth.userId);
    return await handleChat(req, auth.userId);
  } catch (error) {
    console.error("[pro-llm] unhandled error", errorText(error));
    return proError(500, MSG.internal, "pro_internal_error");
  }
});
