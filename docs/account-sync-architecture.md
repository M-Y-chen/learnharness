# LearnHarness 非官方二创版 账号云同步 — 架构与契约 v1

> 状态：2026-12-27 定稿（v1）；**2026-12-29 增补复习同步集合**（桌面 0.10.0：`shared.review_item` / `shared.review_settings`，见 §7.9/§7.10；复用既有 `sync_records` / RPC / RLS，**无需 SQL 迁移**）。本文是桌面端（`desktop-account`）、安卓端（`android-lead`）与后端（`supabase/`）的共同契约；实现有偏差时以本文 + `supabase/schema.sql` 为准，发现契约问题请先告知 lead/sync-backend，不要各自扩展。
>
> 验证状态：`supabase/schema.sql` 已通过本地 PGlite（真实 PostgreSQL 语义）契约/RLS 测试 **97 项**；真实 Supabase 项目 E2E 已执行（2026-12-28，后端契约 48 项通过，见 `docs/account-sync-desktop.md` §12.1）；复习集合同步 E2E 于 2026-12-29 完成（同文 §12.2、`docs/review-and-quiz.md` §8）。
>
> 相关文件：
> - `supabase/schema.sql` — 建表/RLS/触发器/RPC/权限（可重复执行）
> - `supabase/README.md` — 后端说明、测试与运维
> - `docs/account-sync-setup.md` — 面向非技术用户的 Supabase 建项目步骤
> - `docs/account-sync-desktop.md` — 桌面实现、安全边界与真实验收
> - `docs/review-and-quiz.md` — 出题设置与 FSRS-6 复习提醒（含复习同步语义与限制）
> - `supabase/tests/verify-schema.mjs` / `e2e-real.mjs` — 本地与真实项目验证

---

## 1. 总览

```
┌──────────────────────┐        ┌──────────────────────┐
│  Windows / Web 桌面   │        │  Android（二创版）    │
│  本地数据（优先）      │        │  本地数据（优先）      │
│  data/chats, settings │        │  sessions, notes,     │
│  data/graph, auth.json│        │  settings, API keys   │
└───────┬──────────────┘        └───────┬──────────────┘
        │  HTTPS（URL + publishable/anon key + 用户 access token）│
        ▼                               ▼
┌─────────────────────────────────────────────────────────────┐
│ Supabase 托管项目（用户本人持有）                              │
│  Auth：/auth/v1/*        邮箱 + 密码 + 昵称                    │
│  PostgREST：/rest/v1/    profiles / sync_records / rpc        │
│  PostgreSQL：RLS + 触发器 + push_sync_records（LWW）           │
└─────────────────────────────────────────────────────────────┘
```

- **没有自建后端、没有 Edge Function、没有 Storage/Realtime 依赖**。客户端直连 Supabase Auth 与 PostgREST。
- **本地优先、账号可选**：未登录时功能与现在一致；登录后同步。「未登录本地模式」不读写任何同步元数据。
- 云端可见的明文内容：`desktop.chat`（完整会话）、`desktop.settings`（脱敏后设置）、`desktop.graph`（图谱文本快照）、`android.session`、`android.note`、`android.settings`、`shared.conversation`（两端可读的只读对话）、`shared.review_item`（复习条目：知识点标题/内容、FSRS 状态、复习历史）、`shared.review_settings`（出题/复习默认与知识点覆盖）。**只有 `account.secrets`（API Key）是端到端加密密文**，云端只存信封。
- 账号隔离由服务端 RLS（每行绑定 `auth.uid()`）与客户端本地绑定（元数据 `userId`）共同保证；**任何情况下不得把上一个账号的本机数据上传到新账号**。

### 1.1 职责边界

| 层 | 负责 |
| --- | --- |
| Supabase schema/RPC（本仓库 `supabase/`） | 鉴权前提、RLS、LWW 合并、输入校验、tombstone 规范化、触发器建 profile、返回当前行 |
| 桌面客户端 | Auth 会话与安全存储、desktop.* 载荷构造/脱敏、canonical 生成、复习条目/设置构造、拉取/推送/合并、E2E vault、账号 UI、本地账号绑定 |
| 安卓客户端 | Auth 会话与安全存储、android.* 载荷、canonical 生成/读取、复习条目/设置、拉取/推送/合并、E2E vault（Keystore 包装缓存）、账号/云会话/复习 UI |
| lead | 创建真实 Supabase 项目、提供 URL + publishable/anon key（**不要**任何服务端密钥）、真实 E2E、发布构建内嵌配置 |

---

## 2. 配置与凭据

### 2.1 客户端配置项

| 端 | 配置 | 说明 |
| --- | --- | --- |
| 桌面/Web | `NEXT_PUBLIC_SUPABASE_URL` | Project URL，形如 `https://<project-ref>.supabase.co` |
| 桌面/Web | `NEXT_PUBLIC_SUPABASE_ANON_KEY` 或 `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | legacy anon JWT 或新 `sb_publishable_...`，二者都接受；前者优先/或按可用者 |
| 安卓 | `SUPABASE_URL`、`SUPABASE_ANON_KEY` | 由 Gradle 从 env / `local.properties` 读入 `BuildConfig`；缺省时账号 UI 显示「未配置」，不崩溃 |

- **发布构建必须内置**上述两个值（Windows 安装包/便携版、Android APK）。Windows 安装包运行时不得依赖终端环境变量；建议构建时生成一个只含公共 URL/key 的配置模块。可用「清空 env 后启动已安装应用并登录」验证。
- 两个值都不是秘密：publishable key 可公开；数据安全完全依赖 RLS。**不要**把真实 URL/key 写进单元测试夹具或提交到仓库（测试用 mock/假值）。
- **绝不**把 `service_role`/`sb_secret_...` 密钥或数据库密码放进客户端、仓库、构建产物、日志、聊天记录或问题反馈。用户只需提供 Project URL + publishable/anon key。

### 2.2 请求头约定

| 请求 | 头 |
| --- | --- |
| 注册/登录/刷新（未登录） | `apikey: <publishable/anon key>`；`Content-Type: application/json`（Supabase JS 会自动带） |
| 已登录的 Auth（`/auth/v1/user`、`/auth/v1/logout`） | `apikey: <key>` + `Authorization: Bearer <access_token>` |
| PostgREST（profiles / sync_records / rpc） | `apikey: <key>` + `Authorization: Bearer <access_token>`（登录后一律用用户 access token，不用 anon key 充当 Bearer） |
| 未登录访问 PostgREST | 客户端不应发起；服务端会以 anon 身份拒绝（401/403） |

- 使用 `@supabase/supabase-js` 或原生 REST 均可；原生 REST 时必须同时带 `apikey` 与登录后的 `Authorization`。
- access token 过期（`expires_at`）前主动刷新；收到 401 时刷新一次再重试原请求。
- 刷新失败/refresh token 失效：标记会话过期，要求重新登录；**保留本地数据与同步元数据**，重新登录后继续同步。

---

## 3. 数据库对象

### 3.1 `public.profiles`

| 列 | 类型/约束 | 说明 |
| --- | --- | --- |
| `id` | `uuid primary key references auth.users(id) on delete cascade` | 与 auth 用户同 id；RLS 绑定 `auth.uid()` |
| `email` | `text` | 注册时邮箱快照（展示用）；权威邮箱以 `/auth/v1/user` 为准 |
| `display_name` | `text not null default ''` | 注册时取 `raw_user_meta_data.display_name`；缺省/空白取邮箱 `@` 前部分；触发器做 100 字符保护 |
| `created_at` | `timestamptz not null default now()` | 更新时被冻结 |
| `updated_at` | `timestamptz not null default now()` | 任何 INSERT/UPDATE 由触发器强制 `now()` |

- **自动创建触发器**：`on_auth_user_created`（`after insert on auth.users`）→ `public.handle_new_user()`（`SECURITY DEFINER`，`set search_path = ''`）。即使项目开着 Confirm email，注册时 `auth.users` 行创建即触发，profile 会存在。
- **触发器**：`profiles_before_write`（BEFORE INSERT OR UPDATE）→ `updated_at = now()`；UPDATE 时冻结 `id`、`created_at`。**PATCH `display_name` 正常通过，不会被挡住**。
- **RLS**：`profiles_select_own` / `profiles_insert_own` / `profiles_update_own`（`to authenticated`，`id = (select auth.uid())`）。无 delete 策略。
- **权限**：`authenticated` 仅 `select, insert, update`；`anon`/`public` 无任何表权限；无 delete/truncate。删除账号由 Supabase Auth 删除 `auth.users` 行级联删除 profile 与 sync_records。
- 若历史用户 profile 缺失（例如先有用户后执行 SQL），客户端可在登录后以本人 `id` 插入自己的 profile 行（RLS 允许），或由管理员在 SQL Editor 用 `insert ... select` 回填。正常路径无需客户端创建。

### 3.2 `public.sync_records`

| 列 | 类型/约束 | 说明 |
| --- | --- | --- |
| `user_id` | `uuid not null default auth.uid() references auth.users(id) on delete cascade` | 记录属主；RLS 强制 `user_id = auth.uid()` |
| `collection` | `text not null`，长度 1–100 且非全空白 | 同步集合（见 §7） |
| `record_id` | `text not null`，长度 1–512 且非全空白 | 集合内记录 id |
| `payload` | `jsonb` | 记录内容；tombstone 时为 `NULL` |
| `deleted` | `boolean not null default false` | tombstone 标记 |
| `client_updated_at` | `timestamptz not null` | **LWW 依据**；带时区 ISO-8601 |
| `server_updated_at` | `timestamptz not null default now()` | 服务端写入时间；触发器强制 `now()`；只用于诊断/返回，不参与 LWW |

- 主键 `(user_id, collection, record_id)`；索引 `(user_id, collection)`；无额外唯一约束。
- 约束：`collection`/`record_id` 长度与非空白；`(deleted = true AND payload IS NULL) OR (deleted = false AND payload IS NOT NULL)`。
- **触发器** `sync_records_before_write`（BEFORE INSERT OR UPDATE）：`server_updated_at := now()`；`deleted=true` 时强制 `payload := NULL`；INSERT 时 `user_id` 为 NULL 则回落 `auth.uid()`。**触发器不做 LWW**；LWW 只在 `push_sync_records` 内完成。
- **RLS**：`sync_records_select_own` / `sync_records_insert_own` / `sync_records_update_own`（`to authenticated`，`user_id = (select auth.uid())`）；**没有 delete 策略**。
- **权限**：`authenticated` 仅 `select, insert, update`；`anon`/`public` 无表权限；无 delete/truncate。
- **不支持直接写表**：客户端只通过 `push_sync_records` 写 `sync_records`。RLS 允许本人直接 insert/update 是 `SECURITY INVOKER` RPC 的前提（不会越权：用户只能动自己的行）；但直接写不经过 LWW 与参数校验，不保证语义，客户端不得使用。删除只用 tombstone，不提供物理删除。
- **不建 key vault 独立表**：加密信封是 `sync_records` 中 `collection='account.secrets', record_id='api_keys'` 的一条普通记录。

### 3.3 函数与权限汇总

| 对象 | 安全属性 | `authenticated` | `anon` / `public` |
| --- | --- | --- | --- |
| `public.push_sync_records(jsonb)` | `SECURITY INVOKER`，`set search_path = ''` | `EXECUTE` | 无 |
| `public.handle_new_user()` | `SECURITY DEFINER`，`set search_path = ''`，仅由 `auth.users` 触发器调用 | 无 `EXECUTE` | 无 |
| `public.profiles_before_write()` | `SECURITY INVOKER`，触发器函数 | 无 `EXECUTE` | 无 |
| `public.sync_records_before_write()` | `SECURITY INVOKER`，触发器函数 | 无 `EXECUTE` | 无 |

- 触发器函数由触发器内部调用，不需要也不应给客户端角色 `EXECUTE`（本地 PGlite 测试已验证撤销后触发器仍正常工作）。
- `schema.sql` 不引用任何服务端特权角色，不含任何密钥。执行者应为项目所有者（Supabase SQL Editor 默认 `postgres`）。

### 3.4 幂等与执行

- `schema.sql` 可重复执行：`create table if not exists`、`create or replace function`、`drop policy/trigger if exists`、`add column if not exists`、`if not exists` 索引、缺失约束才添加、`revoke` 后再 `grant`。重复执行不会清空数据、不会重复策略/触发器（本地测试覆盖：带数据重跑后行数不变、策略仍 6 条、触发器仍 3 个、RPC 可用）。
- 在 Supabase 控制台 **SQL Editor → New query** 全文粘贴 `supabase/schema.sql` → **Run**。预期 `Success. No rows returned`。结尾有 `notify pgrst, 'reload schema'` 促使 PostgREST 刷新缓存。
- 若报 `role "anon" does not exist` / `auth.users does not exist`：当前不在 Supabase 项目 SQL Editor，或项目未初始化 Auth。换到正确项目重跑。

---

## 4. 推送 RPC：`push_sync_records`

### 4.1 请求

```http
POST {SUPABASE_URL}/rest/v1/rpc/push_sync_records
apikey: {publishable/anon key}
Authorization: Bearer {access_token}
Content-Type: application/json

{ "p_records": [
  { "collection": "desktop.chat", "record_id": "chat_abc", "payload": { "...": "完整 ChatRecord" }, "deleted": false, "client_updated_at": "2026-12-27T15:04:05.123Z" },
  { "collection": "android.note", "record_id": "sess:1", "payload": null, "deleted": true, "client_updated_at": "2026-12-27T15:05:00.000Z" }
] }
```

`p_records` 元素字段：

| 字段 | 必填 | 规则 |
| --- | --- | --- |
| `collection` | 是 | JSON string；trim 后非空；长度 ≤ 100 |
| `record_id` | 是 | JSON string；trim 后非空；长度 ≤ 512；**原样保存，不 trim**（幂等键要逐字节一致） |
| `payload` | 条件 | `deleted=false` 时必填且不得为 JSON `null`；`deleted=true` 时忽略，服务端强制存 `NULL` |
| `deleted` | 否 | JSON boolean；缺省或 `null` 视为 `false`；其他类型报错 |
| `client_updated_at` | 是 | ISO-8601 **带时区**字符串（推荐 `Z`）：`YYYY-MM-DDTHH:MM:SS[.fraction](Z|±HH:MM)`；不接受无时区、`infinity`、数字 |

- **单次最多 500 条**：超过整批拒绝（`22023`）。客户端建议每批 ≤ 200 条（桌面已按 ≤200；安卓已按 ≤200），按记录拆批；单个超大记录（如带大量图片快照的会话）单独成批，确保单条请求能完成。
- **原子性**：一次 RPC 调用是一个 SQL 语句/事务；任何一条校验失败则整批回滚（不会部分写入）。客户端修正/拆分后重试即可。

### 4.2 服务端 LWW 规则（逐条）

对 `p_records` 按数组顺序逐条处理（同一批重复键也按顺序）：

1. 新键（该用户无此 `(collection, record_id)`）→ 插入。
2. 已存在 → **仅当 `incoming.client_updated_at >= existing.client_updated_at`** 才覆盖 `payload` / `deleted` / `client_updated_at` / `server_updated_at`。
   - 相等时：**来者覆盖**（`>=`）。
   - 来者较旧：**拒绝**，保留远端较新行（不改 `payload`、`deleted`、`client_updated_at`、`server_updated_at`）。
3. 批内重复键：逐条 LWW。即「保留该批中时刻最大者；时刻相同取数组中靠后者」。
4. `deleted=true` 的来者同样参与 LWW：旧的非删除写入不能复活较新的 tombstone；只有不旧于 tombstone 的新写入才能复活。
5. `server_updated_at` 每次真正插入/覆盖都由 `now()` 重置；被拒绝时不变。

> 时间比较按「时刻」（timestamptz），不按字符串。`2026-12-27T18:00:00+08:00` 与 `2026-12-27T10:00:00Z` 是同一时刻。
> 客户端时钟偏差是 LWW 的固有限制：设备时钟明显领先时，其旧内容可能压过其他设备的新内容。客户端应使用真实 UTC 时间、每次本地修改都更新记录时间戳，并在收到返回值/拉取结果时采用服务端较新行。服务端不做时钟裁剪（返回值即存储值，便于测试确定性）。

### 4.3 返回

返回 **本次输入键（去重后）对应的当前行**，按 `collection ASC, record_id ASC` 排序；包含：
- 被接受的新行/覆盖行；
- **因远端较新而被拒绝**的键所保留的远端行；
- `deleted=true` 被规范化后的行（`payload=null`）。

返回列为 `sync_records` 全列（`user_id, collection, record_id, payload, deleted, client_updated_at, server_updated_at`）。PostgREST 以 JSON 数组返回；空输入 `[]` 返回 `[]`。

```json
[
  { "user_id": "…", "collection": "desktop.chat", "record_id": "chat_abc",
    "payload": { "…": "完整 ChatRecord" }, "deleted": false,
    "client_updated_at": "2026-12-27T15:04:05.123+00:00",
    "server_updated_at": "2026-12-27T15:04:06.011+00:00" }
]
```

- 返回的 `client_updated_at` 可能序列化为 `+00:00` 形式（不一定是 `Z`）；**按时刻解析比较，不要按字符串比较**（安卓用 `OffsetDateTime.parse(s).toInstant()` 或容错解析，见 §13.2）。
- 客户端对返回行：若与服务端保存的推送状态一致（同 `client_updated_at` 时刻、同 `deleted`、同 payload 内容）→ 更新本地快照元数据；若不同（说明被 LWW 拒绝并返回了远端较新行）→ **以返回行为准应用/合并到本机**，再更新元数据。若返回行 payload 无法被本机解析（版本不兼容等）→ 不覆盖本地、不标记已同步，记录错误，稍后重试/提示升级；不要静默丢数据。
- 本函数显式 `order by collection, record_id` 返回；客户端仍应以键匹配，不依赖顺序。

### 4.4 错误

| 情形 | SQLSTATE | 预期 HTTP（PostgREST） | 客户端处理 |
| --- | --- | --- | --- |
| 未登录/令牌无效（`auth.uid()` 为空） | `28000` `not_authenticated` | 401/403 | 刷新一次；仍失败要求重新登录；保留本地待同步数据 |
| anon/无权限调用 RPC | `42501` | 401/403 | 未登录不调用；已登录则检查 token 是否过期/项目是否执行过 schema |
| 参数校验失败（非数组、超 500、缺字段、超长、时间格式错等） | `22023` `invalid_argument: …` | 400 | 视为客户端/数据问题：不盲目重试；保留本地；记录内部错误；给用户通用失败提示并允许重试/反馈 |
| 批内某条约束失败 | 如 `23514` | 400/409 | 同上；整批未写入，修正后重试 |
| 网络/超时/5xx | — | — | 指数退避重试（带抖动），不丢本地，状态显示失败可重试 |

客户端**不要**向最终用户直接展示 `invalid_argument: p_records[3].payload ...` 这类英文 SQL 细节；记录到内部日志（不含 payload/key），UI 显示本地化的通用错误（如「同步失败，请稍后重试」）。

---

## 5. 拉取：`GET /rest/v1/sync_records`

```http
GET {SUPABASE_URL}/rest/v1/sync_records?select=collection,record_id,payload,deleted,client_updated_at,server_updated_at&order=collection.asc,record_id.asc&limit=500&offset=0
apikey: {key}
Authorization: Bearer {access_token}
```

- RLS 自动限定为本人；无需也不能传 `user_id` 过滤（传了也只会返回本人行；不要依赖它）。
- **分页循环**：`limit=500`，`offset` 从 0 递增，直到某页返回行数 < 500（或为空）。不要把 500 当总量上限；不要只取第一页。分页期间若有并发写入，可能重复/漏掉边界记录，下一轮同步会收敛；**offset 分页 + 排序稳定**已满足个人规模。客户端可设最大页数保护（如 200 页）并在异常时报告。
- 返回包含 tombstone（`deleted=true, payload=null`）；不可用 `deleted=eq.false` 过滤。客户端按 `collection`/`record_id` 建远端映射。
- **忽略不认识的 `collection`**（保留在服务端，不要删除/报错）；对认识的 collection 校验 payload 形状，无法解析时按 §11 处理（不覆盖本地、不标记已同步）。
- 所有时间字段按时刻解析（见 §13.2）。`server_updated_at` 仅诊断。
- 无需拉取 `user_id`；`select` 可不含它。若要调试可加上。
- 客户端可把拉取与推送串行在一个同步周期内（推荐），避免并发写冲突；手动「立即同步」也应串行化/去抖。

---

## 6. Auth 与 `profiles` REST

### 6.1 Auth 端点（客户端直连 `/auth/v1`）

| 操作 | 请求 | 成功返回 / 说明 |
| --- | --- | --- |
| 注册 | `POST /auth/v1/signup`，body `{ "email", "password", "data": { "display_name": "昵称" } }` | 关闭 Confirm email 时返回 `{ access_token, refresh_token, expires_in, user }`（`user.id` 即 uid，`user.email`）；同时触发器已建 profile。若项目仍开着验证，返回 `user` 无 session → 客户端提示检查邮箱/请管理员关闭 Confirm email（按部署要求应关闭） |
| 登录 | `POST /auth/v1/token?grant_type=password`，body `{ "email", "password" }` | `{ access_token, refresh_token, expires_in, expires_at?, user }` |
| 刷新 | `POST /auth/v1/token?grant_type=refresh_token`，body `{ "refresh_token" }` | 新的 `access_token`、`refresh_token`（可能轮换）、`user` |
| 退出 | `POST /auth/v1/logout`，Bearer access token | 204；本地清除会话 token；**保留本地数据与元数据**（仍绑定该 user id） |
| 当前用户 | `GET /auth/v1/user`，Bearer access token | `{ id, email, user_metadata: { display_name }, ... }` |

- 会话存储：桌面 Electron 优先 `safeStorage` 加密 refresh token（或等效安全存储），Web fallback `localStorage`（文档说明）；安卓用 Keystore/EncryptedSharedPreferences 或等效。**密码、同步口令、派生密钥不得明文写入磁盘或日志**。
- 昵称：注册时放 `data.display_name`；之后改昵称只改 `profiles.display_name`（不影响 auth `user_metadata`；UI 以 `profiles` 为准，缺失时回退 auth 元数据/邮箱前缀）。
- 忘记密码（本期）：**不采购短信/不做自助找回**；由项目管理员在 Supabase 控制台 → Authentication → Users 选中用户 → 重置密码/发送重置邮件入口（不同版本菜单名不同）；若未配置邮件服务，管理员可由技术同事在 SQL Editor 用 bcrypt 更新 `auth.users.encrypted_password`（`extensions.crypt(新密码, extensions.gen_salt('bf', 10))`，管理员操作，见 `docs/account-sync-setup.md`）；或删除该用户后重新注册（会丢失该账号云端数据；本地数据不受影响）。客户端忘记密码页给指引文案即可。
- 退出后的本地数据：保留并继续本地可用；见 §8.5 账号隔离。

### 6.2 `profiles` 读写

```http
GET {SUPABASE_URL}/rest/v1/profiles?id=eq.{uid}&select=id,email,display_name,created_at,updated_at
Authorization: Bearer {access_token}
```

```http
PATCH {SUPABASE_URL}/rest/v1/profiles?id=eq.{uid}
Prefer: return=representation
Content-Type: application/json

{ "display_name": "新昵称" }
```

- GET 只返回本人行（RLS）。PATCH 只改自己的行；`updated_at` 由触发器自动设为 `now()`（客户端也可带 `updated_at`，但触发器覆盖；无需携带）。
- `id`/`created_at` 被触发器冻结，不能篡改；客户端也不应尝试改 `email`（`profiles.email` 仅展示快照；权威邮箱读 auth user）。
- PATCH 他人 id：RLS 使其影响 0 行（返回 `[]`/204 无数据），不会报数据泄露。
- 若 profile 缺失：客户端可在登录后 `POST /rest/v1/profiles`，body `{id: uid, email, display_name}`（RLS insert 仅允许 `id = auth.uid()`）；或忽略（下次登录触发器已补？注意触发器只在 auth.users INSERT 时触发，历史缺失需手动插入/回填）。正常新项目不会缺失。

错误码（Auth，常见）：

| 场景 | 错误 code / HTTP | 建议中文提示 |
| --- | --- | --- |
| 邮箱已注册 | `user_already_exists` / `email_exists`（4xx） | 该邮箱已注册，请直接登录或换一个邮箱 |
| 邮箱或密码错 | `invalid_credentials`（400） | 邮箱或密码不正确 |
| 邮箱未验证（项目仍开 Confirm email） | `email_not_confirmed`（400） | 账号尚未验证；请管理员在 Supabase 关闭 Confirm email 后重试/查收邮件 |
| 密码太弱 | `weak_password`（422，`reasons`） | 密码太短/太简单：至少 6 位（建议更长的字母+数字组合）；具体以项目密码策略为准 |
| 邮箱格式无效 | `email_address_invalid`（400） | 邮箱格式不正确 |
| 注册被关闭 | `signup_disabled`（403） | 当前项目未开放注册，请联系管理员 |
| 频率限制 | `over_request_rate_limit` / `over_email_send_rate_limit`（429） | 操作过于频繁，请稍后再试 |
| 刷新令牌失效 | `invalid_grant` / `refresh_token_not_found` / `refresh_token_already_used`（400） | 登录已过期，请重新登录（本地数据保留） |
| 网络错误/超时 | — | 网络不可用，请检查网络后重试（本地数据保留） |

> 早期面向自己/朋友，可给出较具体的注册错误；若以后公开，建议对「邮箱已注册」用更中性的提示以防枚举。文案需走桌面 i18n（中英双语），安卓中文。

---

## 7. 同步集合与载荷

| collection | record_id | payload | client_updated_at | 删除语义 |
| --- | --- | --- | --- | --- |
| `desktop.chat` | `chat.id` | 完整 `ChatRecord` JSON（原生格式：messages/tree/turns/sideChats/settings/imageSnapshots 等，原样） | `record.updatedAt`（ISO） | `deleted=true` tombstone |
| `desktop.settings` | `settings` | 脱敏后的 `settings.json` 对象（见 7.2） | 本地保存时间/mtime（ISO） | **不产生 tombstone**；本机无 settings 文件不等于删除 |
| `desktop.graph` | 相对 `data/graph/` 的 POSIX 路径（`/` 分隔） | `{ "content": "<UTF-8 文本>" }` | 文件 mtime（ISO） | 本地文件被删除 → tombstone；排除文件不产生 tombstone |
| `android.session` | `session.id` | 完整 `Session` JSON（原生格式，含 `updatedAt`、messages、plan、answers、draft 等） | `session.updatedAt`（epoch ms → ISO UTC） | `deleted=true` tombstone |
| `android.note` | `note.id` | 完整 `NotePoint` JSON（含 `updatedAt`） | `note.updatedAt`（epoch ms → ISO UTC） | `deleted=true` tombstone |
| `android.settings` | `settings` | `{"provider","base_url","model","asr":{"engine":"deepseek_cloud"}}` 等非密钥字段 | 本地保存时间（ISO） | **不产生 tombstone**；未保存过不写 |
| `shared.conversation` | canonical `id`（`desktop:<chatId>` / `android:<sessionId>`） | canonical v1 对象（见 7.7） | 会话 `updatedAt`（ISO） | 对应会话/要点删除 → tombstone |
| `shared.review_item` | `desktop:graph:<nodeId>` 或 `android:note:<noteId>` | 完整 ReviewItem v1（见 7.9） | `item.updatedAt`（ISO UTC） | `deleted=true` tombstone；本机 `suppressedIds` 阻止自动重建 |
| `shared.review_settings` | `settings` | ReviewSettings v1（`quiz`/`review`/`overrides`，见 7.10） | 本机显式保存时间 `settingsSavedAt`（epoch ms → ISO UTC） | **不产生 tombstone**；远端 tombstone 忽略 |
| `account.secrets` | `api_keys` | 加密信封对象（见 §9） | 上次写入时间（ISO） | **不产生 tombstone**；重设口令=覆盖；忽略远端 tombstone |

通用规则：
- 所有 `client_updated_at` 上传前转 ISO-8601 UTC（`Z`）；安卓本地保留 epoch 毫秒 Long，上传/比较前 `Instant.ofEpochMilli(ms).toString()`，拉取后解析回毫秒。没有可靠时间时用合理迁移时间（如会话 `updatedAt` 缺失则 `createdAt`，再缺用迁移当时时间）；**不要统一用 1970**（会导致永远无法覆盖）。
- `deleted=true` 时 `payload` 传 `null`（或省略），服务端强制存 `NULL`。
- 删除 = tombstone，不调用物理删除。
- `collection` 集合名当前为上表（含 2026-12-29 增补的复习集合）；服务端对 `collection` 只做长度/空白校验、不限制取值（客户端忽略不认识的集合，保证向前兼容）。**不要**把不同集合的语义混用（例如把 settings 放进 desktop.chat）。
- 所有集合均为**整条记录 LWW**（非字段级合并）；唯一例外是 `account.secrets` 在写入前由客户端先解密密文做键级合并（仍整包 LWW，见 §9）。
- 复习集合（2026-12-29 增补）的详细语义见 §7.9/§7.10；服务端无需任何变更，也无需重新执行 `schema.sql`。`shared.review_item` 为可删除集合；`shared.review_settings` 与 settings 同类，不产生 tombstone。

### 7.1 `desktop.chat`

- `record_id` = `chat.id`；payload = `data/chats/<id>.json` 的完整 `ChatRecord` 对象（保持原生格式，包含 `messages`、`tree`、`turns`、`sideChats`、`settings`、`imageSnapshots`、`version` 等）。桌面↔桌面同步/恢复本机完整数据；安卓不读取 `desktop.chat`（跨端只读用 `shared.conversation`）。
- `client_updated_at` = `record.updatedAt`（ISO-8601）。删除会话时推送 `deleted=true` tombstone（并同时 tombstone 其 canonical，见 7.7）。
- 解析失败/暂不可读的文件 → 跳过并报告，不要把它当删除；不要产生 tombstone。
- 载荷包含完整对话与图片快照（可能较大）：单独成批推送；会话与 canonical 是两个独立记录（都需同步）。

### 7.2 `desktop.settings`

- `record_id` = `settings`；payload = 脱敏后的 `settings.json` 对象；`client_updated_at` = 本地保存时间（或文件 mtime）。
- **不上传的内容**：
  - 设备本地字段（lead 已确认）：`customProvider.credentialBindingId`（服务端生成的绑定 nonce，复制到别机可能导致误判已绑定）、`agent.fileAccess`（本机绝对路径/目录策略，整段不同步）、`agent.prompts`（引用本机提示词覆盖文件的开关）。
  - 任何敏感键：`auth.json` 内容**绝不**进入 settings；用递归兜底过滤：键名（小写）匹配 `api[_-]?key|apikey|secret|token|password|passwd|credential|oauth|authorization|private[_-]?key|cookie|session` 的字段一律剔除（含嵌套）。**例外（桌面实现）**：纯标识符映射（`agent.tools`、`records`、`agent.models`、`customProvider.overrides` 等以用户/工具/模型 id 为键的 map）不按敏感键名过滤其键，避免误删正常配置；这些 map 的值仍需通过同一递归检查。
  - 未知顶层段：上传/应用时仅处理当前已知顶层段（`version, general, dictation, claudeCode, antigravity, agent, models, customProvider, appearance, graph, records, compaction`），其余只留本机、不上传不应用，防止未来字段意外泄漏。应用远端时同样只覆盖已知顶层段。
  - `customProvider.credentialBindingId` 仅当符合现有 sanitizer 形状（32 位小写 hex）才作为本机设备字段保留；真实值满足。
  - **复核结论（当前 settings schema）**：除上述 3 项外，没有其他本机绝对路径/设备标识/凭据引用。`appearance.background`/`colors` 是 hex 颜色；`appearance.fontFamily` 是字体名（非路径；目标机器没有该字体时回退，可同步）；`agent.tools`/`graph`/`records`/`compaction`/`models` 为普通偏好；`customProvider.baseUrl` 与 `dictation.customBaseUrl` 是自定义端点 URL（BRIEF 明确同步；已由现有 sanitizer 拒绝内嵌凭据/query/hash）。**提示**：若端点是 `localhost`/局域网地址（如 `http://127.0.0.1:11434`），同步到另一台机器后通常不可用，用户需在本机改回可用地址；这是预期，不是 bug。
- 应用远端 settings 时：只覆盖「可同步字段」，**保留本机当前的三项设备字段**（`customProvider.credentialBindingId`、`agent.fileAccess`、`agent.prompts`）以及本机未知字段；不要把远端缺失的字段覆盖成本机缺失。写回本机 `settings.json` 原子写入。
- 上传资格：**只有本机确实存在 settings 文件且用户保存过/非出厂默认值**才作为上传候选。新安装/空数据即使用默认值创建了文件，也不得推送覆盖云端较新设置（视为 clean；拉取远端后应用）。合并/冲突仍按 LWW（见 §8.4）。
- 不产生 tombstone：本机没有 `settings.json` 不代表删除云端设置；不要因此推送 `deleted=true`。
- 远端若出现 `desktop.settings` tombstone（正常客户端不会产生，仅异常/旧数据）：**本机有设置时不删除、不自动回推、不报冲突**（保持本机设置与原快照）；本机无设置时仅记录 tombstone 快照，不创建设置文件。与 §8.2 的「settings 无 tombstone」一致。

### 7.3 `desktop.graph`

- 只同步 `data/graph/` 下的普通 UTF-8 文本文件（相对路径作为 `record_id`，统一 `/` 分隔；payload `{ "content": "<文本>" }`；`client_updated_at` = 文件 mtime）。
- **收录**：`nodes.jsonl`、`chains.jsonl`、`sessions.jsonl`、`coverage.jsonl`、`format.json`、`render-settings.json`、`positions.json`、`source-organization.json` 以及 `data/graph/` 下其他普通 UTF-8 文本文件（含子目录）。
- **排除**：
  - `data/graph/sources.json`：含 `NotesSource.filePath`（**本机绝对路径**）与基于路径 hash 的 `src_` id，跨设备无意义且泄露本机路径。**不上传、不拉取、不因它产生 tombstone；本机保留**。换机后「笔记来源」的本机源文件链接不会跟随；知识图谱节点/链/会话覆盖等其余内容仍同步。删除 `sources.json` 也不会在云端生成 tombstone。
  - 以 `.` 开头的文件/目录/隐藏名；临时/编辑器残留：`.tmp-<uuid>`、`*.tmp`、`*.temp`、`*.part`、`*.bak`、`*.swp`、`*.swo`、`*.lock`、`*~`（原子写入残留）；二进制/非法 UTF-8/含 NUL 的文件；符号链接（不跟随）。
  - 单文件 > **8 MiB** 的文本不参与同步（防止异常大文件拖垮同步；正常图谱文本远小于此）。
  - 路径/文件名不安全：绝对路径、`..`、反斜杠、Windows 非法字符（`<>:"|?*` 及控制字符）、Windows 设备名（`CON`/`PRN`/`AUX`/`NUL`/`COM1`…`LPT9`）、尾随点或空格、空路径/空段。
  - 其他经复核的图谱数据：`nodes.jsonl`/`chains.jsonl`/`sessions.jsonl`/`coverage.jsonl` 的 provenance 只存 `chatId`/`messageId` 或 `src_<hash>` 来源 id，**不含绝对路径**；`source-organization.json` 仅有显示名/文件夹与可选的 picker-相对 `importPath`（相对目录，不是绝对路径）；`format.json`/`render-settings.json`/`positions.json` 为版本/渲染/布局数据。均无本机绝对路径。
- 拉取应用：把 `payload.content` 原子写入 `data/graph/<record_id>`（创建必要父目录），并把本地 mtime 设为远端 `client_updated_at`（保持 mtime 语义一致）；**路径安全**：远端 `record_id` 与本地扫描使用**同一套**校验（拒绝绝对路径、`..`、反斜杠、Windows 非法字符/设备名、尾随点/空格、空段等），并确认解析后路径仍在真实 `data/graph` 目录内、不跟随符号链接；不安全的远端记录忽略并报错，不写入。远端 tombstone → 删除本机对应文本文件（仅当是受同步的普通文件；不动 `sources.json` 与被排除文件），并记元数据。
- 本地文件被删除（用户/程序删除受同步的文本文件）→ 推送 tombstone；本地缺失且无历史元数据（新设备）→ 不推送、不 tombstone，只拉取。
- 注意：`desktop.graph` 只做桌面↔桌面的图谱文本同步；知识图谱不做跨平台同步（安卓不读）。
- 本机 `data/graph/render-settings.json` 会同时在 `desktop.settings` 的 `graph` 段与图谱文件里出现（前者是 `graph.enabled/rendering/...`，后者是渲染控件），语义不同、各自按集合同步，互不覆盖。

### 7.4 `android.session`

- `record_id` = `session.id`；payload = 完整 `Session` JSON（原生 kotlinx.serialization 形状：`id, mode, title, goal, background, referenceNoteIds, createdAt, updatedAt, messages, plan, answers, draft, questionIds` 等），保持原生格式与字段；桌面不读取。
- `client_updated_at` = `session.updatedAt`（epoch ms → ISO-8601 UTC）。`createdAt` 等 payload 内时间继续用 Android 原生 epoch ms（**注意：canonical 内时间不同，必须是 ISO 字符串，见 7.7**）。
- 删除会话 → tombstone（并 tombstone 其 canonical；`android.note` 是否随之删除由安卓本机逻辑决定，若删除则各自 tombstone）。
- 首次登录把本机全部历史会话作为候选上传；新设备空数据只拉取恢复。

### 7.5 `android.note`

- `record_id` = `note.id`；payload = 完整 `NotePoint` JSON（`id, sessionId, sessionTitle, sessionCreatedAt, title, content, createdAt, updatedAt`）。
- 安卓需维护 `updatedAt`（旧数据迁移时补：已有则用，否则用 `createdAt` 或迁移当时时间，不能 1970）。`client_updated_at` = `note.updatedAt`（epoch ms → ISO）。
- 删除要点 → tombstone。

### 7.6 `android.settings`

- `record_id` = `settings`；payload 固定形状（安卓已确认）：

```json
{ "provider": "DEEPSEEK", "base_url": "https://api.deepseek.com", "model": "deepseek-chat", "asr": { "engine": "deepseek_cloud" } }
```

- `provider` ∈ `DEEPSEEK|QWEN|KIMI|ZHIPU|SILICONFLOW|OPENAI|CUSTOM`（以安卓现有枚举为准）；`asr` 只放非密钥的语音设置。**绝不包含** `api_key`、`deepseek_asr_key`、token 或任何密钥材料（密钥只走 `account.secrets`）。
- 仅用户显式保存过（`savedAt > 0`）才写；新安装默认值不推送、不覆盖云端。无 tombstone。`client_updated_at` = 保存时间。

### 7.7 `shared.conversation` — 跨平台只读 canonical v1

**形状（严格 v1，桌面与安卓必须一致）**：

```json
{
  "schemaVersion": 1,
  "id": "desktop:chat_abc" ,
  "sourcePlatform": "desktop",
  "sourceSessionId": "chat_abc",
  "title": "会话标题",
  "mode": "learn",
  "createdAt": "2026-12-27T10:00:00.000Z",
  "updatedAt": "2026-12-27T10:30:00.000Z",
  "messages": [
    { "id": "msg_1", "role": "user", "createdAt": "2026-12-27T10:00:01.000Z", "markdown": "……" },
    { "id": "msg_2", "role": "assistant", "createdAt": "2026-12-27T10:00:05.000Z", "markdown": "……" }
  ]
}
```

| 字段 | 规则 |
| --- | --- |
| `schemaVersion` | 固定 `1`（数字）。遇到 >1 视为不认识的版本：跳过/只读降级，不崩溃、不覆盖 |
| `id` | `desktop:<chatId>` 或 `android:<sessionId>`；`record_id` 必须与之一致 |
| `sourcePlatform` | `"desktop"` \| `"android"` |
| `sourceSessionId` | 各自原生会话 id（不含前缀） |
| `title` | 会话标题；空则用合理默认（如「未命名会话」/「Untitled」） |
| `mode` | `"learn"` \| `"practice"` \| `"unknown"`。桌面：`teach`/缺省→`learn`，`practice`→`practice`，插件/其他会话类型→`unknown`；安卓：`LEARN`→`learn`、`PRACTICE`→`practice`、未知→`unknown` |
| `createdAt` / `updatedAt` | **ISO-8601 UTC 字符串**（`Z`），来自会话时间；安卓由 epoch ms 转换（`Instant.ofEpochMilli(...).toString()`） |
| `messages[]` | 仅学习者可见的 `user` / `assistant` 正文消息；`id`、`role`（仅 `user`\|`assistant`）、`createdAt`（ISO-8601 UTC 字符串）、`markdown`（按 Markdown 渲染的文本） |
| `notePoints`（可选） | `[{ "title": "...", "content": "..." }]`；安卓可附当前知识要点；桌面本期不写、可忽略/渲染；**未知/缺失字段必须被忽略，不得导致失败** |

- **渲染**：两端都按 Markdown 渲染 `messages[].markdown`（桌面用现有 Markdown 渲染器；安卓用 `MarkdownText`）；不依赖跨端结构化题卡。列表项显示标题、来源（电脑/手机）、模式、更新时间；「云端会话」列表读取 `shared.conversation` **全部**（两平台都显示，带来源标识）；点击进入只读详情。
- **只读**：不修改对方平台的原生会话；不提供跨端继续作答/提问；桌面本机列表仍只显示本机原生会话，安卓首页/要点/设置仍用本机数据。

**桌面 → canonical**（由 desktop-account 实现，参考已确认）：
- 只包含学习者当前可见的正文/卡片；**不得**包含 reasoning/thinking、原始工具调用/私有参数、未作答的正确答案/解析/参考答案、其他会话/侧会话（sideChats）私有内容、图片二进制等内部数据。
- 复用现有 learner-visible 投影（`session-markdown` 等）：能可靠提取的计划、题卡/作答、笔记转成可读 Markdown；无法可靠转换的桌面专属插件/画布/PDF 标注等，用简短占位提示（如「（此内容为桌面端专属插件交互，此处仅显示摘要/占位。）」），不泄露内部数据。
- 未作答的题只显示题干/选项（不显示正确答案、解析、参考答案）；已作答的题可显示用户作答与正误/反馈/解析中学习者可见的部分。
- 不写未知扩展字段；不含 `notePoints`。
- 桌面迁移实现（已核对）：`record_id === canonical.id`（`desktop:<chatId>`）；`markdown` 复用现有 learner-visible 导出，小节标题沿用现有英文（`### Learner` / `### Teacher` / `### Quiz` / `### Question` / `### Problem` / `### Concluded` / `### Learning plan`），两端按 Markdown 原样渲染；图片/侧会话/插件/画布等用短占位；`mode` 插件会话→`unknown`；`parseCanonicalConversation` 忽略未知字段，`schemaVersion !== 1` 跳过（不崩溃、不覆盖）。
- 删除/ tombstone 边界：桌面**只**为本机会话（或本机曾有同步快照的 `desktop:*` canonical）发 tombstone；不对 `android:*` 或其他桌面设备独有的 `desktop:*` 记录发 tombstone（避免误删他端）。安卓同理：只对自己的 `android:*`。

**安卓 → canonical**（由 android-lead 实现，参考已确认）：
- `lh-plan` → 步骤清单；`lh-question` → 题干/选项；已作答才显示用户答案、正误、正确答案、解析；简答题仅 AI 已点评后显示参考答案/解析；`lh-notes` → 要点清单。
- **未作答的题绝不输出 `answer`/`reference`/`explanation`**；不输出 reasoning/原始 JSON/错误内容；用户作答消息、AI 点评正文保留；`notePoints` 取该会话当前要点库（`{title, content}`）。

**生命周期**：
- 首次登录：为现有历史会话回溯生成并上传 canonical（`client_updated_at` = 会话 `updatedAt`）。
- 会话新增/修改：更新对应 canonical（更新时间戳与 payload；`client_updated_at` = 会话 `updatedAt`）；若 7.7 的 payload 与上次相同，可跳过推送（按 hash 判定）。
- 会话删除：对 canonical 推 tombstone（`deleted=true, payload=null, client_updated_at=now`）。
- 冲突：同 id LWW；另一台设备收到云端 tombstone 只影响 canonical 云列表，不改本机原生会话。若本机会话仍存在而云端 canonical 被删（例如另一端删除了会话），按 §8 的 LWW 规则：本机 canonical 若无更新则采用远端 tombstone；若本机会话后来有修改（updatedAt 更新），会生成新 canonical 重新出现。

### 7.8 `account.secrets`

- `record_id` = `api_keys`；payload = 信封对象本身 `{v, alg, kdf, iterations, salt, iv, ciphertext}`；`client_updated_at` = 上次写入时间；**客户端不产生 tombstone**；未解锁/未设置口令不写；未知版本不覆盖。详见 §9。
- 远端若出现 `account.secrets` tombstone（异常/旧数据；正常客户端不产生）：客户端将其视为「云端无 vault」——**不报冲突、不删除本机 Key**；已解锁且已配置的设备可按本机 Key 用缓存 `(salt, iterations)` 重建云端 vault（桌面实现如此；不视为违反「忽略 tombstone」，因为没有删除任何本机数据）。未解锁/未配置的设备仅保持锁定/未设置，不写入。

### 7.9 `shared.review_item` — 复习条目（2026-12-29 增补）

- **用途**：桌面与 Android 共享的 FSRS-6 复习队列，每条对应一个知识点；调度、日历、提醒与自评的产品语义见 `docs/review-and-quiz.md`。本条只定义同步契约。
- **record_id / id**：`desktop:graph:<nodeId>`（`origin="desktop"`）或 `android:note:<noteId>`（`origin="android"`）；`payload.id` 必须等于 `record_id`，且 `origin`/`sourceId` 与 id 前缀一致。不合法、缺字段或 `schemaVersion !== 1` 的远端记录**不应用、不覆盖本地、不产生 tombstone**（保守忽略）。
- **payload（完整 ReviewItem v1，按收到原样保存以保持跨端 hash 一致；以下为形状示意）**：

```jsonc
{
  "schemaVersion": 1,
  "id": "desktop:graph:<nodeId>",            // 或 android:note:<noteId>
  "origin": "desktop",                       // "desktop" | "android"
  "sourceId": "<nodeId>",                    // 与 id 的固定前缀一致
  "sourceSessionId": "<chatId>",             // 或 null
  "sourceTitle": "<会话标题>",                // 或 null
  "title": "<知识点标题>",
  "content": "<知识点内容/陈述>",
  "createdAt": "ISO-8601 UTC",
  "updatedAt": "ISO-8601 UTC",               // 也是 client_updated_at
  "fsrs": {
    "due": 0,                                // 本地日历日 00:00 的 epoch ms
    "dueDay": "YYYY-MM-DD",                  // 本地日历到期日（日历/提醒依据）
    "stability": 0, "difficulty": 0,
    "elapsed_days": 0, "scheduled_days": 0,
    "reps": 0, "lapses": 0, "learning_steps": 0,
    "state": 0,                              // 0 新卡 / 1 学习中 / 2 复习 / 3 再学习
    "last_review": null                      // epoch ms 或 null
  },
  "suspended": false,
  "snoozeUntil": null,                       // ISO 或 null
  "history": [
    { "at": "ISO-8601 UTC", "rating": 1, "questionCount": 0, "correctCount": 0,
      "sessionId": null, "dueBefore": "YYYY-MM-DD", "dueAfter": "YYYY-MM-DD" }
  ]
}
```

- 本端自评追加时 `history` 最多保留 50 条（超出丢弃最旧；远端 payload 按原样保存），`rating` 为 1–4；`history` 随条目一起同步。`snoozeUntil` 随条目同步；今日已发摘要/稍后已通知标记（本机 localStorage）不在此 payload 内。`suppressedIds`、`sessions` 映射、`reconcileInitialized`、`syncReset`、`settingsSavedAt` 也都是本机状态，不上云。
- **两端可读写 / LWW**：`client_updated_at = item.updatedAt`（ISO UTC）；本地更新严格单调（`max(floor(now), previous + 1)`）。自评/暂停/稍后/移除/覆盖等均改整条记录，整条 LWW、不做字段级合并；服务端按 `>=` 处理，客户端对拉取/推送返回的较新行按 §8 采用。
- **来源**：桌面本机只自动收录/新增 `desktop:graph:*`（来源为知识图谱命题，图谱多行合并语义与 `getGraph` 派生节点一致）；Android 本机只产生/对账 `android:note:*`。`android:note:*` 同步到桌面后作为只读来源保留（桌面不按图谱对账改写或重建它），可按桌面通用条目操作（暂停/稍后/出题覆盖/移除）修改并随整条 LWW 回传。
- **删除**：本机移除条目 → 推 `deleted=true, payload=null, client_updated_at=now` tombstone；同时把 id 记入本机 `suppressedIds`、删除该知识点的本机会话映射，自动收录不再重建（手动重新加入会清 suppress，按新卡排期）。采用远端 tombstone 时同样删除本机条目、加入 suppressed、删除会话映射。仅首次见到 tombstone（本机无条目、无快照）时只记录 tombstone 快照并 suppress，**不把 tombstone 推回**。本地较新的 live 可复活较旧远端 tombstone；较旧的本地 live 会被较新 tombstone 覆盖。云端 tombstone 沿用既有语义保留（不物理删除），客户端保留 tombstone 快照。
- **损坏恢复**：`data/review/state.json` 损坏时先备份再保守恢复；恢复后的空队列带 `syncReset`，同步引擎先忘掉 `shared.review_item` 的旧快照再重新拉取，**不会把云端条目误推 tombstone**；文件存在但不可读时以 `local_io` 阻塞同步（桌面实现见 `docs/account-sync-desktop.md` §6）。
- **无需迁移**：复用 `sync_records` / `push_sync_records` / RLS；`collection` 不设白名单，不需要重新执行 SQL。同步无实时推送，触发节奏沿用既有 45 秒/聚焦/本地变更/手动。

### 7.10 `shared.review_settings` — 出题/复习设置（2026-12-29 增补）

- `record_id` = `settings`；payload = ReviewSettings v1（设置类记录，形状示意）：

```json
{
  "schemaVersion": 1,
  "quiz": { "difficulty": "adaptive", "probeCount": 3, "checkCount": 1, "perPointCount": 2, "practiceCount": 5 },
  "review": { "autoEnroll": true, "reminderEnabled": true, "reminderTime": "20:00", "dailyNewLimit": 20 },
  "overrides": { "desktop:graph:<nodeId>": { "questionCount": 2, "difficulty": "standard" } }
}
```

- **共享范围**：出题默认（摸底/每步检查/每知识点/自由练习/难度）、复习默认（自动收录/提醒开关与时间/每日新任务上限）与知识点单独覆盖（`overrides`，键为 `desktop:graph:*` / `android:note:*` 条目 id）。**本次会话覆盖不进入本记录**：桌面冻结在 `ChatRecord.study`（随 `desktop.chat`），Android 冻结在会话 `study`（随 `android.session`）。
- **上传门槛**：只有本机**显式保存过**（`settingsSavedAt > 0`，即 `client_updated_at` 有效）才推送；新安装/未保存过的默认值不推、不覆盖云端。`settingsSavedAt` 是本机单调时间戳（`max(floor(now), previous + 1)`）；采用远端设置后把它设为远端时间；未保存（0）时只拉取、不推送。`settingsSavedAt` 不在 payload 内。
- **LWW 与删除**：整条记录 LWW（`overrides` 整体替换，`quiz`/`review` 随记录整体走）；`client_updated_at` = 本地保存时间。**不产生 tombstone**；远端若出现 `shared.review_settings` tombstone：本机有已保存设置时忽略（不删除、不覆盖、不自动回推），本机未保存过时仅记录 tombstone 快照，不创建本地设置。未知字段丢弃，非法值回退默认；`schemaVersion !== 1` 的远端记录忽略。`autoEnroll` 由关到开会重置本机 `reconcileInitialized`，重新按存量入队。
- **设备本地**：提醒时刻按各端本地时区解释；今日已发/稍后已通知标记（localStorage）、`closeToTray`/`launchAtLogin`（桌面 `<userData>/review-device.json`）不参与同步。
- **无需迁移**：服务端不感知 payload 字段，复用现有表/RPC/RLS；不需要重新执行 SQL。

---

## 8. 客户端同步引擎（参考算法，语义要求）

### 8.1 本地同步元数据（不上传、不随账号数据同步）

- 桌面：`data/.account-sync.json`（desktop-account 已定，示例）：

```json
{
  "version": 1,
  "userId": "<bound auth uid>",
  "email": "…",
  "boundAt": "ISO",
  "lastSyncedAt": "ISO",
  "records": {
    "desktop.chat": { "chat_abc": { "clientUpdatedAt": "ISO", "hash": "sha256…", "deleted": false } },
    "desktop.settings": { "settings": { "clientUpdatedAt": "ISO", "hash": "…", "deleted": false } },
    "shared.review_item": { "desktop:graph:n_…": { "clientUpdatedAt": "ISO", "hash": "…", "deleted": false } },
    "shared.review_settings": { "settings": { "clientUpdatedAt": "ISO", "hash": "…", "deleted": false } }
  },
  "vault": {
    "configured": true,
    "lastKeysHash": "…",
    "lastVaultNames": ["DEEPSEEK_API_KEY", "OPENAI_API_KEY"],
    "lastEnvelopeHash": "…",
    "lastEnvelopeClientUpdatedAt": "ISO",
    "salt": "<base64 16B，仅参数，非密钥>",
    "iterations": 600000
  }
}
```

> `vault` 只保存键名/哈希/口令参数（salt/iterations），**不保存明文 Key、口令或派生 key**；派生 key 只在内存（或安全存储缓存）中按 `(salt, iterations)` 关联；`lastVaultNames` 仅用于 UI/变更检测。

- 安卓：等价的私有 JSON / SharedPreferences（键含 userId、每记录 `{clientUpdatedAt, hash, deleted}`、vault 状态）。
- `hash` = 对 payload 的规范化 JSON 做 SHA-256（删除/ tombstone 用常量如 `"deleted"`）；只用于本地变更检测，**不上云、不作安全用途**。`vault` 的 salt/派生缓存按 §9 管理。
- 元数据文件原子写入；损坏/缺失时按「首次登录」保守处理（空设备只拉取；有本地数据则先合并询问），不要因元数据损坏而把旧账号数据上传到新账号（userId 校验优先）。

### 8.2 每个集合的「脏」判定与删除语义

对每个集合的每条本地记录，比较「当前本地状态」与元数据快照：

| 情况 | 是否上传候选 |
| --- | --- |
| 本地记录存在，元数据无此键 | 是（首次合并/新增） |
| 本地记录存在，hash 与元数据不同 | 是（修改；含时间戳相同但内容变了的情况） |
| 本地记录存在，hash 相同且元数据 `deleted=false` | 否（已同步） |
| 本地记录存在，元数据 `deleted=true`（曾被删除后又本地重建） | 是（视为本地新建，时间戳取记录时间） |
| 本地记录不存在，元数据无此键 | 否（新设备空数据：只拉取） |
| 本地记录不存在，元数据 `deleted=false` | **仅对可删除集合**：是（本地删除 → tombstone，`client_updated_at=now`）；对 `desktop.settings`/`android.settings`/`shared.review_settings`/`account.secrets`：**否，且不 tombstone** |
| 本地记录不存在，元数据 `deleted=true` | 否（已删除） |

- 可删除集合：`desktop.chat`、`desktop.graph`（排除文件除外）、`android.session`、`android.note`、`shared.conversation`、`shared.review_item`。
- 不可删除/无 tombstone 集合：`desktop.settings`、`android.settings`、`shared.review_settings`、`account.secrets`；本机缺失/未解锁/未保存**不等于**删除云端。远端若出现这些集合的 tombstone：记录元数据并忽略（不删除本机设置/密钥/复习设置，不自动回推）。
- 复习集合按上表归类：`shared.review_item` 同 `android.note`（本机缺失 + 非删除快照 → tombstone；本地移除同时记 `suppressedIds`），`shared.review_settings` 同 `desktop.settings`（本地未保存/缺失不推送、不 tombstone）。语义细节见 §7.9/§7.10。
- **元数据是「上次已同步快照」**（不是待推状态）：本地删除时不要立刻把元数据改成 tombstone，否则会失去「待推」信号；此时保持旧的非删除快照，由「本地缺失 + 快照 `deleted=false`」判定为本地删除。tombstone 推送成功后才把元数据写成 tombstone 快照 `{clientUpdatedAt: <推送成功后的时刻>, hash: "deleted", deleted: true}`；之后**保留**该快照（不要清除），否则空设备会误判为「本地无此记录、云端有」而复活。若删除后未同步就重启，仍能由同一判定重推（tombstone 时间取当时 now，可能晚于实际删除时刻，LWW 下可接受）。
- `desktop.settings` / `android.settings` / `shared.review_settings` / `account.secrets` 的元数据同样只记录成功同步的快照；本地缺失/未解锁/未保存时不进入「本地删除」分支（见上表）。

### 8.3 同步周期（推荐：拉取 → 合并 → 推送；串行、去抖）

1. **前置检查**：已登录且 `metadata.userId === current uid`；否则见 §8.5。未登录不运行。
2. **拉取全量**（§5 分页）：建立远端映射 `remote[collection][record_id] = {ts, deleted, payload}`。`deleted=true` 无 payload。
3. **合并/应用远端**（在推送之前）：对远端每条记录，与本地**有效状态**比较。本地有效状态包括：
   - 本地记录存在：`L = {ts: 记录时间, deleted:false, hash: hash(payload)}`，`dirty` 按 §8.2 计算；
   - 本地记录不存在、元数据 `deleted=false`（仅可删除集合；即本地已删除、tombstone 尚未成功推送）：`L = {ts: 本次检测/推送时刻 now, deleted:true, hash:"deleted"}`，`dirty=true`（元数据保持旧快照直到推送成功）；
   - 本地记录不存在、元数据 `deleted=true`（已同步的 tombstone 快照）：`L = {ts: metadata.clientUpdatedAt, deleted:true, hash:"deleted"}`，`dirty=false`；
   - 本地不存在且无元数据（含新设备空数据），或不可删除集合本地缺失：无 `L`（不视为本地删除）。
   - 采用远端 `R` 的条件：**`R.ts > L.ts`，或（`R.ts == L.ts` 且 `L` 不是 dirty）**；无 `L` 时总是采用 `R`。（本地待推 tombstone 的 `L.ts` 取 now；通常 `R.ts <= now` → 保留本地并推送 tombstone；仅当远端时间戳晚于 now（极端时钟领先）时才采用远端复活，符合 LWW。）
   - 采用 `R` 意味着：
     - `R.deleted=true` → 删除本机对应记录（对可删除集合；settings/复习设置/secrets 忽略），元数据置 `{clientUpdatedAt:R.ts, hash:"deleted", deleted:true}`；不写入 payload。
     - `R.deleted=false` → 校验并写本机（chat/session/note/graph/canonical/settings 各自应用；`shared.review_item` 应用为条目 upsert 或删除 + suppress，`shared.review_settings` 作为设置类应用；settings 保留三项设备字段；graph 做路径安全检查；canonical 不改本机会话只为云列表缓存），元数据置 `{clientUpdatedAt:R.ts, hash:hash(R.payload), deleted:false}`。若 payload 解析/版本不兼容：**不修改本机、不更新元数据**，记录该记录错误，下轮重试；不因此删除或覆盖其他记录。
   - 不采用 `R`（本地更新或本地 dirty 且时间相等）→ 保留本地，待推送（同时间戳时推送会以 `>=` 规则胜出）。
4. **推送本地脏记录**：批量（建议 ≤200，硬上限 500），每条带 `collection, record_id, payload（tombstone 时 null）, deleted, client_updated_at`。**不推送不可删除集合的空状态**。按 §4.3 处理返回行：
   - 返回状态与推送状态一致（同一时刻、同 `deleted`、同 payload hash）→ 元数据 = 返回状态（`clientUpdatedAt` 用返回行的时刻）。
   - 不一致（被拒绝，远端较新）→ **采用返回行**（同上面的采用逻辑）；元数据更新为返回行状态。若 salt/格式不兼容无法采用（如 vault）→ 见 §9。
5. **记录 `lastSyncedAt`**、更新 UI 状态。失败时保留未完成的元数据与本地数据；下轮重试（拉取→合并可重入；推送幂等）。
6. 触发时机：登录后、应用启动（已登录）、会话/设置/要点/图谱变更（去抖，如 1–2 秒）、手动「立即同步」、定时（如每 5–10 分钟，可按需）。同一时刻只跑一个周期（互斥）；变更在周期中到达则标记 dirty 结束后再跑一轮。

**收敛性**：所有写都经服务端 LWW；客户端只采用更新/相等且 clean 的远端，不覆盖本地未推送修改；推送被拒绝时采用远端较新行。重复运行/重复推送幂等；崩溃后重跑可收敛（可能重复推送无副作用）。

### 8.4 冲突与时间戳

- LWW 整条记录（非字段级）；相等时来者覆盖。客户端本地修改应更新记录的 `updatedAt`（chat/session/note/canonical/settings 保存时间/graph mtime/review item `updatedAt`/review settings 保存时间）；tombstone 用检测/推送当时的 `now`（元数据只保存上次同步快照；删除时间不单独持久化）。
- 若本地内容变化但记录时间戳未变（异常）：仍视为 dirty，以该时间戳推送；若远端同一时间戳且 clean → 推送以 `>=` 胜出；若远端更新时间戳更大 → 被拒绝并采用远端。引擎不得静默丢弃本地变更，也不得把远端较新数据覆盖成本地旧数据。
- 时钟偏差：设备时间明显领先会使其写入在 LWW 中占优；建议客户端使用系统真实 UTC 时间（不做人为偏移），并在 UI 不承诺「按编辑先后」的严格因果。若发现极端时钟（如未来数年）可提示用户校正系统时间（服务端只拒绝 `infinity`，不裁剪未来时间）。
- 首次登录合并本机数据：元数据无 userId（新绑定）且本机有数据 → 默认推荐「合并本机数据到账号」；生成候选并推送；远程已有同键较新数据时按 LWW 采用远端。用户明确拒绝合并 → **不得静默上传**，取消绑定/保持本地模式，或让用户先清理；由桌面/安卓 UI 决定交互，但必须满足「不静默上传」。
- 新设备空数据登录：无本地记录 → 只拉取并应用；不推送空/默认设置。
- **账号隔离（硬门槛）**：`metadata.userId` 与当前登录 uid 不一致时，引擎**禁止任何上传**（也建议不允许应用远端到旧数据目录，直到用户确认）。切换账号必须先让用户确认「清理/隔离旧账号本机缓存」（例如清空/改名当前数据目录或按账号隔离存储，重置元数据并绑定新 uid）后才能同步；未确认则不登录/保持本地模式。退出登录保留本机数据（仍绑定原 uid）；重新登录同一账号继续；绝不能把旧账号本地数据上传到新账号。安卓同理（退出清 Keystore 缓存的派生 key）。
- 未登录本地模式：完全不触碰元数据/不创建绑定；本地数据不因账号功能变化而丢失。

### 8.5 同步状态与 UI（最低要求，客户端实现）

- 状态：未登录 / 未配置 / 同步中 / 成功（最后同步时间）/ 失败（原因 + 重试）/ 离线等待；立即同步按钮。失败不清空本地、不显示「已同步」。
- 同步口令状态：未设置 / 已解锁 / 已锁定；设置、解锁、重设入口；未解锁时其他数据照常同步，仅 `account.secrets` 暂停并显示锁定。
- 账号资料：昵称/邮箱/头像占位、退出登录、切换账号确认、本机数据说明/隐私提示、首次登录合并提示、云端会话列表入口。
- 登录后展示账号区入口（设置中「账号与同步」；桌面侧栏底部区域可选；安卓设置 + 首页状态）。所有桌面新增文案中英双语；安卓中文。

---

## 9. API Key 端到端加密信封（Vault）

### 9.1 信封格式（v1）

存储位置：`sync_records`，`collection='account.secrets'`，`record_id='api_keys'`，`payload` 即以下信封对象（不额外包裹）：

```json
{
  "v": 1,
  "alg": "AES-256-GCM",
  "kdf": "PBKDF2-HMAC-SHA256",
  "iterations": 600000,
  "salt": "<base64 16 bytes>",
  "iv": "<base64 12 bytes>",
  "ciphertext": "<base64 ciphertext || 16-byte GCM tag>"
}
```

- `iterations`: 600000；派生 256-bit key（32 bytes）。
- `salt`: 随机 16 bytes；`iv`: 随机 12 bytes；Base64 用**标准字母表、带 `=` padding**（Web `btoa` / Node `Buffer.toString("base64")` / Android `Base64.NO_WRAP` 等价标准 padding 编码；注意 Android `Base64.NO_WRAP` 默认含 padding，需确保不截掉 `=`）。
- `ciphertext` = AES-256-GCM 密文后直接拼接 16-byte tag（GCM 128-bit tag）；**AAD 固定为 UTF-8 字符串 `learnharness-api-keys-v1`**（两端都必须设置 AAD）。
- 明文（UTF-8，紧凑 JSON，无额外空白要求）：`{"v":1,"keys":{"DEEPSEEK_API_KEY":"...","OPENAI_API_KEY":"...",...}}`；`keys` 只允许 `string → string`；空 vault 为 `{"v":1,"keys":{}}`。
- 口令（同步口令）是用户单独设置的，**不等于账号密码**；`salt/iv/ciphertext/口令/派生 key/明文` 中，**只有信封的 7 个字段**会发往 Supabase；口令、派生 key、明文绝不上传、不写日志、不写明文磁盘。云端只存密文。
- 加密算法参考：PBKDF2-HMAC-SHA256(passphrase, salt, 600000, dkLen=32) → AES-256-GCM(key, iv, AAD `learnharness-api-keys-v1`)；解密按相反顺序并校验 tag。

### 9.2 口令生命周期与 salt/IV 规则（lead 已确认）

- **首次设置口令**：若云端已有 vault → 不覆盖，提示先解锁/输入口令；若云端无 vault → 生成随机 16B salt，派生 key，生成随机 12B IV，加密本机当前允许同步的 API Key，`client_updated_at=now`，推送。
- **同一口令生命周期内重写 vault（合并键后再次加密）**：**保留原 `salt`、`iterations`、`kdf`、`alg` 不变，只生成新的随机 12B IV**，重新 AES-256-GCM 加密，更新 `client_updated_at=now` 并推送。这样其他设备可按 `(salt, iterations)` 缓存派生 key 而无需重新输入口令。
- **修改口令 / 重设口令**：才生成**新的随机 16B salt**、重新派生 key、新的随机 12B IV、重新加密、推送（`client_updated_at=now`）。其他设备发现远端 `salt`（或 `iterations`）与缓存不一致 → 清除缓存的派生 key，标记锁定，提示输入新口令；**不得用旧缓存 key 覆盖**。
- **绝不复用同一 key + IV**：每次重写都换新随机 IV；salt 只在改/重设口令时更换。
- 解密失败（GCM tag 校验失败）→ 报「同步口令不正确」；若远端 salt 与缓存/上次不同，则提示「云端同步口令已更改，请输入新口令」。错误口令不得破坏本地数据/其他集合/远端 vault（不写回）。
- 重设口令：明确确认警告（旧密文不可恢复；忘记口令只影响 API Key，不影响其他数据）；允许用本机当前已有 Key 重新加密替换云端 vault；若本机没有任何 Key，可设空 vault（提示其他设备需重新填入 Key）。
- 未知 `v`/`alg`/`kdf`（或 `iterations` 异常）：**不覆盖、不尝试重加密**，保持锁定/提示升级应用；其他数据照常同步。
- 缓存：桌面可只在内存/本地服务进程缓存派生 key（若持久化需 `safeStorage` 等安全存储）；安卓用 Keystore/EncryptedSharedPreferences 包装缓存；缓存键应关联 `(salt, iterations)`；退出登录/切换账号清除缓存。同步口令/派生 key 永不发往 Supabase。

### 9.3 键名映射与合并

- 明文 `keys` 是环境变量名 → Key 值；保留未知键（合并写回时不得丢掉其他平台的键；未知键原样保留）。
- 安卓当前单一模型 Key 按当前 provider 映射到 canonical 名：
  - DeepSeek → `DEEPSEEK_API_KEY`
  - OpenAI → `OPENAI_API_KEY`
  - Kimi / Moonshot → `MOONSHOT_API_KEY`
  - 通义千问 → `DASHSCOPE_API_KEY`
  - 智谱 → `ZHIPU_API_KEY`
  - 硅基流动 → `SILICONFLOW_API_KEY`
  - 自定义 → `CUSTOM_OPENAI_API_KEY`
  - 安卓 DeepSeek ASR Key（模型 provider 非 DeepSeek 时的独立语音 Key；provider 为 DeepSeek 时复用模型 Key）→ `DEEPSEEK_API_KEY`（与模型 Key 共用同一 canonical 名）。
- 桌面：从 `auth.json` 读取**白名单** env 变量名（模型服务 API Key + 语音/搜索等 API Key），例如 `AUTH_PROVIDER_KEYS` 的 `envVar`/`legacyEnvVar`、`CUSTOM_OPENAI_API_KEY`、`DEEPGRAM_API_KEY`、`TAVILY_API_KEY`、`BRAVE_API_KEY`、`EXA_API_KEY`、`FIRECRAWL_API_KEY`、`OLLAMA_API_KEY`、`DEEPSEEK_SEARCH_API_KEY`、`GROQ_API_KEY` 等，并保留/认领安卓可能写入的 `DASHSCOPE_API_KEY`、`ZHIPU_API_KEY`、`SILICONFLOW_API_KEY`、`MOONSHOT_API_KEY`、`DEEPSEEK_API_KEY`、`OPENAI_API_KEY`、`CUSTOM_OPENAI_API_KEY`。
- **绝不进入 vault**：OAuth/订阅登录令牌、`chatgpt-credentials.json*` / `github-copilot-credentials.json*` / `xai-credentials.json*` 等 OAuth 凭据、cookie、refresh token、plans-login token 或任何非 API Key 的 auth.json 未知条目。桌面不要「整个 auth.json 原样加密」；按白名单/显式规则筛选（只取 string 值）。
- 合并写入流程（两端一致）：
  1. 先拉取/解密**最新**远端 vault（若存在）；若本地缓存 key 的 `(salt, iterations)` 与远端不一致 → 清缓存、锁定、提示输入当前口令，停止写入。
  2. 解密完整 vault → 合并自己的键（保留未知键）→ 重新加密（同 salt、新 IV；见 9.2）→ `client_updated_at=now` → `push_sync_records`。
  3. 若返回行与推送状态一致 → 更新本地 vault 状态。若返回行是**远端较新行**（被 LWW 拒绝）且 **salt 相同** → 可解密返回行、合并自己的键、新 IV 重新加密、用更新的 `client_updated_at` 重试（**桌面实现：最多 2 次**；仍冲突则采用远端并在 UI 提示，用户可再次保存）。若返回行 **salt 不同** → 停止写入、清缓存、提示输入新口令/解锁，不覆盖。
  4. LWW 是**整包**：两台设备离线各自新增不同 Key，后写者整包覆盖可能丢掉先写者的新增键（BRIEF 已接受的已知限制）。减少风险：每次写前先拉取合并；同一设备串行化 vault 写入。
- **删除 Key 的写回口径（跨端已对齐，2026-12-27）**：
  - **桌面端实现删除写回**：元数据 `vault.lastVaultNames` 仅保存键名；`removed = 上次键名 − 当前本机键名`；重写 vault 时（合并保留未知键后）把 `removed` 从结果中剔除。**桌面↔桌面有效**。
  - **安卓本期不实现删除写回**（无 `lastVaultNames`；合并时本机非空同名 Key 优先、保留未知键）。
  - 因此：某台 Android 本机仍保留被桌面删除的 Key 时，其下次保存/解锁合并会把该 Key 合并回 vault；桌面下次同步（本地未变、远端变化 → 采用远端）会重新采用 → 被删 Key 可能「复活」；若 Android 本机也没有该 Key 则不会复活。这是本期**已知限制**（见 §13.3）。
  - 要彻底作废一个 Key：在**各端**移除/更换该 Key，并到对应服务商控制台**撤销旧 Key**（不要只依赖同步删除）；必要时「重设同步口令」重新加密（旧密文不可恢复；其他数据不受影响）。
- 未解锁 vault 时其他集合照常同步；`account.secrets` 不读明文、不写、不 tombstone；UI 显示锁定态与解锁提示。新设备登录后若云端有 vault → 提示输入同步口令解锁/恢复；若无 → 引导设置同步口令并可上传本机 Key（或跳过，稍后设置）。
- 桌面安全模型：Electron/本地服务在用户本机加解密（本地进程内可见口令/明文属可接受本机信任边界）；**若 Web 版部署在非本机服务器，服务器可见口令/明文** → 文档/UI 需说明：API Key 端到端同步主要面向本机桌面/安卓；可对远程浏览器场景 gating（Windows Electron 必须可用）。安卓在应用进程内派生/加密，缓存使用 Keystore/EncryptedSharedPreferences；退出清除。

### 9.4 互操作测试向量（**测试用固定口令与假 Key，不是真实凭据**）

```
passphrase : qingxue-test-passphrase-2026
plaintext  : {"v":1,"keys":{"DEEPSEEK_API_KEY":"sk-test-deepseek","OPENAI_API_KEY":"sk-test-openai"}}
AAD        : learnharness-api-keys-v1
salt (hex) : 000102030405060708090a0b0c0d0e0f   (base64: AAECAwQFBgcICQoLDA0ODw==)
iv   (hex) : 101112131415161718191a1b           (base64: EBESExQVFhcYGRob)
iterations : 600000
expected envelope:
{
  "v": 1,
  "alg": "AES-256-GCM",
  "kdf": "PBKDF2-HMAC-SHA256",
  "iterations": 600000,
  "salt": "AAECAwQFBgcICQoLDA0ODw==",
  "iv": "EBESExQVFhcYGRob",
  "ciphertext": "S8Ez0oLwaxoDpDHQpYzJzjlkDqo1pOq3GpPqHIwSydP+ssqujbzhjRZJp/Hntq+POFGDuOoP8e3iMNeR4Z00NYhVDkY3Q/ofmHepDwodlFbQ4ck7FAJdHhznn5plfCwkQcrAIM9aNUE="
}
```

- 两端用各自加密实现（WebCrypto/Node crypto 与 Android JCA）解密上述信封，必须得到同一明文；并用相同参数加密得到同一 `ciphertext`（GCM 确定性：固定 key/iv/AAD/明文）。这是双端字节兼容的验收夹具，可写入各自单测（fixture）。
- 桌面端已提交同规范共享夹具 `tests/fixtures/account-vault-vectors.json`（Node crypto 独立生成，**共 3 组**固定口令/假 Key 向量；**第 1 组即本节 `qingxue-test-passphrase-2026` 向量，期望 ciphertext 逐字节一致**；桌面 WebCrypto 解密/复现已通过）。两端单测应以该文件 + 上述向量为准，互相解密/加密一致；安卓侧请用 JCA 对 3 组向量做解密 + 复现校验。
- 这是公开测试数据（口令 `qingxue-test-passphrase-*`、假 Key `sk-test-*`；`qingxue-*` 前缀是保留的测试数据标识，不是产品名）；**不是真实凭据**，不要把任何真实 API Key 放进测试 fixture 或提交记录。

---

## 10. RLS 与契约测试矩阵

### 10.1 本地 PGlite 自动化（`supabase/tests/verify-schema.mjs`，不连真实项目）

运行：`cd supabase/tests && npm install && npm test`（PGlite 为真实 PostgreSQL 编译到 WASM；仅角色 `anon`/`authenticated`、`auth.users` 表、`auth.uid()`、JWT claims 是模拟的；其余全部执行真实 `supabase/schema.sql`）。**当前：97 项通过**。覆盖：

| 类别 | 用例 | 期望 |
| --- | --- | --- |
| 幂等 | schema.sql 连续执行 2 次；带数据再执行 1 次 | 无错误；数据不变；策略 6 条、触发器 3 个不重复；RPC 仍可用 |
| 静态 | schema 不含特权角色/密钥字面量；RPC 为 SECURITY INVOKER；所有函数固定 search_path；执行权限仅 authenticated | 通过 |
| 注册触发器 | 3 个用户：有昵称 / 无昵称 / 空白昵称 | profile 自动创建；昵称取 meta 或邮箱 `@` 前 |
| profiles RLS | A 只能看到自己；A 改自己 `display_name`；`created_at` 冻结、`updated_at` 自动更新；A 改 B（0 行）；A 插入 B 的 profile（42501）；A DELETE（42501） | 符合 |
| 权限 | authenticated 表权限 SELECT/INSERT/UPDATE 有，DELETE/TRUNCATE 无；anon 无表 SELECT；RPC EXECUTE 仅 authenticated；触发器函数不可执行 | 符合 |
| anon | 查表、调 RPC | 42501 拒绝 |
| 未认证 | authenticated 角色但无 sub claim | RPC `28000 not_authenticated` |
| 参数校验 | 非数组/null/非对象元素；collection 空/超 100；record_id 空/超 512；非删除缺 payload / payload null；deleted 非 boolean；`client_updated_at` 缺失/数字/无时区/非 ISO/非法日期/infinity；边界 100/512 接受；`+08:00` 接受 | `22023` 拒绝 / 边界接受 |
| LWW | 旧推送被拒并返回远端较新行（server_updated_at 不变）；相等时间戳来者覆盖；新推送覆盖；时间戳按时刻比较 | 符合 |
| tombstone | 省略 payload 或带 payload 均存 `payload=null`；旧写入不能复活新 tombstone；更新写入可复活 | 符合 |
| 批内重复 | 新在前旧在后、旧在前新在后、时间相等取后者 | 符合 |
| 返回 | 按 collection, record_id 排序；包含被拒键的远端行；仅输入键 | 符合 |
| A/B 隔离 | B 看不到 A 的行；同键各自独立；B 推送不影响 A；A 的 SELECT 只有 A | 符合 |
| 直接写兜底 | A 插入 `user_id=B`（42501）；更新 B 行（0 行）；把自有行改成 B（42501）；DELETE（42501）；直接插入 `deleted=true` 规范化 payload；`server_updated_at` 被触发器覆盖；tombstone 约束 | 符合 |
| 批量上限 | 500 条接受并返回 500 行；501 条拒绝；拒绝后原子回滚（仍 500 行） | 符合 |
| 原子性 | 批内一条非法 → 整批无写入 | 符合 |

### 10.2 真实项目 E2E（`supabase/tests/e2e-real.mjs`；2026-12-28 已执行，48 项通过）

仅需环境变量：`SUPABASE_URL` + `SUPABASE_ANON_KEY`（或 `SUPABASE_PUBLISHABLE_KEY`），**不需要也不接受 service_role/数据库密码**。脚本会注册两个随机一次性测试账号（A/B）、通过真实 Auth 拿 token、走真实 PostgREST + RLS + RPC，验证：注册返回 session（确认 Confirm email 已关）、触发器建 profile、A/B profile 隔离、PATCH 自己/不能改他人、anon 拒绝、RPC 鉴权、LWW/相等覆盖/拒绝、tombstone、批内重复、返回排序、A/B 同键隔离、直接写越权/删除被拒、自动清理（tombstone 测试记录）。不打印任何 token/key/密码；结尾打印本次创建的两个测试账号邮箱，便于项目管理员在 Supabase → Authentication → Users 中删除。

运行：
```powershell
$env:SUPABASE_URL = "https://<ref>.supabase.co"
$env:SUPABASE_ANON_KEY = "<publishable 或 legacy anon key>"
node supabase/tests/e2e-real.mjs
```

真实项目手工核对（SQL Editor，项目所有者）：
```sql
select tablename, rowsecurity from pg_tables
 where schemaname='public' and tablename in ('profiles','sync_records');       -- 两行 true
select c.relname, c.relrowsecurity, c.relforcerowsecurity from pg_class c
 join pg_namespace n on n.oid=c.relnamespace where n.nspname='public'
 and c.relname in ('profiles','sync_records');
select policyname, cmd, roles from pg_policies
 where schemaname='public' and tablename in ('profiles','sync_records');       -- 6 条
select has_table_privilege('authenticated','public.sync_records','SELECT') as can_select,
       has_table_privilege('authenticated','public.sync_records','DELETE') as can_delete,
       has_function_privilege('anon','public.push_sync_records(jsonb)','EXECUTE') as anon_can_push;
-- 期望：true / false / false
```

### 10.3 手工 A/B 账号验收（给 lead/QA 的真实项目步骤）

> 桌面端具体操作步骤（配置嵌入、首次合并、换设备、Vault 各场景、Electron 安全存储等）见 [`docs/account-sync-desktop.md`](./account-sync-desktop.md) §12；安卓端按本文 + 安卓文档执行。以下为跨端通用验收清单。

1. 在 app 注册账号 A（`qa-a+<时间>@…`）并保存数据（会话/设置/要点/API Key vault）；同步成功。
2. 用新邮箱注册账号 B；确认 B 的云端会话列表为空，B 拉取后看不到 A 的任何会话/设置/知识要点。
3. B 写入同名/同键测试数据，A 再同步：A 数据不变；A/B 的 `sync_records` 互不可见。
4. A 删除一条会话，B 同步：B 看不到该云端会话（若 B 没有该原生会话）；A 本机也删除；不复活。
5. A 在另一台/另一用户目录登录：拉回 A 的完整数据；新设备默认设置不得覆盖 A 云端设置。
6. A 切换 B（若产品允许同一安装切换）：出现确认，清理/隔离 A 的本地缓存后才能同步 B；B 云端绝不出现 A 数据。
7. Vault：A 设置同步口令并保存 Key → 第二设备登录后提示解锁，正确口令可读出；错误口令明确报错不破坏数据；另一端新增 Key 后另一端重写 vault 复用 salt、新 IV，第一台仍能用缓存 key 解锁；A 重设口令后旧设备提示输入新口令/锁定，不覆盖；未知版本不覆盖。
8. 网络断开同步 → 显示失败/离线，本地数据保留；恢复后重试成功；401 过期 → 自动刷新一次成功或要求重登。
9. 复习同步（2026-12-29 增补）：A 的桌面端打开复习（自动收录图谱知识点）并显式保存出题/复习设置 → 同步；新设备或 Android 登录 A 后拉取条目与设置；在 Android 评分/移除 → 桌面同步后更新；删除后自动收录不复活；云端出现 `shared.review_item` / `shared.review_settings`；确认未重新执行 SQL 也能工作。详细结果见 `docs/review-and-quiz.md` §8 与 `docs/account-sync-desktop.md` §12.2。

---

## 11. 错误处理、重试与数据安全

### 11.1 HTTP / 网络

| 情形 | 处理 |
| --- | --- |
| 401（token 过期/无效） | 用 refresh token 刷新一次后重试原请求；刷新失败 → 会话过期，要求重新登录；保留本地待同步数据与元数据，不清空 |
| 403（RLS/权限） | 若因 token 问题同 401 处理；否则提示「没有权限/项目未正确初始化（是否已执行 schema.sql？）」；不要重试死循环 |
| 400（RPC 校验/约束） | 不盲目重试；保留本地；记录内部错误（不含 payload 明文/密钥）；提示同步失败可重试；若持续失败提示升级/反馈 |
| 404（RPC/表不存在） | 提示项目未初始化/需执行 `supabase/schema.sql`；不丢数据 |
| 429（限流） | 读取 `Retry-After`（若有）并退避（指数退避 + 抖动，上限如 60s）；保持待同步 |
| 5xx / 超时 / 断网 | 指数退避重试（如 1s→2s→4s→… 上限 60s，带抖动）；状态「离线/失败，稍后重试」；手动重试；不丢本地 |
| 响应非 JSON/被代理拦截 | 视为网络错误；UI 提示；不要清空会话或本地数据 |

- 同步周期失败后保留 `lastSyncedAt` 为上次成功时间；UI 明确显示失败原因类别与重试入口；不得把失败显示为成功。
- 重试上层幂等：推送是 LWW upsert（重复无副作用）；拉取全量可重入；tombstone 重复推送无副作用。每轮先拉取后推送，避免用旧状态覆盖。

### 11.2 数据完整性与保守失败

- 远端 payload 解析失败/版本过高/缺字段：**不覆盖本地、不标记已同步、不删除**；跳过该条并记录错误；其他记录继续。若本机已知格式版本低于远端（如 ChatRecord `version` 更高），提示升级而非破坏数据。
- 本地文件读取失败（临时锁/权限/损坏）：跳过该记录，不当作删除，不 tombstone。
- 未知 collection：忽略并保留（不删除、不报错）；未知字段：渲染/应用时忽略；canonical 未知字段忽略。
- 删除只经 tombstone；服务端不授予 DELETE 权限；避免误删云端。
- 推送失败/部分失败：本地数据保持 dirty（元数据不更新为已同步）；下轮重试。推送成功但写本地元数据前崩溃 → 重跑会重复推送（幂等）。
- 同步元数据损坏/丢失：若 `userId` 仍可辨认且数据存在 → 保守重建（把本机数据当候选，需用户合并确认）；若无法确认账号绑定 → 不得直接上传，要求用户确认/重新登录。切勿在换号后因元数据丢失而把旧数据上传新账号。
- 不记录：密码、同步口令、派生 key、明文 API Key、access/refresh token、完整 payload/聊天内容到日志/崩溃报告；错误日志只记集合/记录 id/错误码/状态（记录 id 可能含信息，尽量脱敏）。

### 11.3 认证/账号错误（见 §6.2 表）

- 注册成功但无 session（Confirm email 仍开）：提示「请查收验证邮件；本应用建议管理员关闭 Confirm email」（部署文档要求关闭）。不把用户当已登录。
- 项目未配置 URL/key：账号 UI 显示「账号服务未配置」，本地功能照常。
- 首次登录合并提示：合并默认推荐；展示将要上传的数据类别与隐私说明；用户取消则不上传。
- 切换账号：明确确认（旧账号本机数据将被清理/隔离）；取消则保持原账号登录或退出到未登录本地模式，绝不静默混用。

---

## 12. 兼容性、版本与演进

- **服务端**：`collection` 不设白名单（只校验长度/空白），客户端忽略不认识的集合；新增集合无需改服务端。`record_id` 原样存储。
- **canonical**：`schemaVersion: 1`。渲染器必须忽略未知字段；遇到 `schemaVersion > 1` 不崩溃（跳过/提示升级）。新增可选字段属兼容变更；改变已有字段含义需升 `schemaVersion` 并双端同步更新。
- **信封**：`v:1`；未知 `v`/`alg`/`kdf` 不覆盖、提示升级。新增 KDF 参数须评估缓存/兼容。
- **RPC**：v1 为 `push_sync_records(jsonb)` 返回 `setof sync_records`。若未来改参数/返回，需新增 RPC 或保持兼容，不能静默改变现有语义；需更新 `supabase/schema.sql`、本文、两端与测试。
- **SQL 变更**：继续幂等、只增不破坏；对已有数据做迁移时在 `schema.sql` 里用 `if not exists` 保护；同步更新 PGlite 测试与真实 E2E。破坏性变更需 lead 批准并在发布说明标注。
- **客户端版本**：桌面/安卓可能不同步升级；旧客户端读新数据应忽略未知字段/未知集合；新客户端读旧数据应容忍字段缺失（canonical `notePoints` 可选；envelope 未知版本锁定）。
- **复习集合（2026-12-29 增补）**：`shared.review_item`（`schemaVersion:1`，记录级 LWW + tombstone）与 `shared.review_settings`（`schemaVersion:1`，设置类、无 tombstone）。服务端未改 schema/RPC；旧客户端忽略不认识的集合；新客户端对未知/高版本记录保守忽略（不覆盖、不删除）。

---

## 13. 安全、隐私与时间处理

### 13.1 安全模型

- 用户本人持有 Supabase 项目；项目所有者/管理员在控制台可读云端明文数据（会话、设置、图谱、canonical、`profiles`）与密文信封；publishable key 公开，RLS 保证账号间隔离；数据库密码/服务端密钥只有项目所有者掌握，**不进入应用**。
- 复习数据（`shared.review_item` / `shared.review_settings`）同样以明文同步：包含知识点标题/内容、FSRS 状态、复习历史与出题覆盖，**不含 API Key**；系统通知在本机显示知识点标题/到期摘要，可能出现在系统通知中心，截图/共享时注意隐私。
- API Key 仅以 AES-256-GCM 密文离开本机；口令/派生 key 不上传；云端无法解密（除非获得口令）。本机/本机应用进程可见明文与口令，属本机信任边界；远程 Web 部署服务端可见，见 §9.3。
- 传输：全部 HTTPS（Supabase 托管）；不要关闭 TLS 校验；不要使用未加密代理。
- 日志/崩溃上报：不含密钥、口令、token、明文 Key、聊天/设置正文；调试日志默认不记录 payload。
- 账号隔离：服务端 RLS + 客户端 userId 绑定 + 换号确认；退出清除内存/安全存储中的 token 与 vault 缓存（本机数据保留但绑定原账号）。
- 分享/截图/反馈：提醒用户不要把 Project URL + 含密钥的截图/日志发到公开渠道；publishable key 本身可公开，但不要公开 service_role/数据库密码。
- 轮换：若 publishable/anon key 泄露，可在 Settings → API Keys 轮换并更新客户端构建；若服务端密钥/DB 密码泄露，立即在控制台轮换并检查访问日志。RLS 是最后一道防线，不要关闭 RLS、不要给 anon/authenticated 增授 delete/truncate、不要给客户端角色执行触发器函数。

### 13.2 时间格式（互操作重点）

- 上传 `client_updated_at`：ISO-8601 带时区，推荐 UTC `Z`（`toISOString()` / `Instant.toString()`）；服务端正则接受 `Z` 或 `±HH:MM` 偏移，拒绝无时区/`infinity`/非字符串。
- 返回/拉取的 `client_updated_at`、`server_updated_at`：Postgres/PostgREST 常输出 `YYYY-MM-DDTHH:MM:SS[.ffffff]+00:00`（**可能不带 `Z`**）。
- 桌面：`new Date(value)` 可解析两者；比较用 `Date.parse`/`getTime`。
- 安卓：`Instant.parse` 对 `+00:00` 在某些 JDK/Android 版本会抛异常；请用容错解析：
  ```kotlin
  fun parseInstant(s: String): Instant =
      runCatching { Instant.parse(s) }.getOrElse { OffsetDateTime.parse(s).toInstant() }
  ```
  比较用 epoch 毫秒（`toEpochMilli()`）；写回本地用毫秒；上传用 `Instant.ofEpochMilli(ms).toString()`（`Z`）。canonical 内时间一律 ISO 字符串；本地原生 JSON 内保持 epoch 毫秒 Long。
- 比较按时刻，不按字符串；相等按 `>=` 来者覆盖；客户端本地 `hash` 比较用于判断内容变化，不用于替代时间比较。

### 13.3 已知限制：Vault 键删除的跨端行为

- 桌面支持删除写回（`vault.lastVaultNames` + `removed`；桌面↔桌面有效）；安卓本期不做删除写回（无 `lastVaultNames`；合并时本机非空同名 Key 优先）。
- 若某台 Android 本机仍保留被桌面删除的 Key，安卓下次保存/解锁合并会把它合并回 vault；桌面随后同步（本地未变、远端变化 → 采用远端）会重新采用该 Key（即「复活」）；若安卓本机也没有该 Key 则不会复活。
- 需要彻底作废时：在**各端**移除/更换该 Key，并到服务商控制台撤销旧 Key；必要时重设同步口令。不要只依赖同步删除。
- 其他已知限制：整包 LWW 下，两台设备离线各自新增不同 Key 可能丢失其中一台的新增键（见 §9.3 第 4 点）；桌面删除写回对其他桌面设备生效，但对「仍持有该 Key 的安卓设备」不保证最终删除。

---

## 14. 验证状态与待办（更新至 2026-12-29）

| 项 | 状态 |
| --- | --- |
| schema.sql 语法/幂等/RLS/LWW/触发器/权限/批量/原子性 | ✅ 本地 PGlite 97 项通过（真实 Postgres 语义） |
| 双端加密信封测试向量 | ✅ 3 组共享夹具 `tests/fixtures/account-vault-vectors.json`（第 1 组即 §9.4 向量）；桌面 Node crypto/WebCrypto 解密+复现已通过；Android JCA 互操作已由真实项目 Vault 解锁验证（2026-12-28，见 `docs/account-sync-desktop.md` §12.1）；向量回归见 Android 仓库文档 |
| 桌面客户端实现（账号/同步/合并/vault/canonical/UI） | ✅ desktop-account 完成；2026-12-28 真实项目客户端验收（§12.1）；2026-12-29 增补复习同步（账号批量 251 项、复习套件 233/233；见 `docs/review-and-quiz.md` §8） |
| 真实 Supabase 项目 URL/key | ✅ 已创建并提供公共配置（2026-12-28） |
| 真实项目执行 schema.sql + Confirm email 关闭 | ✅ 已执行（2026-12-28） |
| 真实项目 E2E（`e2e-real.mjs`：注册/RLS/LWW/隔离） | ✅ **48 passed, 0 failed**（2026-12-28） |
| 安卓客户端实现 | ✅ 已接入真实项目并完成登录合并/Vault 解锁/只读会话（2026-12-28）；2026-12-29 修复复习冷启动竞态并完成复习同步（§14.1） |
| 双端真实 E2E（含双端互看、vault、切号、离线） | ⚠️ 部分：双端只读会话、Vault 解锁、复习条目/设置同步已真实走通；换号 UI、离线/401、Vault 重设未真实端到端，详见 §14.1 与 `docs/account-sync-desktop.md` §12.1 末段 |
| 复习同步（`shared.review_item` / `shared.review_settings`，无需 SQL 迁移） | ✅ 2026-12-29 真实账号 D：7 条 live 复习条目、1 条设置；桌面打包版 ↔ Android 模拟器双向同步；见 §14.1 与 `docs/account-sync-desktop.md` §12.2 |
| 用户文档 `docs/account-sync-setup.md` | ✅ 已编写，随 Supabase 仪表盘可能变化而更新 |
| 桌面实现说明 `docs/account-sync-desktop.md` | ✅ desktop-account 编写（含 §12 真实项目验收步骤、配置嵌入、Vault 场景、Electron 安全存储等） |

**需要 lead 在真实项目做的事**（2026-12-27 当时待办；主要项已于 2026-12-28/29 完成，见 §14.1）：创建项目（Free 档，推荐新加坡/东京，以创建页实际可选为准）→ Authentication → Sign In / Providers → Email 关闭 Confirm email，保持允许注册 → SQL Editor 执行 `supabase/schema.sql` → 提供 Project URL + publishable/anon key（**不要 service_role/数据库密码**）→ 运行 `e2e-real.mjs` 或交给 sync-backend 执行 → 按 §10.3 做客户端/双端验收。

### 14.1 后续进展（2026-12-28 / 12-29）

- **账号/同步真实 E2E（2026-12-28）**：真实 Supabase 项目已创建并执行完整 `schema.sql`，关闭 Confirm email；后端契约 `e2e-real.mjs` **48 passed, 0 failed**；桌面注册/合并/Vault/新设备恢复与 Android 登录合并/Vault 解锁/双端只读会话已走通。详见 `docs/account-sync-desktop.md` §12.1。2026-12-27 时的 URL/key、schema 执行、真实 E2E 等待办已由该轮完成；完整范围与未覆盖项（换号 UI、离线/401、Vault 重设等）见 §12.1 末段。
- **复习集合同步（2026-12-29）**：真实 Supabase 账号 D 上完成桌面打包版 ↔ Android 16 模拟器双向验证：`shared.review_item` 7 条 live、`shared.review_settings` 1 条；登录合并提示列出 5 个复习条目；跨端测试发现并修复 Android 冷启动竞态后，桌面按 LWW 收敛并清空 suppressed。**未重新执行 `schema.sql`、未新增迁移**。详见 `docs/account-sync-desktop.md` §12.2 与 `docs/review-and-quiz.md` §8。
- **仍未覆盖/待清理**：macOS/Linux 桌面构建、真实模型遵循度、桌面全量测试全绿等未验证；测试账号 D（`qx-review-7c41d2@example.com`）与旧 A/B/C 的云端测试数据待人工清理。以 `docs/review-and-quiz.md` §8 与 `docs/account-sync-desktop.md` §13 为准。

---

## 15. 附录

### 15.1 `desktop.graph` 收录/排除速查

| 文件（data/graph/…） | 同步？ | 理由 |
| --- | --- | --- |
| `nodes.jsonl`、`chains.jsonl`、`sessions.jsonl`、`coverage.jsonl` | ✅ | 图谱核心；仅 provenance 的 chatId/messageId/`src_<hash>`，无绝对路径 |
| `format.json` | ✅ | 图谱格式版本 sidecar，跨机恢复需一致 |
| `render-settings.json` | ✅ | 图谱渲染控件（非密钥） |
| `positions.json` | ✅ | 图谱布局（可重建，但同步无妨） |
| `source-organization.json` | ✅ | 来源显示名/文件夹/可选 picker-相对 `importPath`（非绝对路径）；无绝对路径/凭据 |
| `sources.json` | ❌ 排除 | `NotesSource.filePath` 绝对路径 + 路径 hash id；不上传/不拉取/不 tombstone |
| 其他 UTF-8 文本（含子目录），单文件 ≤ 8 MiB | ✅ | 普通文本快照；> 8 MiB 视为异常大文件不参与同步 |
| 点文件/隐藏名、`.tmp-<uuid>`、`*.tmp/.temp/.part/.bak/.swp/.swo/.lock`、`*~`、二进制/非法 UTF-8/含 NUL、符号链接 | ❌ | 不适用/不安全/临时残留 |
| 绝对路径、`..`、反斜杠、Windows 非法字符（`<>:"|?*` 等）、设备名（`CON`/`NUL`/`COM1`…）、尾随点/空格 | ❌ | 路径安全；本机扫描与远端应用使用同一校验，并限制在真实 `data/graph` 目录内 |

> 换机后：知识图谱节点、链、会话覆盖、格式与布局等会恢复；「笔记来源」的本机源文件链接（`sources.json`）不会跟随，需在本机重新关联/导入源文件。不要把 `sources.json` 的删除当作 tombstone。

### 15.2 集合就绪/上传门槛速查

| 集合 | 首次登录回溯上传 | 本地缺失=删除？ | tombstone | 新设备默认值风险 |
| --- | --- | --- | --- | --- |
| desktop.chat | ✅ 全部历史 | ✅ | ✅ | — |
| desktop.settings | ✅ 仅当存在且用户保存过/非默认 | ❌ | ❌ | 用「仅用户保存/非默认」门槛避免 |
| desktop.graph | ✅ 全部受同步文本（sources.json 除外） | ✅（仅受同步文件） | ✅ | — |
| android.session | ✅ 全部历史 | ✅ | ✅ | — |
| android.note | ✅ 全部 | ✅ | ✅ | — |
| android.settings | ✅ 仅 `savedAt>0` | ❌ | ❌ | 门槛同上 |
| shared.conversation | ✅ 回溯全部历史 | ✅（随会话删除） | ✅ | — |
| shared.review_item | ✅ 本机已有条目（桌面打开/对账后自动收录，或手动加入） | ✅ | ✅ | — |
| shared.review_settings | ✅ 仅当本机显式保存过（`savedAt>0`） | ❌ | ❌ | 与 android.settings 同门槛；未保存不推、远端 tombstone 忽略 |
| account.secrets | 仅当设置口令且已解锁 | ❌ | ❌ | 未解锁不写；不覆盖未知版本 |

### 15.3 快速链接与命令

- 本地契约测试：`cd supabase/tests && npm install && npm test`（Node ≥ 20；已用 Node 24 / PGlite 0.6.4 验证）。
- 真实 E2E：见 §10.2（`SUPABASE_URL` + `SUPABASE_ANON_KEY` 或 `SUPABASE_PUBLISHABLE_KEY`）。
- 用户建项目：`docs/account-sync-setup.md`；后端说明：`supabase/README.md`；桌面实现与真实验收步骤：`docs/account-sync-desktop.md`；安卓实现说明：安卓仓库 `docs/`（由 android-lead 维护）。
- 契约问题先告知 lead + sync-backend；客户端实现偏差以本文与 `supabase/schema.sql` 为准。
