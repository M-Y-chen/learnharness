# LearnHarness 非官方二创版 账号云同步 — Supabase 后端

本目录是「LearnHarness 非官方二创版」账号云同步的 Supabase 后端（PostgreSQL schema + RLS + RPC）与验证工具。**面向维护者/开发者**；非技术用户请直接看 [`docs/account-sync-setup.md`](../docs/account-sync-setup.md)（建项目、关闭 Confirm email、粘贴 SQL、测试账号）。

- 契约与同步算法：[`docs/account-sync-architecture.md`](../docs/account-sync-architecture.md)（客户端实现以它为准）
- 建项目步骤：[`docs/account-sync-setup.md`](../docs/account-sync-setup.md)
- 理阶 Pro（发布者托管模型与语音识别，独立于账号同步）：[`docs/pro-tier.md`](../docs/pro-tier.md)（`pro_*` 表/RPC、`pro-account`/`pro-llm` Edge Functions、`/v1/tools/asr` 语音代理、额度、部署、实测与限制；兑换码内测，支付未接入）
- 架构（账号同步本身）：仅使用 Supabase 托管 Auth + Postgres + PostgREST；客户端只用 **Project URL + publishable/anon key**，直连 `/auth/v1` 与 `/rest/v1`；无自建后端、无 Edge Function、无 Storage/Realtime 依赖。（理阶 Pro 的 Edge Functions 独立于账号同步，见下。）
- 客户端**绝不**需要、本仓库**绝不**包含 `service_role`/`sb_secret_...` 密钥、数据库密码、真实 token 或真实 API Key。schema 里只使用 `anon` / `authenticated` 两个公开角色。

## 文件

| 路径 | 说明 |
| --- | --- |
| `schema.sql` | 唯一需要执行的 SQL：`profiles`、`sync_records`、RLS、触发器、`push_sync_records` RPC、索引、grant/revoke。幂等，可重复执行；不含任何密钥。 |
| `tests/verify-schema.mjs` | 本地 PGlite（真实 PostgreSQL WASM）契约/RLS 自动化测试，不需要 Supabase 项目或密钥。 |
| `tests/e2e-real.mjs` | 真实 Supabase 项目 E2E：只读 env `SUPABASE_URL` + `SUPABASE_ANON_KEY`/`SUPABASE_PUBLISHABLE_KEY`，自动注册两个一次性测试账号跑真实 Auth/PostgREST/RLS/RPC。不打印 token/key。 |
| `tests/package.json` / `package-lock.json` | 测试依赖 `@electric-sql/pglite@0.6.4`（仅 devDependency；测试用 `node_modules/` 已被仓库 `.gitignore` 忽略）。 |
| `pro-proxy.sql` | 理阶 Pro 后端 SQL：`pro_plans`/`pro_entitlements`/`pro_usage`（含 `asr_requests`）/`pro_global_usage`/`pro_redemption_codes`/`pro_access_tokens`、RLS 与授权（仅 `service_role`）、7 个 RPC（含 `consume_pro_asr_quota`）、初始 `pro_monthly` 行。幂等，可重复执行；不触碰同步/免费体验对象。 |
| `pro-asr-quota.sql` | 2027-01-01 ASR 增量迁移：`pro_usage.asr_requests` 列/非负约束 + `consume_pro_asr_quota` RPC + 仅 `service_role` 授权。幂等可重复执行；内容已并入 `pro-proxy.sql`（已有项目可只跑此文件）。 |
| `functions/pro-account/index.ts`、`functions/pro-llm/index.ts` | 理阶 Pro Edge Functions：账号/兑换/签发令牌与模型/语音识别代理（`/v1/models`、`/v1/chat/completions`、`/v1/tools/asr`；`--no-verify-jwt`，函数内校验 Supabase JWT / `ljpro_` 令牌）。契约与实测见 `docs/pro-tier.md`。 |
| `functions/free-llm/index.ts` | 免费体验模型代理（独立于 Pro，`--no-verify-jwt`；行为与限额见 `docs/free-tier.md`）。 |

## 理阶 Pro 后端（独立于账号同步）

`pro-proxy.sql` 与 `functions/pro-account`、`functions/pro-llm` 实现发布者托管的「理阶 Pro」模型与语音识别服务（对话上游 `deepseek-v4-pro`，语音上游 DeepSeek `/v1/tools/asr`；账号 + 30 天周期额度，当前仅兑换码内测；支付未接入）。它与本目录的账号同步 schema 互不依赖：使用独立 `pro_*` 表/RPC（仅 `service_role` 可访问）、独立 Secret `PRO_LLM_API_KEY`（对话与 ASR 共用，无新增 Secret）与可选 `PRO_*` / `PRO_ASR_*` 环境变量；**不修改** `free-llm`、`FREE_LLM_*`、`free_llm_usage` 或任何同步表/策略。Pro 语音识别：`POST /functions/v1/pro-llm/v1/tools/asr`（Pro 令牌 + multipart `file`；WAV 16 kHz 单声道 PCM16、≤60 秒/≤8 MiB；默认每 30 天 300 次并计入 Pro 请求额度；无效请求不扣额度，已接受请求上游失败也计 1 次语音 + 1 次请求）。完整架构、HTTP API 与错误码、额度/价格假设、部署步骤、真实 ASR 与 `deepseek-v4-pro` 实测数字、已知限制与支付接入建议见 [`docs/pro-tier.md`](../docs/pro-tier.md)（ASR 见 §3.3/§6.1）；跨端契约增补见仓库外 `PRO-CONTRACT.md`。

## 一键执行（Supabase 控制台）

1. 按 [`docs/account-sync-setup.md`](../docs/account-sync-setup.md) 创建项目、Authentication → Sign In / Providers → Email 关闭 **Confirm email**（保持允许注册）。
2. 打开 **SQL Editor → New query**，全文粘贴 `schema.sql`，点 **Run**。预期 `Success. No rows returned`。
3. 重复执行同一段 SQL 是安全的（不会清空数据；策略/触发器/函数不会重复）。

> 执行身份：Supabase SQL Editor 默认以项目所有者 `postgres` 执行，这是正确身份（`handle_new_user` 的 `SECURITY DEFINER` 属主为它，且能对 `auth.users` 建触发器）。不要用 anon/authenticated 角色执行。

## schema.sql 做了什么

### 表

- **`public.profiles`**：`id uuid pk → auth.users(id) on delete cascade`、`email text`、`display_name text not null default ''`、`created_at`、`updated_at`（都 `timestamptz not null default now()`）。
- **`public.sync_records`**：`user_id uuid not null default auth.uid() → auth.users(id) on delete cascade`、`collection text not null`、`record_id text not null`、`payload jsonb`、`deleted boolean not null default false`、`client_updated_at timestamptz not null`、`server_updated_at timestamptz not null default now()`；主键 `(user_id, collection, record_id)`；索引 `(user_id, collection)`；约束：`collection` 1–100 字符且非全空白、`record_id` 1–512 字符且非全空白、`deleted=true ⇒ payload IS NULL` 且 `deleted=false ⇒ payload IS NOT NULL`。

### 触发器

- `on_auth_user_created`（`after insert on auth.users`）→ `handle_new_user()`（`SECURITY DEFINER`、`set search_path=''`）：自动建 profile；`display_name` 取 `raw_user_meta_data->>'display_name'`，空/缺省取邮箱 `@` 前部分；`on conflict (id) do nothing`；仅做 100 字符保护。
- `profiles_before_write`（BEFORE INSERT OR UPDATE）：`updated_at := now()`；UPDATE 时冻结 `id`、`created_at`。`PATCH display_name` 正常通过。
- `sync_records_before_write`（BEFORE INSERT OR UPDATE）：`server_updated_at := now()`；`deleted=true` 时强制 `payload := NULL`；INSERT 时 `user_id` 为空则回落 `auth.uid()`。**不做 LWW**（LWW 只在 RPC 内完成；直接写表不受支持）。

### RLS（`enable row level security`）

| 表 | 策略（`to authenticated`） | 说明 |
| --- | --- | --- |
| `profiles` | `profiles_select_own`、`profiles_insert_own`、`profiles_update_own` | `id = (select auth.uid())`；无 delete 策略 |
| `sync_records` | `sync_records_select_own`、`sync_records_insert_own`、`sync_records_update_own` | `user_id = (select auth.uid())`；无 delete 策略 |

- `anon` 没有任何表策略与表权限 → 一律拒绝（401/403）。
- 删除账号：在 Supabase → Authentication → Users 删除用户，`on delete cascade` 自动清理 `profiles` 与 `sync_records`。
- 删除同步记录：客户端推送 `deleted=true` 的 tombstone；无物理删除 API。`authenticated` 没有 `DELETE` 表权限。

### 函数与权限

- `public.push_sync_records(p_records jsonb)`：`SECURITY INVOKER`、`set search_path=''`、`returns setof public.sync_records`。`revoke all ... from public, anon, authenticated; grant execute ... to authenticated`。
- 触发器函数：`revoke all ... from public, anon, authenticated`（只由触发器内部调用；已在本地测试验证撤销后触发器仍正常）。
- 表权限：先 `revoke all ... from public, anon, authenticated`，再只 `grant select, insert, update ... to authenticated`。**没有** delete/truncate/references/trigger 权限。不触碰任何服务端特权角色。
- `grant usage on schema public to authenticated`；结尾 `notify pgrst, 'reload schema'` 让 PostgREST 刷新 schema 缓存。

### RPC `push_sync_records` 语义（v1）

输入 `p_records = [{collection, record_id, payload, deleted, client_updated_at}, ...]`：

- 必须已登录（`auth.uid()` 非空）；匿名/无权限调用被拒。
- 单次最多 **500** 条（客户端建议每批 ≤200）；同一批重复键**逐条**按数组顺序 LWW 处理（不使用单条 `INSERT ... SELECT ... ON CONFLICT`，避免同键二次更新报错；较新者胜、时刻相同取后者）。
- 校验：`collection`/`record_id` 为非空字符串且满足长度；`deleted` 缺省/null=false，否则必须 boolean；`deleted=false` 时 `payload` 必须存在且非 JSON null；`client_updated_at` 必须是带时区的 ISO-8601 字符串（`Z` 或 `±HH:MM`），拒绝 `infinity`；任一条失败整批回滚（`errcode 22023`，HTTP 400）。
- LWW：新键插入；冲突时仅当 `excluded.client_updated_at >= sync_records.client_updated_at` 才覆盖 `payload/deleted/client_updated_at/server_updated_at`；相等时**来者覆盖**；较旧推送被拒绝并保留远端较新行。`deleted=true` 同样参与 LWW。
- `deleted=true` 的 payload 被忽略并强制 `NULL`。
- 返回**本次输入键（去重后）对应的当前行**（含被拒绝而保留的远端较新行），按 `collection, record_id` 排序。PostgREST 返回 JSON 数组；空输入返回 `[]`。
- 权限：`SECURITY INVOKER`，以调用者 `authenticated` 身份受 RLS 约束；只授予 `authenticated`。

完整契约（集合、加密信封、canonical、客户端算法）见 [`docs/account-sync-architecture.md`](../docs/account-sync-architecture.md)。

## 本地验证（无需真实项目）

```powershell
cd F:\Study\learnharness\supabase\tests
npm install      # 安装 @electric-sql/pglite（仅测试依赖）
npm test         # = node verify-schema.mjs
```

**当前结果：97 项通过，0 失败**（PGlite 0.6.4 / Node 24.14；真实 PostgreSQL WASM 语义；仅 `anon`/`authenticated` 角色、`auth.users`、`auth.uid()`、JWT claims 为模拟，其余全部执行真实 `schema.sql`）。

覆盖：schema 重复执行（含带数据重跑）幂等、静态安全（无特权角色/密钥字面量、SECURITY INVOKER、固定 search_path）、signup 触发器与昵称回退、profiles RLS/冻结字段、表与函数权限、anon 拒绝、未认证 RPC、RPC 全量参数校验（含边界 100/512、`+08:00` 接受、无时区/非法日期/`infinity` 拒绝）、LWW（旧拒/相等覆盖/新接受/时刻比较）、tombstone（强制 null、旧写不能复活、新写可复活）、批内重复键（新前旧后/旧前新后/相等取后）、返回排序与仅输入键、A/B 隔离与同键独立、直接写越权/无 DELETE/触发器规范化、500 接受与 501 拒绝且回滚、失败批原子性。

测试输出示例（末尾）：

```
PGlite schema contract tests: 97 passed, 0 failed
All checks passed: RLS isolation, LWW, tombstones, validation, privileges, idempotency.
```

> 本地测试直接执行仓库里的 `supabase/schema.sql`；修改 SQL 后务必重跑。测试中 `deleted from public.sync_records` 的清理仅以 `postgres` 所有者身份进行，不经过客户端权限路径。

## 真实项目 E2E（拿到 URL + key 后）

前置：项目已执行 `schema.sql`；`Confirm email` 已关闭；提供 **Project URL** + **publishable key（`sb_publishable_...`）或 legacy anon key**。**不要**提供 `service_role`/`sb_secret_...`/数据库密码；脚本检测到 secret key 会拒绝运行。

```powershell
$env:SUPABASE_URL = "https://<project-ref>.supabase.co"
$env:SUPABASE_ANON_KEY = "<publishable 或 legacy anon key>"
node F:\Study\learnharness\supabase\tests\e2e-real.mjs
# 或：cd supabase\tests; npm run e2e:real
```

脚本行为：
- 用随机邮箱 `qx-e2e-<run>-a@example.com` / `-b@example.com` 和随机密码注册两个一次性账号（密码仅内存、不打印；`QX_E2E_EMAIL_DOMAIN` 可改邮箱域）。
- 真实走 `/auth/v1/signup`、`/auth/v1/user`、PostgREST `profiles`/`sync_records`/`rpc/push_sync_records`：验证注册即返回 session（Confirm email 已关）、触发器建 profile 与昵称回退、A/B profile 隔离、A 改自己/不能改 B、anon 拒绝、RPC 校验（含 501 拒绝）、LWW、tombstone、批内重复、返回排序、A/B 同键隔离、直接写越权/无 DELETE、500 条批接受。
- 结束时把本次创建的测试记录推 tombstone 清理；**没有特权 key 无法删除 Auth 用户**，因此会打印两个测试邮箱，请到 Supabase → Authentication → Users 删除（级联清理其 profile/sync_records）。
- 不打印 token/key/密码/请求头；不写入任何运行产物或密钥文件。运行产物仅控制台输出（测试邮箱）。

> 真实项目若出现与本地 PGlite 不同的 HTTP 状态映射（如 PostgREST 对 42501/22023 的状态码），以实际为准；脚本按 400 / 401-403 等可接受范围断言。若某项失败，先确认 schema 已执行、Confirm email 已关、key 是 publishable/anon 而非 secret。

## 真实项目核对 SQL（SQL Editor，以项目所有者执行）

```sql
-- 表与 RLS 开启
select tablename, rowsecurity from pg_tables
 where schemaname = 'public' and tablename in ('profiles', 'sync_records');   -- 两行 true

-- 策略：应为 6 条（profiles 3 + sync_records 3）
select tablename, policyname, cmd, roles from pg_policies
 where schemaname = 'public' and tablename in ('profiles', 'sync_records')
 order by tablename, policyname;

-- 权限期望：true / false / false
select has_table_privilege('authenticated','public.sync_records','SELECT') as auth_can_select,
       has_table_privilege('authenticated','public.sync_records','DELETE') as auth_can_delete,
       has_function_privilege('anon','public.push_sync_records(jsonb)','EXECUTE') as anon_can_push;

-- 函数属性：push_sync_records 应 prosecdef = false（INVOKER）；handle_new_user 应 true（DEFINER）
select proname, prosecdef, proconfig
  from pg_proc
 where pronamespace = 'public'::regnamespace
   and proname in ('push_sync_records','handle_new_user','profiles_before_write','sync_records_before_write')
 order by proname;

-- 触发器：on_auth_user_created（auth.users）+ profiles_before_write + sync_records_before_write
select tgname, tgrelid::regclass as on_table
  from pg_trigger where not tgisinternal
   and tgrelid in ('auth.users'::regclass, 'public.profiles'::regclass, 'public.sync_records'::regclass)
 order by 2, 1;

-- 查看某用户的记录数与集合分布（管理员自查；不要外泄）
select collection, count(*) from public.sync_records
 where user_id = '<uuid>' group by collection order by collection;
```

## 常见问题

| 现象 | 原因/处理 |
| --- | --- |
| SQL 报 `role "anon" does not exist` 或 `auth.users does not exist` | 不在 Supabase 项目的 SQL Editor，或项目未完成初始化。回到正确项目的 SQL Editor 重跑 `schema.sql`。 |
| SQL 报 `must be owner of table users` / 无法在 `auth.users` 建触发器 | 用了非项目所有者角色执行。用 Supabase SQL Editor 默认身份（`postgres`）执行；自建 Postgres 需以表所有者/superuser 执行。 |
| 客户端调用 RPC 返回 404 / `Could not find the function public.push_sync_records` | 尚未执行 `schema.sql`，或 PostgREST schema 缓存未刷新。重跑 `schema.sql` 末尾有 `notify pgrst, 'reload schema'`；等几秒重试；也可在 Dashboard 重新加载 schema/等待。 |
| 注册后没有 session / 登录报 `email_not_confirmed` | Supabase 仍开着 Confirm email。Authentication → Sign In / Providers → Email → 关闭 **Confirm email** 并保存；历史未验证用户可由管理员在 Users 中确认或删除后重注册。 |
| 注册报 `Signups not allowed` / 403 | Authentication 里关闭了「允许新用户注册」。重新打开；本项目按部署文档保持允许注册（面向自己/朋友）。 |
| `new row violates row-level security policy`（42501） | 客户端试图写非本人的 `user_id` 或未带用户 token。检查请求头 `Authorization: Bearer <access_token>`、`apikey`；不要直接写表。 |
| `permission denied for table sync_records`（42501） | 用了 anon/未登录 token，或项目未执行 schema 的 grant/revoke 部分。重跑 `schema.sql`；确认登录状态。 |
| RPC 400 `invalid_argument: ...` | 客户端载荷不符合契约（缺 payload、超长、时间缺时区、单批 >500 等）。修正客户端；整批未写入，可安全重试。 |
| 401 后刷新仍失败 | refresh token 失效/被轮换。要求重新登录；本地待同步数据保留。 |
| 429 | 触发 Auth/PostgREST 限流。按 `Retry-After` 或指数退避重试。 |
| 重跑 `schema.sql` 会丢数据吗 | 不会。脚本只有 `create ... if not exists` / `create or replace` / `drop policy/trigger if exists` / `add column if not exists` / 缺失约束才添加；不 drop 表、不 delete 数据。本地测试已覆盖带数据重跑。 |

## 维护与变更

- **修改 schema**：编辑 `schema.sql`（保持幂等、只增不破坏；必要时用 `if not exists` 保护迁移），重跑 `npm test`，把变更同步到 `docs/account-sync-architecture.md`，真实项目在 SQL Editor 重跑 `schema.sql`，再跑 `e2e-real.mjs`。破坏性变更需 lead 批准并写入发布说明。
- **轮换 key**：publishable/anon key 泄露本身不会绕过 RLS；需要时在 Supabase **Settings → API Keys** 轮换/禁用旧 key，并更新客户端构建内嵌配置。若服务端密钥或数据库密码泄露：立即轮换、检查访问日志，并确认 RLS 未被关闭。
- **删除账号**：Dashboard → Authentication → Users 删除用户；级联删除其 `profiles` 与 `sync_records`。也可按用户 `user_id` 在 SQL Editor 手动清理（管理员操作）。
- **备份**：Free 档项目存在暂停策略（见 setup 文档）；重要数据请另存或升级套餐/使用 Supabase 提供的备份方式。同步数据本身仍以本机数据为主（本地优先）。
- **不要**：关闭 RLS；给 `anon`/`authenticated` 增授 `DELETE`/`TRUNCATE`；把服务端密钥写入任何仓库/客户端/日志；把真实 key 提交进测试。

## 相关链接

- 用户建项目：`docs/account-sync-setup.md`
- 契约与算法：`docs/account-sync-architecture.md`
- Supabase 官方文档（以实际为准）：[API keys](https://supabase.com/docs/guides/getting-started/api-keys)、[Auth general configuration](https://supabase.com/docs/guides/auth/general-configuration)、[Free project pausing](https://supabase.com/docs/guides/platform/free-project-pausing)
