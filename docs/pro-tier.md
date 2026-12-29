# 理阶 Pro（发布者托管）后端：契约 v1 实现与运维手册

> 状态：**已实现、已部署、已用真实 `deepseek-v4-pro` 联调**（2026-12-29）。支付**尚未接入**：当前仅通过**兑换码内测**开通。
> 适用范围：桌面仓库 `supabase/` + 本文件；Android 客户端实现与 E2E 在 Android 仓库（由 Android 端负责）。
> 契约基线：`PRO-CONTRACT.md` v1（仓库外 `内部契约文档 PRO-CONTRACT.md（不随仓库分发）`）。实现与契约的差异/补充见 [§8](#8-与契约-v1-的差异与补充)。

## 1. 定位与边界

**是什么**

- 「理阶 Pro」是**发布者托管**的付费模型服务：账号开通、30 天滚动周期限额、上游为 DeepSeek 官方 API 的 `deepseek-v4-pro`（思考模式，默认 `reasoning_effort=high`）。
- 客户端（Android）通过两个 Edge Function 访问：
  - `pro-account`：查询 Pro 状态、兑换码开通、签发 Pro 访问令牌；
  - `pro-llm`：`/v1/models` 与 `/v1/chat/completions`（OpenAI 兼容路径，SSE 透传）。
- 支付未接入前，开通凭证是**单次兑换码**（`LJPRO-XXXX-XXXX-XXXX`，90 天有效、每码 30 天）；后续接 Google Play Billing / 国内商店 IAP 时再替换开通渠道（见 [§9](#9-后续支付接入建议)）。

**不是什么 / 不变量**

- **不替代、不影响免费体验**：`free-llm` 函数、`FREE_LLM_*` Secrets、`free_llm_usage` 表与 `consume_free_llm_quota` 均保持原样；Pro 使用独立的表、函数与 Secret 命名空间（`pro_*` / `PRO_*`）。
- **不影响 BYOK**：自带 Key 继续本机直连模型服务商，不经过 Pro 后端；Pro 只覆盖用户在设置里选择的模型服务。
- 不是 DeepSeek 官方服务，不承诺 SLA；上游由发布者单 Key 提供，可能受供应商限流/故障/政策影响。
- 不保存对话正文、提示词、工具定义；**只保存 token 计数与授权状态**。请求内容会发送给 DeepSeek（受 DeepSeek 条款约束）。
- 不提供注册/登录本身：账号体系复用现有 Supabase Auth（客户端 `AccountManager` 自动刷新 access token）。

**安全边界**

- `PRO_LLM_API_KEY`（DeepSeek Key）、`SUPABASE_SERVICE_ROLE_KEY` 只存在 Supabase Edge Function Secrets；**永不进入客户端、仓库、日志或错误响应**。
- Pro 访问令牌明文 `ljpro_<64 hex>` 只在签发响应中出现一次，数据库只存 SHA-256 hex；每用户保留最多 10 个未撤销令牌，超额自动撤销最旧的；旧令牌不因签发新令牌而撤销（多设备）。
- 六个 `pro_*` 表全部启用 RLS，且**只授予 `service_role`**；`anon`/`authenticated` 无任何表/函数权限；客户端不直连 Pro 表，只经两个 Edge Function。
- 日志不包含：上游 Key、Pro token、Supabase JWT、用户消息正文、密码、service_role。日志只可含：用户假名哈希、usage 数字、HTTP 状态、错误类别/截断后的数据库错误摘要。
- 上游返回的 `user_id` 为 `lj_` + `sha256(user_id).slice(0,24)`（稳定假名、无邮箱等 PII，用于上游 KV cache 隔离）。

## 2. 文件与架构

| 文件 | 作用 |
| --- | --- |
| `supabase/pro-proxy.sql` | Pro 六张表、RLS/授权、6 个 RPC、初始 `pro_monthly` 行；幂等可重跑，不改动现有对象 |
| `supabase/functions/pro-account/index.ts` | 账号/状态/兑换/签发令牌（`--no-verify-jwt`，函数内校验 Supabase JWT） |
| `supabase/functions/pro-llm/index.ts` | 模型代理（`--no-verify-jwt`，函数内校验 `ljpro_` 令牌） |
| `docs/pro-tier.md` | 本文件（架构、API、额度、部署、实测、限制、支付建议） |
| `supabase/README.md` | 仅增加指向本文件与 Pro 函数的入口，不改原有同步说明 |

请求链路：

```
Android OpenAiClient ──(Authorization: Bearer ljpro_…)──► Edge Function pro-llm ──► DeepSeek /chat/completions
                                                               │  (service_role JWT, 仅函数内)
                                                               ├─ RPC authenticate_pro_token / get_pro_status
                                                               ├─ RPC get_pro_global_status
                                                               └─ RPC record_pro_usage（流/非流结束后 await）
Android AccountManager ──(Authorization: Bearer <Supabase JWT>)──► Edge Function pro-account
                                                               ├─ GET /auth/v1/user（apikey=anon key，校验 JWT）
                                                               └─ RPC get_pro_status / redeem_pro_code / issue_pro_token
```

### 2.1 表（`public`，RLS 开启，仅 `service_role`）

| 表 | 主键 | 关键字段与语义 |
| --- | --- | --- |
| `pro_plans` | `plan` | `name`、`input_limit`、`output_limit`、`request_limit`、`price_cny`、`active`、`updated_at`。初始行：`('pro_monthly','理阶 Pro（月）',2000000,300000,1500,29.00,true)`。**额度/价格为待实测校准值**；客户端从接口读取、不硬编码；改额度直接 `update pro_plans` 即时生效（无需重新部署）。 |
| `pro_entitlements` | `user_id`（→`auth.users` on delete cascade） | `plan`→`pro_plans`、`active_until`、`period_started_at`、`period_ends_at`、`created_at`、`updated_at`。`active` 仅当 `active_until > now()`。 |
| `pro_usage` | `(user_id, period_started_at)` | `input_tokens`、`output_tokens`、`cached_tokens`、`requests`、`updated_at`。一个 entitlement 周期一行；`input_tokens = 上游 prompt_tokens`（含缓存命中+未命中）；`cached_tokens = prompt_cache_hit_tokens`（仅展示，不重复计入额度）；`output_tokens = completion_tokens`（已含 `reasoning_tokens`，不重复计）。 |
| `pro_global_usage` | `month`（北京时间 `YYYY-MM`） | 发布者全局月用量：`input_tokens`、`output_tokens`、`cached_tokens`、`requests`、`updated_at`。 |
| `pro_redemption_codes` | `code`（大写、无空白，6–64 字符） | `plan_days`（默认 30）、`max_redemptions`（默认 1）、`redeemed_count`、`expires_at`、`note`、`created_at`。 |
| `pro_access_tokens` | `id`（uuid） | `user_id`、`token_hash`（SHA-256 hex，唯一）、`created_at`、`last_used_at`、`revoked_at`；部分索引 `(user_id) where revoked_at is null`。 |

30 天周期语义（`redeem_pro_code`）：

- 首次兑换 / 过期后再兑换：`period_started_at = now()`，`period_ends_at = now() + N 天`，`active_until = period_ends_at`，并确保当前周期 `pro_usage` 行存在。
- 有效期内再次兑换：`period_ends_at`、`active_until` 同时顺延 N 天，`period_started_at` 不变（用量周期不重置）。
- 兑换码行 `select … for update` 加锁，`redeemed_count+1` 与 entitlement 变更同一事务；并发兑换只有一个成功。
- 过期/已用/不存在对外统一为 `400 pro_invalid_code`（避免枚举）；RPC 内部仍返回 `expired`/`already_used`/`invalid` 供日志诊断。

### 2.2 RPC（`security definer`、`search_path=public`、仅 `service_role` 可执行）

| RPC | 语义 |
| --- | --- |
| `get_pro_status(p_user uuid) returns jsonb` | 两个函数共用的状态读取。字段见 [§3.2](#32-pro-account)。无 entitlement：`active=false`、`plan='pro_monthly'`、默认 limits、usage=0、remaining=limits、时间为 `null`、`hasToken` 按实际令牌。有 entitlement 但已过期：`active=false`、时间为 `null`、usage 归零，plan 名称/价格/额度沿用 entitlement 的 plan（无对应 plan 行时回落 `pro_monthly` 默认值），`hasToken` 仍按实际令牌。 |
| `redeem_pro_code(p_user uuid, p_code text) returns jsonb` | 返回 `{ok:true,days,active_until,period_started_at,period_ends_at}` 或 `{ok:false,error:"invalid"|"expired"|"already_used"}`；`p_code` 会转大写并去空白；无 `pro_monthly` 时回落任一启用 plan，无任何 plan 则拒绝且不消耗码。 |
| `record_pro_usage(p_user uuid, p_period_started_at timestamptz, p_input bigint, p_output bigint, p_cached bigint, p_requests integer, p_month text) returns void` | 原子 upsert 累加 `pro_usage` 与 `pro_global_usage`；参数必须非负，`p_month` 必须 `YYYY-MM`，否则 `22023` 报错。 |
| `issue_pro_token(p_user uuid, p_token_hash text) returns jsonb` | 插入令牌哈希并只保留最新 10 个未撤销令牌（第 11 个起撤销最旧）；返回 `{ok,id,revoked}`。 |
| `authenticate_pro_token(p_token_hash text) returns jsonb` | 校验未撤销令牌并更新 `last_used_at`；返回 `{ok:true,userId}` 或 `{ok:false}`。 |
| `get_pro_global_status(p_month text) returns jsonb` | 读取本月全局用量；无行返回全 0；供 `pro-llm` 额度检查。 |

**关键实现细节（踩坑记录）**：`get_pro_status` 的 `periodStart` ISO **必须保留微秒**，与 `pro_usage.period_started_at` 主键值完全一致。实现初期把 ISO 截断到毫秒（`…35.167` vs 存储的 `…35.167063`），Edge 把 `periodStart` 原样回传 `record_pro_usage` 时就会**多插一条新周期行**，状态接口按 entitlement 周期读取时显示 0 用量。现 ISO 使用 `US`（微秒）格式，`activeUntilMs/periodStartMs/periodEndMs` 用 `floor(epoch*1000)`（与 JS `Date.parse` 截断一致、客户端首选 ms 字段）。`redeem_pro_code` 返回的时间同样使用微秒 ISO。后续改 SQL 时请保持这一不变量。

## 3. HTTP API

Base：`https://<project-ref>.supabase.co`。本仓库 `lib/account/public-config.json` 含公开的 URL 与 publishable key；项目 ref 与凭据见仓库外 `仓库外本地凭据文件（不入库）`（**不入库**）。

通用约定：

- 均带 CORS：`access-control-allow-origin: *`、`access-control-allow-methods: GET,POST,OPTIONS`、`access-control-allow-headers: authorization,apikey,content-type,x-client-info`；`cache-control: no-store`。`pro-llm` 额外 `access-control-expose-headers: x-lj-pro-input-remaining,x-lj-pro-output-remaining,x-lj-pro-requests-remaining,x-lj-pro-accounted`。
- `OPTIONS` → `204`。
- 错误统一格式：`{"error":{"message":"中文可读信息","type":"lijie_pro","code":"<code>"}}`；`message` 自包含、无堆栈/密钥/英文长细节。客户端按关键词改写中文提示，因此 401/403/429 的 `message` 含「Pro」「理阶 Pro」「本月 Pro 额度」等关键词。
- 两个函数都部署为 `--no-verify-jwt`（Supabase 网关不验 JWT，函数内自行校验），因为 `pro-llm` 用的是自定义 `ljpro_` 令牌而非 Supabase JWT；`pro-account` 仍严格校验 Supabase JWT。
- 路由用 `lastIndexOf("pro-llm")` / `lastIndexOf("pro-account")` 解析，兼容带 `/functions/v1/...` 前缀；`pro-llm` 兼容可选的 `/v1`（`…/pro-llm/v1/models` 与 `…/pro-llm/models` 均可）。

### 3.1 错误码总表

| HTTP | code | message | 触发 |
| --- | --- | --- | --- |
| 400 | `pro_invalid_code` | `兑换码无效或已被使用。` | 兑换码不存在/已用/过期/空 |
| 400 | `pro_invalid_request` | `Pro 请求格式无效，请检查后重试。` | `pro-account`：坏 JSON、未知 action、非对象 body；`pro-llm`：坏 JSON、缺/空/非法 `messages`、消息缺 `content` 等 |
| 401 | `pro_login_required` | `Pro 功能需要先登录账号。` | `pro-account` 缺失/非法/过期 Supabase JWT |
| 401 | `pro_token_invalid` | `Pro 凭证无效或已失效，请在「设置 → 理阶 Pro」重新获取。` | `pro-llm` 缺失/格式错误/未知/已撤销的 `ljpro_` 令牌，或把 Supabase JWT 当 Pro 令牌 |
| 403 | `pro_not_active` | `理阶 Pro 尚未开通或已到期。`（`pro-account` issue_token）<br>`理阶 Pro 尚未开通或已到期，请在「设置 → 理阶 Pro」续费或切回免费体验/自带 Key。`（`pro-llm`） | 无 entitlement 或 `active_until <= now()` |
| 404 | `pro_not_found` | `Pro 接口不存在。` | 未知路径 |
| 405 | `pro_method_not_allowed` | `不支持的请求方法。` | 方法不支持（`allow: GET, POST, OPTIONS`；在鉴权前判定） |
| 413 | `pro_request_too_large` | `Pro 请求内容过大。` / `Pro 请求内容过大，请缩短后重试。` | `pro-account` POST body > 16,384 字符；`pro-llm` body > `PRO_MAX_BODY_CHARS` |
| 413 | `pro_context_too_large` | `Pro 请求上下文过长，请新建会话或缩短内容后重试。` | 估算输入 token > `PRO_MAX_INPUT_TOKENS` |
| 429 | `pro_quota_exhausted` | `本月 Pro 额度已用完（输入/输出/请求达到上限），下个周期重置；可切回免费体验或自带 Key。` | 用户周期 input/output/requests 任一已达上限 |
| 429 | `pro_global_quota_exhausted` | `本月 Pro 服务总额度已用完，请下月再试或切回免费体验/自带 Key。` | 全局月 input/output/requests 任一已达上限 |
| 429 | `pro_upstream_busy` | `Pro 上游模型当前繁忙，请稍后重试。` | 上游返回 429 |
| 502 | `pro_upstream_error` | `Pro 上游模型请求失败（<status>）。<截断摘要>` 或 `Pro 上游模型请求失败，请稍后重试。` | 上游其他非 2xx / 连接失败 / 空响应 |
| 503 | `pro_service_not_configured` | `Pro 服务尚未配置，请稍后重试或使用免费体验/自带 Key。` | 缺 `PRO_LLM_API_KEY` 或服务端 env 缺失 |
| 503 | `pro_service_unavailable` | `Pro 服务暂时不可用，请稍后重试或使用免费体验/自带 Key。` | 数据库/鉴权服务临时不可达 |
| 504 | `pro_upstream_timeout` | `Pro 上游模型响应超时，请稍后重试。` | 上游连接/读取超过 `PRO_UPSTREAM_TIMEOUT_MS` |
| 500 | `pro_internal_error` | `Pro 服务暂时不可用，请稍后重试。` | 未预期异常（仅 `pro-account`） |

> 契约只固定了部分 code；`pro_invalid_request`、`pro_method_not_allowed`、`pro_not_found`、`pro_request_too_large`、`pro_upstream_error`、`pro_upstream_timeout`、`pro_service_unavailable`、`pro_internal_error` 为实现补充（均为中文自包含 message、`type=lijie_pro`）。

### 3.2 `pro-account`

Base URL：`https://<project-ref>.supabase.co/functions/v1/pro-account`

认证：`Authorization: Bearer <Supabase access token>`（JWT）。函数内 `GET {SUPABASE_URL}/auth/v1/user`（`apikey: SUPABASE_ANON_KEY`、`Authorization: Bearer <用户 JWT>`），仅取 `id`；缺失/无效/过期 → 401 `pro_login_required`。`apikey` 也可由客户端带上（Supabase 网关要求），函数不依赖它做认证。

**GET**（`/pro-account` 或 `/pro-account/status`）→ 200，字段齐全（inactive 也返回 plan 默认 limits）：

```json
{
  "active": true,
  "plan": "pro_monthly",
  "planName": "理阶 Pro（月）",
  "priceCny": 29.0,
  "activeUntil": "2027-02-27T15:48:35.167063+00:00",
  "activeUntilMs": 1803743315167,
  "periodStart": "2026-12-29T15:48:35.167063+00:00",
  "periodStartMs": 1798559315167,
  "periodEnd": "2027-02-27T15:48:35.167063+00:00",
  "periodEndMs": 1803743315167,
  "limits": { "inputTokens": 2000000, "outputTokens": 300000, "requests": 1500 },
  "usage": { "inputTokens": 783, "outputTokens": 1749, "cachedTokens": 256, "requests": 3 },
  "remaining": { "inputTokens": 1999217, "outputTokens": 298251, "requests": 1497 },
  "hasToken": true
}
```

- 时间为 ISO（UTC，6 位微秒）与 epoch ms 两种；**客户端首选 ms 字段**（`activeUntilMs`/`periodStartMs`/`periodEndMs`）。`*Ms` 用向下取整，与 JS `Date.parse` 的毫秒截断一致。
- `active` 仅当有 entitlement 且 `active_until > now()`；`remaining = max(0, limit - used)`；`hasToken` = 存在未撤销 `pro_access_tokens`（与是否 active 无关）。
- 无 entitlement：`active=false`、`plan="pro_monthly"`、`planName`/价格/limits 取 `pro_monthly`，`usage=0`、`remaining=limits`、`hasToken=false`、所有时间为 `null`。
- 已过期 entitlement：`active=false`、时间为 `null`、`usage=0`、`remaining=limits`；`plan`/名称/价格/额度沿用其 entitlement 的 plan（无对应行则回落 `pro_monthly` 默认值）。

**POST**（`/pro-account`）：body 上限 16,384 字符；JSON `{"action":"redeem","code":"LJPRO-XXXX-XXXX-XXXX"}` 或 `{"action":"issue_token"}`。

- `redeem`：成功 → 200，返回**全部状态字段（签发后重新读取）** + `"issuedToken":"ljpro_…"` + `"message":"已开通理阶 Pro。"`；`hasToken=true`、`active=true`。码无效/已用/过期 → 400 `pro_invalid_code`。
  - 实现顺序：`redeem_pro_code` 成功后签发新令牌（旧令牌不撤销）；再重读状态。若兑换成功但签发失败，返回 500 并记录日志（码已消耗，客户端可重试 `issue_token`）；若签发成功但状态重读失败，仍返回 200 + `issuedToken` + 兑换回执降级状态（`active=true, hasToken=true`），避免「码已用却拿不到凭证」。
- `issue_token`：active → 200，状态字段 + 新 `issuedToken` + `"message":"已获取 Pro 凭证。"`；旧令牌全部保留（多设备，最多 10 个未撤销，超额自动撤销最旧）；非 active → 403 `pro_not_active`。
- 未知 `action` / 坏 JSON / 非对象 body → 400 `pro_invalid_request`；不支持的动词 → 405。
- 函数内不记录令牌/验证码/邮箱；仅记录用户假名哈希、兑换结果类别、`active_until`、`hasToken`。

### 3.3 `pro-llm`

Base URL：`https://<project-ref>.supabase.co/functions/v1/pro-llm/v1`

- 健康检查（无鉴权）：`GET /functions/v1/pro-llm`（或 `…/pro-llm/v1`）→ 200 `{"ok":true,"service":"lijie-pro-llm","model":"deepseek-v4-pro"}`；不暴露 Key/额度等。
- 认证：`Authorization: Bearer ljpro_<64 位小写 hex>`；格式不符直接 401（不查库）；SHA-256 后调用 `authenticate_pro_token`（未撤销 + 更新 `last_used_at`）；失败 401 `pro_token_invalid`。
- 授权：`get_pro_status` → `active=false` → 403 `pro_not_active`。
- 额度检查（**发送上游前**；在解析请求体之前）：用户 `usage.input/output/requests` 任一 `>= limits` → 429 `pro_quota_exhausted`；再读本月（北京时间）全局用量，`>=` 对应 env 上限 → 429 `pro_global_quota_exhausted`。响应带 `x-lj-pro-*-remaining`（基于本次请求前状态）。
- `PRO_LLM_API_KEY` 未配置 → 503 `pro_service_not_configured`（在 active 检查之后、额度检查之前；不调用上游、不记账）。

#### GET `/models`（需有效 Pro 令牌且 active）

```json
{
  "object": "list",
  "data": [
    {
      "id": "deepseek-v4-pro",
      "object": "model",
      "created": 1798502400,
      "owned_by": "lijie",
      "name": "理阶 Pro",
      "context_window": 131072,
      "max_tokens": 16384
    }
  ]
}
```

- **注意**：`context_window` / `max_tokens` 返回**实际生效上限**（`PRO_MAX_INPUT_TOKENS=131072`、`PRO_MAX_OUTPUT_TOKENS=16384`），不是契约示例里的 `1000000` / 上游原生 1M 窗口——这样客户端按该值组织上下文不会必然吃 413；`id` 仍为 `deepseek-v4-pro`（= `PRO_LLM_UPSTREAM_MODEL`），`name`「理阶 Pro」、`owned_by`「lijie」、`created` 固定值不变。（lead 已确认该差异。）
- `/models` 只校验令牌 + active，不检查额度（额度耗尽时测试连接仍 200，真正对话返回 429）；返回 `x-lj-pro-*-remaining` 头。

#### POST `/chat/completions`

1. 读取 body：`content-length` 预检（> `4*MAX_BODY_CHARS+4096` 直接 413）→ `req.text()`；字符数 > `PRO_MAX_BODY_CHARS`（默认 1,200,000）→ 413 `pro_request_too_large`。
2. JSON 解析；`messages` 必须为非空数组；每条消息为对象且 `role ∈ {system,user,assistant,tool,developer}`；`content` 为字符串或 `{type:string,…}` 数组；仅 `assistant` 允许 `content` 为空/null（如带 `tool_calls` 的历史）；`tool_calls` 若存在须为数组。否则 400 `pro_invalid_request`。
3. 估算输入 token（CJK/非 ASCII ≈ 1 token/字，ASCII ≈ 1/4 token；每条消息 +8，起始 +16；`tool_calls` JSON 也计入；转发 `tools` 时其 JSON 计入）；> `PRO_MAX_INPUT_TOKENS` → 413 `pro_context_too_large`。估算偏保守：实测 chat1 估算 462 vs 上游 358（≈+29%），chat2 估算 463 vs 353。
4. 强制 `model = PRO_LLM_UPSTREAM_MODEL`（忽略客户端 `model`）；`stream` 取客户端（默认 false）；`max_tokens` 取客户端（仅 `max_tokens`；不读 `max_completion_tokens`）并夹到 `[1, PRO_MAX_OUTPUT_TOKENS]`，缺省即设为上限（**避免思考模式走上游默认 64K**）。`
5. 白名单转发：`messages, stream, max_tokens, tools, tool_choice, temperature, top_p, stop, response_format, thinking, reasoning_effort`（`null` 不转发；空 `tools` 数组删除）；**忽略其余字段**（`presence_penalty`/`frequency_penalty` 在当前 DeepSeek API 已弃用，不转发）。`stream=true` 时服务端强制 `stream_options={include_usage:true}`。客户端未给 `thinking`/`reasoning_effort` 时，服务端补 `reasoning_effort=PRO_LLM_REASONING_EFFORT`（默认 `high`）。
6. 设置 `user_id = "lj_" + sha256(user_id).slice(0,24)`（DeepSeek 2026-12 文档字段名为 `user_id`，用于 KV cache 隔离）。
7. `POST {PRO_LLM_UPSTREAM_BASE_URL}/chat/completions`，`Authorization: Bearer PRO_LLM_API_KEY`；整体超时 `PRO_UPSTREAM_TIMEOUT_MS`（默认 180s，AbortController 覆盖整个流）。
8. 响应：
   - **非流式**：读完上游文本 → 解析 `usage` 与 `choices[].message` → `await` 记账 → 原样返回上游 body（`content-type` 沿用上游，`x-lj-pro-accounted: ok|failed` 供诊断）。上游 body 读取超时 → 504（不记账）。
   - **流式**：`ReadableStream` 逐块 `enqueue` 上游字节（**不整段缓冲**），同时增量解析 `data:` 行：取最后一个非空 `usage`，累计 `delta.content`、`delta.reasoning_content`、`delta.tool_calls[].function.arguments` 用于估算。流正常结束：**先 `await` 记账，再关闭响应流**（客户端收到 `[DONE]` 后响应关闭会等记账完成；实测 500ms 内可查 DB）。客户端中断：`cancel()` 中止上游并按已累计内容估算（至少输入估算），`requests=1`；上游中途超时/断流：按已累计内容估算，`requests=1`，流以错误结束。记账失败只 `console.error`（`[pro-llm] ACCOUNTING_FAILED`），**不改变**已成功的响应；重试 1 次（共 2 次，每次 6s 超时）。
9. 失败映射：上游 429 → 429 `pro_upstream_busy`；其他非 2xx → 502 `pro_upstream_error`（message 含上游状态与截断摘要：解析 `error.message`、压缩空白、脱敏 key/Bearer、截断 200 字符；**注意**上游 400 也按契约映射为 502）；连接失败 → 502；超时 → 504。
10. 响应头：`x-lj-pro-input-remaining` / `x-lj-pro-output-remaining` / `x-lj-pro-requests-remaining`（基于本次请求前状态；401 无状态时无此头；403/429 带）。另 `pro-llm` 健康检查不返回这些头。

**usage 采集与记账口径**

- 上游字段（DeepSeek 2026-12 文档确认）：`prompt_tokens`（= `prompt_cache_hit_tokens + prompt_cache_miss_tokens`）、`completion_tokens`、`total_tokens`、`prompt_cache_hit_tokens`、`prompt_cache_miss_tokens`、`prompt_tokens_details.cached_tokens`（= hit）、`completion_tokens_details.reasoning_tokens`（已含在 `completion_tokens` 内）；`stream_options.include_usage=true` 时每个 chunk 带 `usage`（除最后一个外为 `null`），最后一个内容块附带完整 usage；`[DONE]` 前无单独 usage-only 块。
- 入库：`p_input = prompt_tokens`（缺失用估算）、`p_output = completion_tokens`（缺失用估算：content+reasoning+tool args 字符估算）、`p_cached = prompt_cache_hit_tokens`（回退 `prompt_tokens_details.cached_tokens`，再缺省 0）、`p_requests = 1`、`p_month = 北京时间 YYYY-MM`、`p_period_started_at = status.periodStart`（微秒精度）。
- 无 usage / 缺失字段：用估算补齐（`source`: `upstream` / `mixed` / `estimate`）；日志 `[pro-llm] usage recorded {user,stream,outcome,source,promptTokens,completionTokens,cachedTokens,cacheMissTokens,reasoningTokens,requests,month,ok}`（不含正文/密钥）。
- **请求计数规则**：

| 场景 | 是否记账 | requests |
| --- | --- | --- |
| 上游 200，流正常结束 / 非流式读取成功 | 是（精确 usage 优先，缺失估算） | +1 |
| 客户端中断（已收到 200 流） | 是（按已累计内容估算，至少输入） | +1 |
| 上游 200 流中途超时/断流 | 是（估算） | +1 |
| 上游非 2xx（含 429）、连接失败、首包前超时 | 否 | 0 |
| 鉴权失败 / 未开通 / 额度 429 / 400 / 413 / 405 | 否 | 0 |
| 非流式：上游 200 但读取 body 超时/失败 | 否（返回 504/502） | 0 |

- 已知边界：额度检查是「当前用量 >= 上限」而非预扣；并发请求可能让周期/全局用量小幅超过上限（每个在途请求结束才入账）。对内部内测可接受；公开运营前建议加预扣/在途限额或单用户并发限制。
- 不保存对话正文；不记录 `messages`、响应内容或工具定义；日志只有用户假名哈希、usage 数字、状态码与错误类别。

## 4. 额度与价格假设（待实测校准）

初始 `pro_monthly`（`pro_plans`，可直接 `update`）：

| 项 | 值 |
| --- | --- |
| 名称 | 理阶 Pro（月） |
| 输入 token / 30 天 | 2,000,000（`input_tokens` 含缓存命中） |
| 输出 token / 30 天 | 300,000（含思考 `reasoning_tokens`） |
| 请求数 / 30 天 | 1,500 |
| 价格（展示用，未收款） | ¥29.00 |
| 周期 | 30 天滚动（兑换日/续期日对齐） |

全局月预算（Secrets，默认值；北京时间自然月）：input 20,000,000 / output 3,000,000 / requests 5,000。单请求硬上限：输入估算 131,072 token、输出 16,384 token、body 1,200,000 字符、上游超时 180s。

**初步成本/额度观察（仅 3 次真实样本，样本量很小）**

- 一次「教学约定 system + 简短知识点问题」的真实请求：prompt 358、completion 927（其中 reasoning 840，占 90.6%）、缓存命中 0。相同 system 前缀的第二次：prompt 353、completion 814、缓存命中 256（命中率 72.5%）。
- 按该样本推算：输出额度 300,000 / 927 ≈ **323 次**此类回合先触顶；请求数 1500、输入额度 2M 远未先用完（输入约 358×323≈11.6 万）。**输出/推理 token 是主要成本与限制项**；若用户多为短回合（如 completion 200–300），则请求上限与输入额度才可能成为约束。
- 全局预算 3,000,000 输出 ÷ 300,000 ≈ **10 个满额用户**；请求 5000 ÷ 1500 ≈ 3.3 个满请求用户。当前全局预算只适合**内测**（数人~十人量级），公开前需按真实用户用量与 DeepSeek 账单校准并上调。
- 缓存命中价通常低于未命中；核算成本时建议把 `cached_tokens` 与 `input - cached` 分开，用 DeepSeek 当期价目（输入未命中/命中、输出、是否含推理）估算；具体单价以 DeepSeek 官方价目与账单为准（本实现不内置价格计算）。
- 初始 29 元/月与 2M/300K/1500 是**假设值**；校准建议：收集 1–2 周真实学习会话的 p50/p95（prompt、cache hit、completion、reasoning、请求数/回合），按「输出成本 + 缓存后输入成本 + 毛利」重算额度与价格；改 `pro_plans` 即可即时生效（新周期/续期用户按新值），全局预算改 Secrets。

## 5. 部署与运维

### 5.1 前置与现状

- 项目：`<project-ref>`（与账号云同步同一个 Supabase 项目；公开 URL/publishable key 在 `lib/account/public-config.json`）。
- 项目凭据（PAT、ref）在仓库外 `仓库外本地凭据文件（不入库）`；DeepSeek Key 在 `发布者本机已有的 DeepSeek Key 凭据` 的 `DEEPSEEK_API_KEY`。**不要把任何 Key/PAT/`secrets.env` 写入仓库或打印到日志。**
- 本地工具：`npx --yes supabase@latest`（本次 3.8.0；`functions deploy` 使用 `--remote=<ref>`、`--workdir`、`--use-api`、`--yes`，无需 Docker，也无需 `supabase/config.toml`）。SQL 用 Management API `POST https://api.supabase.com/v1/projects/<ref>/database/query`（PAT 放 `Authorization` 头）或 SQL Editor。

### 5.2 应用 SQL（幂等）

1. 在 SQL Editor 粘贴 `supabase/pro-proxy.sql` 全文执行；或用 Management API 按语句执行（脚本可参考仓库外 `pro-admin.mjs`，不含凭据）。
2. 脚本内容：6 表（`create table if not exists`）、RLS 开启、`revoke/grant`、6 个 `create or replace function`、`insert pro_plans … on conflict do nothing`、注释、`notify pgrst, 'reload schema'`。
3. 可重复执行；不 drop 表、不 delete 数据、不覆盖已校准的 `pro_plans` 行（改额度请 `update pro_plans`）。本次在已有真实数据时完整重跑验证通过（见 §6）。
4. 校验 SQL（示例）：

```sql
select c.relname, c.relrowsecurity,
       has_table_privilege('anon', c.oid, 'SELECT') as anon_select,
       has_table_privilege('authenticated', c.oid, 'SELECT') as auth_select,
       has_table_privilege('service_role', c.oid, 'SELECT') as svc_select
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind = 'r' and c.relname like 'pro\_%'
 order by 1;
-- 期望：6 行 relrowsecurity=true；anon/auth=false；service_role=true

select proname, prosecdef, proconfig from pg_proc
 where pronamespace = 'public'::regnamespace and proname in
   ('get_pro_status','redeem_pro_code','record_pro_usage','issue_pro_token','authenticate_pro_token','get_pro_global_status');
-- 期望：均 prosecdef=true，proconfig 含 search_path=public；execute 仅 service_role

select plan, name, input_limit, output_limit, request_limit, price_cny, active from public.pro_plans;
```

### 5.3 Secrets

**保持不动（现有）**：`FREE_LLM_UPSTREAM_BASE_URL`、`FREE_LLM_API_KEY`、`FREE_LLM_MODEL`、`FREE_LLM_DEVICE_LIMIT`、`FREE_LLM_IP_LIMIT`、`FREE_LLM_GLOBAL_LIMIT`、`FREE_LLM_HASH_SALT`，以及 Supabase 默认/自动注入的 `SUPABASE_URL`、`SUPABASE_ANON_KEY`、`SUPABASE_SERVICE_ROLE_KEY`、`SUPABASE_PUBLISHABLE_KEYS`、`SUPABASE_SECRET_KEYS`、`SUPABASE_DB_URL`、`SUPABASE_JWKS`。

**本次新增**：`PRO_LLM_API_KEY` = `发布者本机已有的 DeepSeek Key 凭据` 的 `DEEPSEEK_API_KEY`（只读、仅写入 Secret；未打印、未入库、未写入日志/临时文件）。

**可选（代码有默认值，本次未显式设置）**：

| Secret | 默认值 | 说明 |
| --- | --- | --- |
| `PRO_LLM_UPSTREAM_BASE_URL` | `https://api.deepseek.com` | 上游 OpenAI 兼容 base |
| `PRO_LLM_UPSTREAM_MODEL` | `deepseek-v4-pro` | 强制上游模型，也是 `/models` 的 id |
| `PRO_LLM_REASONING_EFFORT` | `high` | 客户端未传 `thinking`/`reasoning_effort` 时的默认思考强度 |
| `PRO_MAX_INPUT_TOKENS` | `131072` | 单请求估算输入上限（超限 413）与 `/models.context_window` |
| `PRO_MAX_OUTPUT_TOKENS` | `16384` | 输出上限（`max_tokens` 夹值/缺省）与 `/models.max_tokens` |
| `PRO_MAX_BODY_CHARS` | `1200000` | 单请求 body 字符上限（超限 413） |
| `PRO_GLOBAL_MONTHLY_INPUT_TOKENS` | `20000000` | 全局月输入上限 |
| `PRO_GLOBAL_MONTHLY_OUTPUT_TOKENS` | `3000000` | 全局月输出上限 |
| `PRO_GLOBAL_MONTHLY_REQUESTS` | `5000` | 全局月请求上限 |
| `PRO_UPSTREAM_TIMEOUT_MS` | `180000` | 上游整体超时（流式含整个生成过程） |

设置方式（二选一，均不要把值放命令行参数）：

- Management API `POST /v1/projects/<ref>/secrets`，body 只含要 upsert 的 `{name,value}`（本次做法：脚本从仓库外本地凭据文件读入内存后直接 POST，不落临时文件；不 delete/覆盖其他名字）。
- CLI：`supabase secrets set --env-file <临时 env 文件>`（文件仅含 `PRO_LLM_API_KEY=…`，用完即删；不要把 `secrets.env` 这类含 Key 的文件提交仓库）。

> 更新 Secrets 后如函数实例未立即刷新，可重新部署对应函数或等待实例轮换；本次先设 Secret 再部署 `pro-llm`。**绝不要**在未确认的情况下运行会清空 Secrets 的操作（如 `secrets unset` 全量、重置项目）。

### 5.4 部署函数

```powershell
# PAT 从仓库外凭据文件读入环境变量（不要放命令行；不要打印）
$env:SUPABASE_ACCESS_TOKEN = "<从 secrets.local.json 读取>"
$ref = "<project-ref>"

npx --yes supabase@latest functions deploy pro-account --workdir <repo-root> --remote=$ref --no-verify-jwt --use-api --yes
npx --yes supabase@latest functions deploy pro-llm     --workdir <repo-root> --remote=$ref --no-verify-jwt --use-api --yes
```

- 只部署指定函数（不要省略函数名，避免误部署/误删 `free-llm`；**不要**加 `--prune`）。
- 部署后核对：Management API `GET /v1/projects/<ref>/functions` → `pro-account`/`pro-llm` 为 `ACTIVE`、`verify_jwt=false`；记录版本（本次 `pro-account` version 2、`pro-llm` version 1）。
- `--no-verify-jwt` 是**必需**的（`pro-llm` 用自定义令牌；`pro-account` 在函数内校验）。
- 文件无外部 import（只用 Deno 内置 + Web Crypto + fetch），无需 import map；不需要 `supabase/config.toml`。
- **free-llm 注意**：本次只部署上述两函数，未改 `supabase/functions/free-llm/index.ts`、未改任何 `FREE_LLM_*`。Management API 的 `version` 计数器在新增函数后显示 free-llm 3→4，但 `updated_at` 与 `entrypoint_path`（`…_675c50ac…_3`）均未变，健康检查 200、模型仍 `glm-4.5-flash`，属平台计数展示，不是代码变更；排查时以 `updated_at`/entrypoint/行为为准。部署前请先确认 `free-llm` 健康与模型列表，部署后再核对一次。

健康检查：

```powershell
curl.exe -s https://<project-ref>.supabase.co/functions/v1/free-llm      # {"ok":true,"service":"learnharness-free-llm","model":"glm-4.5-flash"}
curl.exe -s https://<project-ref>.supabase.co/functions/v1/pro-llm       # {"ok":true,"service":"lijie-pro-llm","model":"deepseek-v4-pro"}
curl.exe -s -i https://<project-ref>.supabase.co/functions/v1/pro-account # 无 JWT → 401 pro_login_required
```

### 5.5 兑换码与测试账号（仓库外产物）

- 兑换码：`LJPRO-` + 3 组 4 位（字母表 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`，去掉 I/O/0/1），60 bit 随机；本次生成 12 个单次、90 天有效（`expires_at = 生成时刻 + 90 天`，note 标明内测），插入 `pro_redemption_codes`，写入仓库外的本地兑换码文件。**兑换码与测试账号凭据都不进仓库。**
- 交接时状态（2026-12-29 23:58 北京时间）：发放码 12 个；Android 端用 **#12**（`LJPRO-****-****-****`）完成 B 账号 Android 兑换 UI 验证；**#01–#11 共 11 个未使用**。测试账号 A 由 2 个**内部测试码**开通并顺延到 60 天（测试码不在发放文件；已从 DB 删除，entitlement 保留）。`pro_redemption_codes` 中 `note like '理阶 Pro 内测月卡%'` 的 12 行保留。
- 测试账号：项目开启 `mailer_autoconfirm=true` 且允许注册，本次通过 `POST /auth/v1/signup`（邮箱+强随机密码）创建 auto-confirm 账号 A（主，用于冒烟/真实请求）与 B（初始未开通，用于 401/403/无效令牌；后用于 Android 兑换 E2E）。凭据与状态快照写入 `PRO-TEST-ACCOUNT.local.txt`（**含密码，仅本地**）。
  - 说明：原计划用 Supabase Auth Admin API 创建 auto-confirm 用户，但可用 PAT 调 Management API `/api-keys` 返回 403，拿不到 service_role 明文；项目已开启自动确认注册，故用公开 signup 接口达到等效结果（自动确认、邮箱+密码可登录），并在 `PRO-TEST-ACCOUNT.local.txt` 记录。若需管理员级清理/改密，可用 Dashboard 或 SQL（如 `delete from auth.users where id = '…'`，级联清理）。
- 临时测试账号 C（token 上限验证）已在 finally 中删除（`auth.users` 0 行残留；token 先清理）。临时 `pro_test_tiny` 计划已删除；`pro_plans` 仅剩 `pro_monthly`。

### 5.6 运维操作

- **改额度/价格**：`update public.pro_plans set input_limit=…, output_limit=…, request_limit=…, price_cny=… where plan='pro_monthly';`（即时生效；`get_pro_status` 每次读取 plan 行）。改全局预算：更新对应 `PRO_*` Secret（必要时重部署函数）。
- **停用/退款/撤销**：`update pro_entitlements set active_until=now(), period_ends_at=least(period_ends_at, now()) where user_id=…;` 立即失效（`/models`、chat 403）；撤销令牌：`update pro_access_tokens set revoked_at=now() where user_id=… and revoked_at is null;`。不删除 usage 行以保留审计。
- **删除用户**：Dashboard → Authentication → Users 删除（`pro_*` 表均 `on delete cascade`）；或 SQL 删除 `auth.users`（级联）。
- **发新码**：`insert into pro_redemption_codes(code, plan_days, max_redemptions, expires_at, note) values ('LJPRO-…', 30, 1, now() + interval '90 days', '…');`（`code` 必须大写无空白）。
- **核对用量**：

```sql
select user_id, period_started_at, input_tokens, output_tokens, cached_tokens, requests, updated_at
  from public.pro_usage order by updated_at desc limit 20;
select * from public.pro_global_usage order by month desc limit 6;
select count(*) filter (where revoked_at is null) as active, count(*) as total
  from public.pro_access_tokens where user_id = '<uuid>';
```

- **日志**：Supabase → Edge Functions → `pro-llm`/`pro-account` Logs。检索 `[pro-llm] usage recorded`（每次记账成功，含 user 假名/usage/source/outcome）、`[pro-llm] ACCOUNTING_FAILED`（记账两次均失败，响应仍成功；需人工补账/排查）、`[pro-llm] stream interrupted`、`[pro-llm] upstream non-2xx`；`pro-account` 的 `redeem ok/rejected`、`issue_token ok`。日志不含正文与密钥。**建议**为 `ACCOUNTING_FAILED` 配提醒；若发生，可用日志里的 usage 数字人工 `select public.record_pro_usage(...)` 补记（RPC 仅 service role 可执行，SQL Editor 以 postgres 执行）。
- **监控/告警**：定期查 `pro_global_usage` 与 DeepSeek 后台余额/用量；全局预算只是软保护（每请求结束才入账，可能有并发超调）。发布者应在 DeepSeek 控制台设置预算/告警并监控账单。
- **轮换**：轮换 DeepSeek Key → 更新 `PRO_LLM_API_KEY`（并视情况重部署 `pro-llm`）；旧 Key 立刻在 DeepSeek 作废。轮换 Supabase PAT 不影响已部署函数。

## 6. 实测记录（2026-12-29，真实执行，非 mock）

环境：Supabase 项目 `<project-ref>`；函数 `pro-account` version 2、`pro-llm` version 1（均 `ACTIVE`、`verify_jwt=false`）；`free-llm` 原 v3 bundle（`updated_at` 未变、entrypoint `…_3`、health 200、`glm-4.5-flash`）显示 version 4；Secrets 15 个：14 个原有（含 7 个 `FREE_LLM_*`）+ `PRO_LLM_API_KEY`。`pro-proxy.sql` 全量执行成功（58 条语句），随后在已有真实数据上再次完整重跑成功（幂等；详见下方「幂等重跑」）。冒烟脚本与结果在仓库外：`pro-admin.mjs`、`pro-setup.mjs`、`pro-smoke.mjs`、`pro-smoke-final.mjs`、`pro-backend-smoke.json`（不含密钥/明文 token/密码；已扫描：无长 `ljpro_`、无 JWT、无密码、无 Key）。

**冒烟结果：112/112 项检查通过，0 失败**（`pro-backend-smoke.json.summary`）。分类：pre 33、redeem 18、real 11、final 50。

- **pre（33）**：free-llm/pro-llm 健康；两函数 `verify_jwt=false`；Secret 名称；12 个发放码存在；A/B 密码登录；无 JWT/乱码 JWT/伪 JWT → 401 `pro_login_required`（含 CORS `*`、`no-store`）；A 未开通 GET 完整默认值（plan/planName/priceCny/limits/usage=0/remaining=limits/hasToken=false/时间为 null）；B issue_token → 403；B 人工令牌 → `/models` 403、chat 403；`/models` 无令牌/坏格式/未知令牌/用 JWT 当 Pro 令牌 → 401；DELETE/PUT pro-account、POST models、GET chat → 405；未知 action、坏 JSON → 400；redeem 缺 code → 400 `pro_invalid_code`；OPTIONS 204（allow-headers/methods）；未知路径 404；B `hasToken=true`（人工令牌）证明 hasToken 与 active 独立。
- **redeem（18）**：无效码 400；内部测试码 1 → 200（`active=true`、`hasToken=true`、`issuedToken=ljpro_…`、message「已开通理阶 Pro。」、30 天后到期、usage=0）；同码再用 400；内部测试码 2 → 续期 30 天（`activeUntilMs` 与 `periodEndMs` 各 +30 天、`periodStartMs` 不变）；旧令牌仍 200；issue_token → 200（新令牌 + message「已获取 Pro 凭证。」）；token2/token3 均有效；GET 状态 active；`/models` 形状（`deepseek-v4-pro`、`理阶 Pro`、`lijie`、`context_window=131072`、`max_tokens=16384`、`created=1798502400`）与 remaining 头；DB：entitlement plan=`pro_monthly`、usage 行创建、测试码 `redeemed_count=1`/`max_redemptions=1`/`plan_days=30`。
- **real / final**：3 次真实 `deepseek-v4-pro` 请求（见下表），全部 SSE 200、`finish_reason=stop` 或客户端中断、chunk 回显 `model=deepseek-v4-pro`；usage 精确入账（chat1/chat2）、客户端中断估算入账（chat3）；`pro_usage` 单行与 entitlement period 微秒一致；GET 状态与 DB 一致；错误路径 400/413 不记账；用户 429（临时 `pro_test_tiny` 1/1/1，`remaining=0` 头）与全局 429（临时顶满全局行，按增量还原）均正确且不记账、事后恢复；token 上限（临时账号 C 连发 12 → active=10/total=12，最旧 401、最新因未开通 403）；A `last_used_at` 已更新；内部测试码删除；12 个发放码保留（1 个被 lead 使用、11 未用）；`pro_plans` 仅 `pro_monthly`；free-llm 与 Secrets 末次复核通过。**未观察到 `ACCOUNTING_FAILED` 迹象**（函数日志接口无权限，见 §7）：修复后 chat3 中断在 500ms 内查到增量；chat2 的 DB 差值在入账后核对一致；chat1 的入账先受 periodStart bug 影响，合并到正确周期行后核对一致。

**真实 `deepseek-v4-pro` 样本**（`stream=true`；system+user；服务端默认 `max_tokens=16384`、`reasoning_effort=high`（chat3 显式 `none`）；`user_id=lj_<hash>`）：

| 请求 | 说明 | prompt | cache hit | cache miss | completion | reasoning | requests | 耗时/首字 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| chat1 | 教学约定 system（约 400 字）+ 光合作用问题；**首次** `cached=0` | 358 | 0 | 358 | 927 | 840 | 1 | 首 reasoning 1960ms；首 content 18199ms；总 19.3s；416 chunks；reasoning 1532 字符 / content 172 字符 |
| chat2 | **相同 system 前缀** + 不同 user 问题；命中缓存 | 353 | 256 | 97 | 814 | 未知 | 1 | SSE 样本未落盘；数字由 DB 差值还原（见下） |
| chat3（中断） | `reasoning_effort=none`、`max_tokens=512`、客户端 `model` 故意传错；收到首个 content delta 后 1897ms 断开 | 72（=服务端估算） | 0 | 72（估算） | 8（估算） | 0 | 1 | 2 chunks/592 bytes；服务端按已解析内容估算；chunk 回显 `deepseek-v4-pro` 证明 model 被强制 |

- chat1 原始 usage：`{"prompt_tokens":358,"completion_tokens":927,"total_tokens":1285,"prompt_tokens_details":{"cached_tokens":0},"completion_tokens_details":{"reasoning_tokens":840,"safety_tokens":0},"prompt_cache_hit_tokens":0,"prompt_cache_miss_tokens":358}`；入账增量 user/global 均 `+358/+927/cached 0/requests +1`，与 usage 精确相等。
- chat2：chat1 后 DB `358/927/0/1` → chat2 后 `711/1741/256/2`，差值 `+353/+814/+256/+1`，`cache_miss=353-256=97`，cache hit=256（72.5%）。**说明**：chat2 的真实 SSE 响应已成功返回并入账，但冒烟脚本在保存 sample 前因变量作用域 bug 抛错，样本未落盘；以上由 DB 差值还原（`pro-backend-smoke.json.real.samples.chat2.source="db-delta-inferred"`）。该 bug 只影响测试脚本，不影响函数。
- chat3：中断后 500ms 内查到 user/global 各 `+72 input/+8 output/cached 0/requests +1`；`promptEstimate=72` 与入账 input 完全一致 → 估算路径；`contentChars` 客户端看到 1 字符，服务端已读到的 delta 更多故 output 估算 8（估算只用于中断/缺 usage 兜底，非精确计费）；`x-lj-pro-remaining` 为请求前状态（1999289/298259/1498）。
- **聚合（A 周期，3 次请求）**：`input=783, output=1749, cached=256, requests=3`。**全局 2026-12 月**（23:58 快照，含 Android 端用 B 的 1 次真实请求 `1714/848/0/1`）：`input=2497, output=2597, cached=256, requests=4`；随后 Android 端继续用 B 做真实学习 E2E，全局行随真实使用继续增长（00:10 复查为 `6174/4354/1536/6`，以 DB 实时值为准）。A 状态：`active=true`、`plan=pro_monthly`、`period_start=2026-12-29T15:48:35.167063+00:00`、`active_until=2027-02-27T15:48:35.167063+00:00`（2 个测试码顺延 60 天）、`remaining=1999217/298251/1497`、7 个未撤销令牌（`hasToken=true`）；B：`active=true`、`active_until=2027-01-28T15:54:08.505604+00:00`、`usage=1714/848/0/1`（23:58 快照）、2 个未撤销令牌。
- **修复的真实 bug**：`periodStart` 毫秒截断（见 §2.2）。首轮 chat1 后出现两条行：`…35.167063`（entitlement 周期，0 用量）与 `…35.167`（毫秒截断，358/927/1），状态读旧行显示 0。修复 `get_pro_status`/`redeem_pro_code` 的 ISO 为微秒 + `floor` ms 后，用事务将错行合并进真实行并删除错行；此后 chat2/chat3 均入账到正确行。修复代码已同步到 `supabase/pro-proxy.sql` 并重新应用到 DB（无函数重部署需求，`pro-llm` 每次实时调用 RPC）。
- **free-llm 复核**：健康 200、`model=glm-4.5-flash`；模型列表另行确认正常；7 个 `FREE_LLM_*` 名称仍在；未改/未重部署 free-llm 源码。
- **测试清理**：2 个内部测试码删除（`redeemed_count=1` 的行）；`pro_test_tiny` 计划删除；A entitlement 恢复 `pro_monthly`；全局用量按增量还原（测试窗口内无并发丢失，最终 783/1749/256/3，随后 Android 端的 B 请求使其到 2497/2597/256/4）；临时账号 C 删除（`auth.users` 0 行、token 0 行）；B 的 token 与 entitlement 未被触碰。
- **幂等重跑**：见 §5.2；本次在真实数据存在时完整重跑 `pro-proxy.sql` 的 58 条语句，**58/58 全部成功**（日志 `仓库外运行日志`，末尾 `[58] ok`；无 FAIL）。重跑后数据不变：12 个兑换码、1 个 plan、2 个 entitlement、2 条 usage、1 条 global、9 个 token；`pro_plans` 仍为 2000000/300000/1500/29.00/active=true。

## 7. 已知限制与未验证项

**已知限制 / 设计取舍**

- 支付未接入：只有兑换码；没有订单、自动续费、退款、订阅状态；`priceCny` 仅展示。兑换码无管理后台/API（SQL 维护），无兑换频率限制（依赖 60 bit 随机熵 + 单次 + 90 天；公开大量发放前建议加限流/验证码/一次性链接）。
- 全局月预算是**软保护**：并发在途请求可能让用量小幅超过上限；单用户额度也是「发起前检查」而非预扣，短时间并发可超发。当前内测可接受，公开前需加在途预扣/每用户并发限制/更细的限流。
- 全局预算默认值只够内测（约 10 个满输出额度用户）；未按真实用户分布校准。
- 单上游 Key、无多 Key 轮换/故障转移；DeepSeek 故障/限流时 Pro 不可用。
- 每用户 10 个未撤销令牌上限；令牌无过期时间，泄漏后在被撤销前可用；撤销需 SQL/Dashboard（无管理员 API）。用户删除级联清理。
- `/models` 的 `context_window=131072` 是代理生效上限而非模型原生 1M；客户端若硬编码 1M 以 `context_window` 为准。
- `pro_plans` 修改即时生效，无版本/审计；`priceCny` 不参与结算。
- 记账失败时只写日志并重试 1 次；不会失败响应；若两次都失败需人工按日志补账（当前无自动对账任务）。非流式响应有 `x-lj-pro-accounted` 头；流式因响应头已发出只能看日志。
- 客户端中断的估算可能**低于**上游实际计费（尤其思考阶段已生成但未送达的 reasoning tokens）：按已累计 `reasoning_content/content` 字符估算，至少计入输入估算；请求数按 1 计。这是「防绕过 + 尽量准确」的折中。
- 非流式读取超时不记账（未交付响应）；流式中途失败/中断记 1 次估算；上游 200 后若上游统计与估算差异较大，以 usage 优先。
- `thinking`/`reasoning_effort` 来自客户端白名单；默认 `high` 可能让简单请求也消耗大量推理 token；可通过 `PRO_LLM_REASONING_EFFORT` 调整或客户端传 `reasoning_effort=none`/`thinking.disabled`（受上游支持约束）。
- Supabase Edge Function 的 CPU/墙钟/内存受套餐限制；长回合（高 reasoning、大输出）可能触及 `PRO_UPSTREAM_TIMEOUT_MS` 或平台上限；180s 为默认，需按套餐与真实回合调。
- 时长精度：ISO 6 位微秒、ms 向下取整；客户端应使用 `*Ms`。若未来有严格只接受 3 位小数的解析器，需改用 ms 截断存储方案（当前 Android/JS 均可解析微秒 ISO）。
- 日志保留受 Supabase 套餐限制；不保存正文，但上游会收到完整上下文（隐私说明需覆盖）。
- 无 IP/设备级限流（仅账号额度 + 全局）；无 CAPTCHA/Turnstile；签名/防重放未做（依赖 TLS + 令牌）。
- 无多语言错误文案（中文自包含；客户端按关键词改写）。
- 没有在桌面端接入 Pro（本任务范围仅后端 + 文档；桌面仓的 Pro UI/配置由其他任务负责，如需要）。

**未验证项（本次未真实执行）**

- 非流式 `stream=false` 的真实上游请求/usage 解析（代码路径已实现并审阅，但 3 次真实调用均为流式；`x-lj-pro-accounted` 也只在代码层）。
- 上游 429/5xx/400/超时/断流的真实故障场景（映射与脱敏逻辑在代码中；未用真实上游故障验证；429 上游分支未触发）。
- `tools`/`tool_choice` 的真实工具调用、`response_format`、多模态 content、`thinking` 对象、`reasoning_effort=low/max` 等其他参数组合。
- 接近 131,072 输入上限的真实长上下文、真实 16,384 输出上限的长回答、超大 body 的真实上游行为。
- 高并发/压测/多用户并发下的额度超调与记账原子性（仅验证单请求与简单批量；RPC 为原子 upsert，但没有并发压力测试）。
- Android/桌面端真实客户端 E2E（Android 端已在模拟器执行并记录于 Android 仓库 `docs/PRO_ANDROID.md` §6.2；本文件只覆盖后端 API 与 SQL；桌面端 E2E 未做）。
- 兑换码过期（真实 90 天后）、多次兑换（max_redemptions>1）、`plan_days` 非 30、`pro_plans` 多计划切换；随机码碰撞概率未实测（由唯一主键保证）。
- 管理员删除 `auth.users` 的 SQL 路径（临时账号 C 的删除已验证可行；真实用户删除建议走 Dashboard）。
- Supabase 平台对长流式请求的实际最大墙钟、冷启动时延对首字的影响（实测首 reasoning 1.96s 含冷启动/网络，未分离）。
- `ACCOUNTING_FAILED` 人工补账演练（未人为制造记账失败）。
- 直接读取 Supabase Edge Function 运行日志：现有 PAT 缺少 `analytics_logs_read` 权限（Management API `logs.all` 返回 403），因此 `[pro-llm] usage recorded` / `ACCOUNTING_FAILED` 等日志行只经代码审阅、未从平台日志接口核对；记账结果以 `pro_usage`/`pro_global_usage` 行差值与接口返回为准（实测 3 次请求均一致）。
- 实际计费/账单金额与 DeepSeek 价目核对（未做财务对账；样本仅供成本模型）。

## 8. 与契约 v1 的差异与补充

| 项 | 契约 v1 | 实现 | 原因/状态 |
| --- | --- | --- | --- |
| `/models` 的 `context_window` / `max_tokens` | 示例 `1000000` / `16384` | `131072` / `16384`（实际生效上限） | 避免客户端按 1M 塞上下文必吃 413；Android 端 2026-12-29 已确认。`id=deepseek-v4-pro`、`name=理阶 Pro`、`owned_by=lijie` 不变。 |
| 补充错误码 | 未定义 | `pro_invalid_request`、`pro_method_not_allowed`、`pro_not_found`、`pro_request_too_large`、`pro_upstream_error`、`pro_upstream_timeout`、`pro_service_unavailable`、`pro_internal_error` | HTTP/JSON 形状不变；`message` 中文自包含；401/403/429/413 与兑换码/未配置场景严格用契约 code。lead 已确认可接受。 |
| 额外 RPC | 契约允许内部辅助函数 | `issue_pro_token`、`authenticate_pro_token`、`get_pro_global_status` | 内部辅助，仅 service_role；未改 `redeem_pro_code`/`record_pro_usage` 签名。 |
| `GET pro-llm`（无 `/v1`）健康检查 | 未定义 | 200 `{ok:true,service:"lijie-pro-llm",model}`（无鉴权） | 参考 free-llm 健康检查，便于部署核对；不泄露 Key/额度。 |
| `GET /pro-account/status` | 仅 `GET /pro-account` | 额外接受 `/status` 别名 | 向后兼容的宽松路由。 |
| `messages` 校验 | “格式合法” | role ∈ {system,user,assistant,tool,developer}；content 字符串或 part 数组；仅 assistant 可空 content；`tool_calls` 须数组；不限制消息条数（受 body 上限约束） | 防坏请求；兼容 DeepSeek `reasoning_content`/`tool_calls` 历史字段（原样随 messages 转发）。 |
| 非流式响应 | 透传 | 文本原样返回 + 额外 `x-lj-pro-accounted: ok|failed` | 仅诊断用；流式无法加（响应头先发）。 |
| ISO 时间 | 示例无小数 | 6 位微秒（`periodStart` 等）；ms 字段向下取整 | 修复 periodStart 精度 bug 的结果；语义不变、合法 ISO-8601。 |
| 已过期 entitlement 的 `plan` | 未明确 | `active=false`，plan 名称/价格/额度沿用 entitlement 的 plan；无 entitlement 才回落 `pro_monthly` | 便于展示「已过期的是哪个 plan」；不影响 active/usage/remaining。 |
| `hasToken` | 未撤销令牌存在 | 与 active 无关（过期/未开通也可能 true） | 与契约定义一致；`issue_token` 仅在 active 时允许。 |
| `pro-account` POST body 上限 | 未定义 | 16,384 字符 → 413 `pro_request_too_large` | 防滥用；正常兑换 JSON 远小于此。 |
| `pro_llm` 请求字段 | 白名单含 `max_tokens` | 只读 `max_tokens`（不读 `max_completion_tokens`）；`null` 不转发；空 `tools` 删除；`presence/frequency_penalty` 不转发 | 与 2026-12 DeepSeek API 对齐（后两者已弃用）。 |
| 上游 400 等非 429 | → 502 | 502（含状态与截断摘要） | 严格按契约；客户端看到 502，不是 400。 |
| 流式中断/估算 | 契约要求尽量记录 | 客户端中断、流中途失败均记 1 次估算；非流式读超时不记 | 见 §3.3 表。 |
| 到期后重兑 | 重置周期 | 重置 `period_started_at/period_ends_at/active_until`，保留历史 usage 行（旧行不删，按周期归档） | 旧周期用量保留在 `pro_usage`（与 entitlement 周期不同即视为历史）；`get_pro_status` 只读当前周期。 |
| `pro_usage` 归档 | 未明确 | 不删除旧周期行（换周期后旧行保留） | 审计/成本分析用；如需清理可手工 SQL。 |

## 9. 后续支付接入建议

1. **渠道**：Android 优先 Google Play Billing（`purchases.subscriptionsv2.get` / `purchases.products.get` 服务端校验）或国内商店 IAP（服务端回调验签）；Web/桌面若收费可另接 Stripe/支付宝/微信。兑换码保留为**内测/客服/补偿**通道。
2. **数据模型**：新增 `pro_purchases`（或 `pro_orders`）记录 `provider`、`store_transaction_id`（唯一）、`user_id`、`plan`、`days`、`status`（paid/refunded/chargeback）、`raw_receipt_hash`、`created_at`；`pro_subscriptions` 记录 `store_subscription_id`、`auto_renew`、`current_period_end`、`next_renewal_at`、`grace_until`；所有开通/续期/撤销复用 RPC（建议抽 `apply_pro_entitlement(p_user, p_days, p_source, p_ref)`，内部与 `redeem_pro_code` 同逻辑并写审计），保证幂等（同一交易号只加一次）。**不要**让客户端直接写 entitlement 或报告金额。
3. **Edge Function**：新增 `pro-billing`（或 `pro-purchase`）做「客户端提交购买凭证/订单号 → 服务端向商店验证 → 幂等入账 → 返回状态」；再加商店服务端通知（Google RTDN / 商店回调）处理续费、取消、退款、宽限期、账号保留。可复用 `pro-account` 的 JWT 校验与 `pro_llm` 的日志/脱敏规范。
4. **与账号绑定**：购买时要求已登录（Supabase JWT + user id）；下载重装/新设备通过 `issue_token` 取 Pro 令牌；Play 订阅的设备间恢复用同一账号（或「恢复购买」调用服务端校验商店账号的订阅并绑定当前 user id，按商店规则处理跨账号冲突）。
5. **额度/价格**：把 `pro_plans` 作为 SKU→plan 映射（建议加 `store_sku` 列或映射表），价格以商店配置为准，`price_cny` 仅做参考展示；订阅续费时按周期顺延 30 天（或按商店周期）；退款/拒付撤销剩余权益（设置 `active_until=now()` 或按规则回滚，记录审计）；提供宽限期与到期提醒（推送/邮件可由客户端或后台任务实现）。
6. **风控与运维**：服务端验证所有凭证，禁止信任客户端金额/天数；幂等键（交易号唯一约束）；重放/伪造订单监控；`pro_usage`/`pro_global_usage` 对账；DeepSeek 预算告警；`ACCOUNTING_FAILED` 对账任务；定期清理/归档旧周期 usage；法务与商店合规（订阅条款、隐私政策、退款政策、税务/发票）；价格实验与额度校准（先小范围内测，按真实 p50/p95 调 `pro_plans` 与全局预算）。
7. **上线前**：完成 §7 未验证项（非流式真实请求、上游错误、并发压测、长上下文/长输出、Android/桌面端 E2E）；把全局预算调到真实用户量级；为兑换码/`pro-account` 加限流；建立告警与人工补账流程；确认免费体验与 BYOK 路径不受影响（回归 `free-llm` 健康/模型与 `FREE_LLM_*`）。

## 10. 相关文件与链接

- 后端实现：[`supabase/pro-proxy.sql`](../supabase/pro-proxy.sql)、[`supabase/functions/pro-account/index.ts`](../supabase/functions/pro-account/index.ts)、[`supabase/functions/pro-llm/index.ts`](../supabase/functions/pro-llm/index.ts)
- 免费体验（保持不变）：[`docs/free-tier.md`](free-tier.md)、[`supabase/free-llm-quota.sql`](../supabase/free-llm-quota.sql)
- 账号同步：[`docs/account-sync-architecture.md`](account-sync-architecture.md)、[`supabase/README.md`](../supabase/README.md)
- 仓库外本次产物（**不提交**）：`仓库外本地兑换码文件`（兑换码）、`PRO-TEST-ACCOUNT.local.txt`（测试账号凭据）、`pro-backend-smoke.json`（无密钥的冒烟结果）、`pro-smoke*.mjs`/`pro-admin.mjs`/`pro-secrets.mjs`/`pro-setup.mjs`（临时脚本，均不含密钥/密码；`pro-sql-rerun.log` 为幂等重跑日志）。
- DeepSeek 参考（2026-12 查阅）：[Chat Completions API](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/)（`user_id`、`thinking`、`reasoning_effort`、`stream_options.include_usage`、`max_tokens` 默认值、usage 字段）。
