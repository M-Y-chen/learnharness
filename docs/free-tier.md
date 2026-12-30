# 免费体验模型（发布者代理）

> 版本：桌面 0.11.0 / Android 1.3.0（2026-12-29）。这是**非官方二创版发布者自费提供的免费额度**，不是上游官方服务，也不承诺 SLA/长期可用。

## 1. 用户看到什么

- **新安装 / 尚未配置任何模型服务**：自动启用「免费体验」，不需要填写 API Key，也不需要登录。
- **已有自己 Key / 订阅 / 自定义服务商**：配置完全不动；免费体验不会替换它们。
- 桌面在**模型选择器**与设置槽位选择器中显示 `免费体验（GLM-4.5-Flash）`（模型选择器行还显示 `custom · glm-4.5-flash` 与 `128k`）；输入栏的紧凑模型按钮与其它模型一致显示模型 id `glm-4.5-flash`，思考等级显示「关闭」。Android 首页提示「免费体验已启用（智谱 GLM，经发布者代理）· 每日有限额；可在设置中改用你自己的 Key。」，设置页显示「免费体验（发布者代理）」与模型 `glm-4.5-flash`。
- 用户可随时在「设置 → 服务商」中选择其他服务商并填写自己的 Key；免费体验的配额用完后也会提示改用自带 Key。
- 上层模型由发布者决定：当前代理上游为**智谱 GLM-4.5-Flash**（免费、支持 Function Calling/工具调用；以智谱当时政策为准）。客户端不感知上游 Key，模型调用名固定为 `glm-4.5-flash`，由代理强制映射到服务端配置的上游模型。

## 2. 免费额度

- 无需登录；客户端首次启用时生成随机安装 ID（32 位十六进制），放在代理 Base URL 路径中（不是密钥）。
- 每日限额（按北京时间自然日，可在 Edge Function Secrets 调整）：
  - 每设备 **50** 次模型请求 / 天（`FREE_LLM_DEVICE_LIMIT`）
  - 每 IP **150** 次 / 天（`FREE_LLM_IP_LIMIT`）
  - 全局 **1000** 次 / 天（`FREE_LLM_GLOBAL_LIMIT`）
- 计数单位是 `POST .../chat/completions` 请求；一次工具调用循环中的每次模型请求都计数。**配额在解析/校验请求体之前消耗**，因此格式错误的 POST 也会计数；`GET .../models` 与未列入白名单的 404 路由不计数。只有转发到上游并得到响应的成功/上游错误才携带 `x-lh-free-{device,ip,global}-remaining` 响应头；本代理自身返回的 400/429 不带余量头。达到任意一层限额时返回 HTTP 429，消息包含「今日免费体验额度已用完…请在设置中配置自己的 API Key 继续使用。」（设备/同一网络/全局三种措辞）；Android 1.3.0 会以「今日免费体验额度已用完（HTTP 429），请在「设置」配置自己的 API Key 继续使用。」为前缀并附服务端信息。
- 限额是匿名设备 + IP 级别，不是账号级；清除应用数据会生成新安装 ID，共享 IP 下多设备会共享 IP 限额。发布者可随时调整限额或关闭上游 Key。

## 3. 隐私与数据边界

- 请求链路：客户端 → 发布者 Supabase Edge Function `free-llm` → 智谱 API。**对话内容、系统提示词、工具定义以及题目/知识要点上下文会发送给智谱**，受智谱服务条款与隐私政策约束；不要发送敏感信息。
- 代理**不保存**请求/响应正文、提示词或工具内容；不写对话日志。Supabase 平台自身可能保留短期请求元数据/运行日志，适用 Supabase 的条款。
- 限额表 `public.free_llm_usage` 只存加盐 SHA-256 后的 `device:<安装ID>`、`ip:<IP>` 与全局计数桶（`bucket`、`day`、`count`、`updated_at`）；不存原始安装 ID/IP；保留最近 8 个自然日（每次请求清理 `day < 北京日 - 7` 的旧行，实测 9 天前的行会在下一次请求时被删除）；RLS 启用且撤销 anon/authenticated 权限，仅 service_role（Edge Function）可读写；实测 anon key 读表与调用 RPC 均 401 权限拒绝。
- 上游 Key 只保存在 Supabase Edge Function Secrets（`FREE_LLM_API_KEY`）；**不进入 Windows 安装包/便携版、Android APK、仓库或客户端设置**。客户端只持有公开代理地址与随机安装 ID；随机安装 ID 只用于限额，不是账号凭据，也不是上游 Key。
- 与自己的 Key 模式不同：使用免费体验时模型请求不再由本机直连模型服务商，而会经过发布者代理；README、应用内提示、官网与隐私说明均须明确告知。用户可在设置中切换到自带 Key（此后恢复直连，除非继续使用免费体验）。
- 免费体验不改变账号云同步的既有边界（复习/会话等仍只在用户登录后按原规则同步），但**免费体验的配置本身是普通设置**：代理 Base URL（含随机安装 ID）与模型选择会随设置同步到同账号的其他设备（桌面 `credentialBindingId`、Android 同步中的明文 API Key 等设备本地/敏感字段不在其列）。因此同账号多设备可能共享同一个安装 ID 的设备限额（50 次/天），并一起显示免费体验；需要独立额度时可在设备上改用自带 Key 或重置本地设置。上游 Key 永远不会同步。

## 4. 实现位置

| 区域 | 位置 |
| --- | --- |
| Edge Function | `supabase/functions/free-llm/index.ts`（部署名 `free-llm`，`--no-verify-jwt`；无 dev 路径只返回健康检查） |
| 限额 SQL | `supabase/free-llm-quota.sql`：`free_llm_usage` 表、`consume_free_llm_quota(...)` RPC、RLS/授权 |
| 桌面启用/状态 | `src/server/free-llm.ts`、`src/server/free-tier.ts`、`app/api/free-llm/route.ts`；`app/api/models/route.ts` 首次读取自动 ensure；`src/server/model-catalog.ts` 显示名 |
| 桌面 UI | 模型选择器显示「免费体验（GLM-4.5-Flash）」；设置→服务商仍显示自定义端点，可替换 |
| Android 默认启用 | `domain/FreeTier.kt`、`ui/MainViewModel.kt`（仅 `savedAt==0` 且构建含 Supabase URL）；`ui/screens/{HomeScreen,SettingsScreen}.kt` 提示与隐私说明 |
| 测试 | `tests/free-tier.test.ts`；Android `FreeTierTest`、`MainViewModelReviewTest` 新安装默认/已有设置不覆盖 |

### 请求字段白名单（2026-12-30 起）

- 代理只转发固定上游模型的 `messages`、`stream`、`max_tokens`（上限 4096）与白名单字段：`tools`、`tool_choice`、`temperature`、`top_p`、`stop`、`presence_penalty`、`frequency_penalty`、`response_format`、`parallel_tool_calls`、`seed`、**`thinking`**；客户端 `model` 一律忽略并映射到服务端上游模型。
- `thinking` **仅在客户端显式提供时透传**；未提供时保持上游默认（GLM-4.5-Flash 默认开启思考），不改变既有客户端行为。Android 1.9.1-preview 起，免费体验的 AI 发现卡生成请求发送 `thinking: {"type":"disabled"}`，并配合提示词加固与 JSON 容错，避免 150 秒墙钟上限下只有思考、没有正文；普通免费对话仍用默认思考。部署为 `free-llm` v5。

### 启用规则（避免误覆盖）

- **桌面**：`GET /api/models` 先调用 `ensureFreeTier("auto")`。仅当没有非自定义服务商 Key/订阅、没有非免费自定义端点时才自动启用；用户已有 BYOK/订阅/自定义端点完全不动。`POST /api/free-llm` 的 `enable` 可显式添加，但不会覆盖已有非免费自定义端点。已指向免费代理时幂等修复 keyless 绑定与缺失的模型槽。
- **Android**：`MainViewModel.init` 在 `savedAt==0` 且 `SupabaseConfig.fromBuildConfig().url` 有效时，写入 `CUSTOM` provider、免费代理 Base URL、`model=glm-4.5-flash`、空 `apiKey`、`savedAt=now`。测试/未配置 Supabase 的构建不触发；已有设置不覆盖。
- 桌面模型槽：自动模式将 strong/cheap/vision 全部指到免费模型；显式模式只补空槽。Android 使用全局 provider 设置，无槽位概念。

## 5. 部署与配置（维护者）

1. 在 Supabase 项目执行 `supabase/free-llm-quota.sql`（Management API `/database/query` 或 SQL Editor）；无需改既有 sync 表。
2. 配置 Edge Function Secrets：`FREE_LLM_UPSTREAM_BASE_URL=https://open.bigmodel.cn/api/paas/v4`、`FREE_LLM_API_KEY`（智谱 Key）、`FREE_LLM_MODEL=glm-4.5-flash`、`FREE_LLM_HASH_SALT`（随机 ≥32 字节）、三个限额变量（可选，默认 50/150/1000）。`SUPABASE_URL`/`SUPABASE_SERVICE_ROLE_KEY` 为 Supabase 默认注入。
3. 部署：`supabase functions deploy free-llm --use-api --no-verify-jwt --project-ref <ref>`（本地 `supabase/` 目录；函数无外部 import）。
4. 客户端构建必须包含本二创版发布者的 Supabase 公共配置（`lib/account/public-config.json` 的 URL；Android `BuildConfig.SUPABASE_URL`）。自建 Supabase 且未部署该函数时，免费体验会失败；可改用自己的 Key。**不要**把任何 `FREE_LLM_API_KEY`、PAT 或 `secrets.env` 提交到仓库。
5. Edge Function 以 `--no-verify-jwt` 公开；不使用 service_role 到客户端。防滥用依赖随机安装 ID + IP 日限额 + 全局预算；如需更强保护，可改为登录 JWT 或接入 Turnstile/网关限流。
6. 上游可替换为其他 OpenAI 兼容服务（更新 `FREE_LLM_*` Secrets）；客户端模型 ID 可保持稳定由代理映射，但当前实现同时更新了客户端显示/模型 ID，切换上游时需评估是否改客户端或增加映射别名。

## 6. 测试与验证（2026-12-29，真实执行，非 mock）

- **Edge Function 真实 GLM-4.5-Flash 探针**：`/models` → 200，`id=glm-4.5-flash`、`name=免费体验`、`max_tokens=4096`、`context_window=128000`；非流式对话 → 200，返回正文「你好」（`reasoning_content` 175 字符；**GLM-4.5-Flash 是推理模型，`max_tokens` 给得过小（如 32）时可能只有思考内容、正文为空**，代理默认给 4096）；工具调用 → `finish_reason=tool_calls`、`get_weather({"city":"北京"})`；SSE 流式 → `text/event-stream`、81 个 `data:` chunk、含 `reasoning_content` 与 `[DONE]`。请求体 `model="some-other-model"` 时响应 `model=glm-4.5-flash`（客户端 model 被忽略）。首次配额余量头 `device/ip/global = 49/149/999`，三次请求后为 47/147/997，数据库中 device/ip/global 桶各为 3。
- **真实边界与 429**：第 50 次设备请求 → 200 且 `x-lh-free-device-remaining: 0`；第 51 次 → 429 `free_quota_exhausted`，消息含「本设备每日限额」与「请在设置中配置自己的 API Key」，设备计数停在 50。第 150 次 IP 请求 → 200 且 IP 余量 0；新设备的第 151 次 → 429「同一网络每日限额」。第 1000 次全局请求 → 200 且全局余量 0；第 1001 次 → 429「今日免费体验额度已用完…」；计数不越界。**限额/权限/并发共 28 项检查全部通过**（结果文件在仓库外 `free-llm/quota-test-results.json`）。
- **并发原子性**：同一新设备 10 个并发 `POST /chat/completions`（格式错误以不触发上游调用）全部被放行后因请求体被拒（400 `invalid_json`），device/ip/global 桶各恰好 +10；10 个新设备并发各 1 次 → IP/全局各 +10、每个设备桶恰好 1。RPC 的 `count = count + 1 … where count < limit` 不丢计数、不越界。
- **清理与权限**：9 天前的测试行在后续请求时被 RPC 删除；测试结束后 `free_llm_usage` 清零（`remaining=0`）。公开 anon key 读 `free_llm_usage` → 401 `42501 permission denied`；anon 调 `consume_free_llm_quota` → 401 `permission denied for function`。`/v1/dev/<id>/embeddings` → 404 且不消耗配额；`/models` 与非法路由不计数。
- **桌面打包版 BYOK 保留 E2E（2/2 通过）**：预置 `userData/auth.json` 仅有 `DEEPSEEK_API_KEY`（测试用假 Key）、无 settings；启动并请求 `/api/models` 后：模型仅 `deepseek`（2 个）、无 custom/免费模型；provider `deepseek.keyPresent=true`；`/api/free-llm` → `{available:true, enabled:false, model:"glm-4.5-flash"}`；未生成 `settings.json`（无 `customProvider`）；`auth.json` 内容未被改动；页面不显示免费体验提示（因未选模型，输入栏显示「设置你的模型」，不显示模型名）。确认 `ensureFreeTier("auto")` 不会覆盖已有 BYOK。
- **桌面打包版 E2E（`dist/win-unpacked`，隔离 profile/data，5/5 通过）**：首次启动后 `userData/data/settings.json` 自动写入自定义免费端点（`/functions/v1/free-llm/v1/dev/<32位安装ID>`）、`authMode=keyless`、`models=[glm-4.5-flash]`、三槽 strong/cheap/vision 均为 `custom:glm-4.5-flash`，`userData/auth.json` 含 `__learnharness_custom_provider_binding`；`/api/models` 返回 `name=免费体验（GLM-4.5-Flash）`；`/api/free-llm` → `{available:true, enabled:true, model:"glm-4.5-flash"}`；模型选择器实际渲染「免费体验（GLM-4.5-Flash） / 未定价 / custom · glm-4.5-flash / 128k」；真实练习回合经打包版服务 + 发布者代理调用 GLM-4.5 的 `problem` 工具成功（3 条消息：user → assistant thinking + `problem` toolCall → toolResult「Problem posed」；题目为导数定义单选题，`turnError` 为空）；扫描 `dist/win-unpacked` 的 js/json/cjs/mjs/html/txt/yml/asar 未发现上游 Key。构建的 `npm run build`、provider smoke、`build-server`、`smoke-server --electron`、electron-builder 全部退出码 0。
- **Android 1.3.0（Android 16 模拟器，已签名 release APK）**：`gradle :app:testDebugUnitTest :app:assembleRelease` → BUILD SUCCESSFUL，**620 tests / 0 failures / 0 errors / 2 skipped**（2 skipped 仍为 Windows 宿主 Robolectric FileProvider 限制）；全新安装 → 自动启用免费体验，首页显示新提示，设置显示「免费体验（发布者代理）」、代理 URL、`glm-4.5-flash`、隐私说明与版本 1.3.0（4）；真实 GLM-4.5-Flash 学习会话生成可解析的 `lh-question` 单选题卡（含思考过程）；在设置改为 DeepSeek + 测试用假 Key 并保存 → 首页提示消失，冷启动后仍为 DeepSeek（未被免费体验覆盖）；从 v1.2.0 发布包（已保存 DeepSeek 假 Key）覆盖安装 v1.3.0 → 安装成功、设置与 Key 保留、未启用免费体验。
- **曾评估 GLM-4-Flash**：其 `lh-question` JSON 中 LaTeX 反斜杠（如 `\(`）未正确转义，Android 解析结构化题卡失败（显示「结构化内容格式异常」），因此默认上游改用 GLM-4.5-Flash（可生成合法 JSON 题卡并显示思考过程）。
- **未验证**：真实滥用/高并发压测、不同 CDN/网络转发的 IP 判定差异、智谱长期免费政策与账户限额、Supabase Edge 冷启动/墙钟上限、实体 Android 真机；未实际运行 Windows NSIS 安装/卸载与从 v0.10.0 安装包升级；Android 端未在 App 内真实耗尽限额复现 429（由单元测试与 Edge 探针覆盖）；BYOK 切换/升级测试使用假 Key（未调用真实 DeepSeek）。测试产生的配额计数已清理（`free_llm_usage` 为空）。

## 7. 已知限制与风险

- 免费模型由第三方（智谱）提供并按当时条款免费；若智谱调整价格/政策/封禁账号或达到并发限制，免费体验可能变慢/失败，用户可改用自带 Key。
- 代理不保存正文，但上游会收到完整对话上下文；不要向免费体验发送隐私/敏感内容。
- 匿名限额可被绕过（清数据、换 IP、脚本），全局/上游限额是最终成本保护；发布者仍需在智谱控制台设置预算/告警并监控用量。
- 免费体验没有登录门槛，无法按账号找回/申诉限额；额度用尽后只能等次日或配置自己的 Key。
- Edge Function 的流式响应受 Supabase 套餐墙钟/超时限制；超长教学回合可能中途超时。
- 免费默认只在客户端没有其他服务商时启用；用桌面 Web 版或 Android 自建构建（无发布者 Supabase 配置）时不会自动启用，需自行部署代理或配置自己的 Key。
- 免费模型质量/工具遵循度弱于顶级付费模型；复杂教学/高难度出题可能需要用户切换自己的模型。
- 该功能为新安装/无配置默认；已有安装保持原配置，需用户手动在设置中选择免费体验才会切换。
- 同账号云同步可能把免费体验配置带到其他设备，使这些设备共享同一安装 ID 的 50 次/天设备限额（见 §3）；匿名限额本身可被清数据/换 IP 绕过，不是强身份控制。
