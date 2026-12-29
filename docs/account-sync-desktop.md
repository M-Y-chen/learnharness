# LearnHarness 非官方二创版 桌面（Windows/Web）账号与云同步 — 实现与安全说明

> 对应任务：task-17（desktop-account）；2026-12-29 增补复习/出题设置同步（桌面 0.10.0）。契约以 `docs/account-sync-architecture.md` 与 `supabase/schema.sql` 为准；用户建项目与 SQL 步骤见 `docs/account-sync-setup.md`。本文只描述桌面/Web 客户端的实现、配置、测试与安全边界。
>
> 更新：2026-12-27；2026-12-29 增补 `shared.review_item` / `shared.review_settings` 同步（无需 SQL 迁移）并记录真实 E2E（§12）。真实 Supabase 项目 E2E 已于 2026-12-28 执行（§12.1），复习同步 E2E 于 2026-12-29 完成（§12.2）。

## 1. 一句话概览

- **本地优先、可选账号**：不登录时功能与数据完全照旧；登录后在本机 Next 服务（渲染进程）里执行「拉取全量 → 逐记录合并 → 推送」同步，直连 Supabase Auth/REST，不经过自建后端。
- **同步范围**：`desktop.chat`（会话原样 + tombstone）、`desktop.settings`（脱敏 + 设备字段保留）、`desktop.graph`（`data/graph` UTF-8 文本，排除 `sources.json`）、`shared.conversation`（桌面 → canonical 只读 Markdown，含历史回溯）、`account.secrets`（端到端加密 API Key 信封，独立同步口令）。
- **复习与出题同步（2026-12-29 增补）**：`shared.review_item`（`desktop:graph:*` / `android:note:*`，记录级 LWW；删除为 tombstone + 本机 `suppressedIds`）与 `shared.review_settings`（`settings` 单记录；只有显式保存过 `savedAt>0`（即 `settingsSavedAt>0`）才上传；远端 tombstone 忽略；`overrides` 整体 LWW）。复用现有 `sync_records` / `push_sync_records` / RLS，**无需 SQL 迁移**；登录合并、新设备恢复与换号清空已接入。
- **账号隔离**：本机数据绑定最近一次登录的账号（`data/.account-sync.json` 的 `userId`）；换号必须显式确认并清除旧账号本机数据；引擎在上传前再次校验绑定，绝不把旧账号数据上传到新账号。
- **E2E Vault**：PBKDF2-HMAC-SHA256 600000 + AES-256-GCM + 固定 AAD `learnharness-api-keys-v1`，与 Android 字节兼容；同一口令生命周期保留 salt、每次写回换新 IV；换口令/重设才换 salt；云端只存密文；口令/派生 key/明文不离开本机（见 §8）。
- **会话令牌**：Electron 里由主进程 `safeStorage`（Windows DPAPI）加密写入 `userData/account-session.bin`；浏览器/Web 回退 `localStorage`（文档与 UI 均说明风险）。
- **UI**：设置 →「账号与同步」分区 + 侧栏底部账号入口；注册/登录/昵称资料、同步状态与「立即同步」、口令设置/解锁/锁定/重设、退出、只读「云端会话」列表+阅读页；全部中英双语（英文模式无中文）。

## 2. 新增/修改文件

纯逻辑（浏览器与 Node 通用，可单测）：

| 文件 | 作用 |
| --- | --- |
| `lib/account/config.ts` + `public-config.json` | 公共 Supabase 配置解析：构建期 env / 嵌入 JSON / `/api/account/config`；只接受 publishable 或 legacy anon JWT，拒绝 `sb_secret_…` 与 `service_role` |
| `lib/account/types.ts` | canonical、同步记录、元数据、本地桥形状 |
| `lib/account/errors.ts` | 稳定错误码 `AccountError`（UI 按码翻译，不显示原始服务端文本） |
| `lib/account/hash.ts` | `stableStringify` + SHA-256（键序无关的 payload hash；本地变更检测，不上传） |
| `lib/account/merge.ts` | 逐记录三方 LWW 合并规则（纯函数） |
| `lib/account/canonical.ts` | 桌面 ChatRecord → canonical v1（复用现有 learner-visible 投影） |
| `lib/account/settings-sync.ts` | settings 脱敏、设备字段/未知顶层保留 |
| `lib/account/graph-filter.ts` | graph 路径校验、`sources.json`/临时/隐藏/Windows 设备名排除 |
| `lib/account/vault-crypto.ts` | E2E 信封：PBKDF2/AES-GCM/AAD/base64/明文校验/密钥名过滤 |
| `lib/account/vault-controller.ts` | 口令生命周期、salt/IV 规则、并发重试、合并/移除、未知格式保护 |
| `lib/account/supabase-rest.ts` | Auth/Profiles/sync_records REST 传输（可注入 fetch；401/429/5xx 映射） |
| `lib/account/auth-manager.ts` | 会话恢复/刷新/单飞 refresh/401 重试一次/资料更新/退出 |
| `lib/account/session-storage.ts` | safeStorage 桥、localStorage、memory 适配器 |
| `lib/account/cloud.ts` | 已认证云门面：分批 ≤200、401 刷新重试、vault 读写 |
| `lib/account/sync-engine.ts` | 同步引擎（chats/settings/review item/review settings/graph/canonical） |
| `lib/account/retry.ts` | 有界重试（network/5xx/429，尊重 Retry-After） |
| `lib/account/local-client.ts` | 渲染进程调用 `/api/account/*` 的本地桥客户端 |

服务端（Node）与路由：

| 文件 | 作用 |
| --- | --- |
| `lib/account/local-store.ts` | 真实磁盘适配器：chats/settings/graph/review（`data/review/state.json`）/auth.json/元数据/清号；乐观并发 base 校验；事件通知 |
| `lib/account/server-context.ts` | 路由辅助（`LH_DATA_DIR`/`LH_AUTH_FILE` 的 paths、JSON 响应/错误/体积限制） |
| `app/api/account/config/route.ts` | 返回服务端解析到的公共配置（渲染端 fallback；拒绝的 key 不回显） |
| `app/api/account/sync-state/route.ts` | 读/写 `data/.account-sync.json`（含绑定与本地摘要）；损坏报错而非视为未绑定 |
| `app/api/account/clear-local/route.ts` | 换号清本机数据（确认后调用） |
| `app/api/account/local/chats/route.ts` + `chats/apply/route.ts` | 会话摘要/单条读取、应用远端会话或 tombstone |
| `app/api/account/local/settings/route.ts` | settings 同步载荷读取/应用 |
| `app/api/account/local/graph/route.ts` | graph 文件列表/读取/应用 |
| `app/api/account/local/secrets/route.ts` | 仅 API-Key 形状的 auth.json 条目读取/合并（供 vault 控制器；不接收口令） |

Electron 与 UI：

| 文件 | 作用 |
| --- | --- |
| `electron/account-store.cjs` | 主进程 `safeStorage` 加密会话文件 + `lh:account-storage:*` IPC（仅受信窗口主帧/同源） |
| `electron/main.cjs` / `preload.cjs` | 最小接线：require/注册 4 个 IPC handler、`window.lh.accountStorage`；**未触碰品牌块** |
| `components/account/account-provider.tsx` | 运行期 owner：恢复会话、绑定/合并/切号判定、自动同步（45s/focus/online/SSE/设置保存/复习变更）、vault 状态、云端会话缓存、复习同步事件 |
| `components/account/account-context.tsx` | 可序列化状态/动作类型、`initialAccountState`、`noopAccountActions`（测试用） |
| `components/account/account-section.tsx` | 「账号与同步」设置分区全部 UI |
| `components/account/cloud-conversations.tsx` | 只读云端会话列表 + 阅读页（PassiveMarkdown，防原始 HTML/图片） |
| `components/account/account-sidebar-entry.tsx` | 侧栏账号入口 + 同步状态点 |
| `components/account/account-copy.ts` / `account-validation.ts` | 错误码/表单校验 → 双语文案（静态 key） |
| `components/settings/settings-dialog.tsx` | 加 `account` 导航项、渲染 `AccountSection`、挂 `AccountProvider`（其它分区不变） |
| `components/sidebar.tsx` | 在设置入口上方渲染账号入口 |
| `components/server-events.tsx` | 新增 `useOptionalServerEvent` / `useOptionalServerResync`（无 Provider 的隔离测试不抛错；现有 hook 行为不变） |
| `src/core/session-markdown.ts` | 仅新增 `ReadableTranscriptBlock` / `readableTranscriptBlocks` 与 `omitAnchors`（canonical 复用 learner-visible 投影；现有输出不变） |
| `lib/i18n/zh-CN/account.json` + `index.ts` | 账号词典（约 160 条）；`check-i18n` 通过 |
| `scripts/account-config.mjs` | 把 env 的公共配置写入 `lib/account/public-config.json` / `--check` / `--clear` |
| `tsconfig.json` | `exclude` 增加 `dist-*`：验证构建产物（如 `dist-qingxue-verify/`）不应参与类型检查/打包追踪 |

测试：`tests/account-*.test.ts(x)`（11 个文件，见 §11）、`tests/fixtures/account-vault-vectors.json`。

**复习同步增补（2026-12-29）涉及的文件**：

| 文件 | 作用 |
| --- | --- |
| `lib/account/types.ts` | `SYNC_COLLECTION` 增加 `shared.review_item` / `shared.review_settings`；ReviewItem/ReviewSettings 本地桥类型 |
| `lib/account/sync-engine.ts` | 拉取归一化；3b 复习条目 LWW 与推送、3c 复习设置（`savedAt` 门槛、远端 tombstone 忽略）；损坏恢复 `reviewResetPending` |
| `lib/account/local-store.ts` | 读取/应用 `data/review/state.json`；远端 tombstone → 删除条目 + `suppressedIds` + 清会话映射；复习设置 adopt 与 base 校验；清号删除 `review/` |
| `app/api/account/local/review-items/route.ts` + `apply/route.ts`、`review-settings/route.ts`、`review-reset/route.ts` | 渲染进程 ↔ 本地复习文件桥 |
| `components/account/account-provider.tsx` | `lh:review-changed` 去抖同步（1.5s）；应用远端复习数据后派发 `lh:review-synced`；清号后刷新复习 UI；合并摘要计数 |
| `components/account/account-section.tsx` | 合并/换号摘要列出复习条目与已保存设置；同步结果与隐私说明 |
| `components/review/review-provider.tsx` | 监听 `lh:review-synced` 重取状态并重排提醒；本机变更由复习 API/Provider 派发 `lh:review-changed` |
| `src/store/review.ts`、`src/core/review.ts` | `data/review/state.json`（条目/设置/`settingsSavedAt`/`suppressedIds`/sessions）；`updatedAt` 与 `settingsSavedAt` 单调；损坏备份恢复 `syncReset`；`readReviewStateStrict` 以 `local_io` 阻塞同步；ReviewItem/ReviewSettings 校验与规范化 |
| `tests/review-*.test.ts(x)`、`tests/desktop-review.test.ts`、`tests/fixtures/review-fsrs-vectors.json` | 复习核心/存储/API/提示注入/提醒/同步/账号 UI/Electron 与 FSRS 共享向量 |

**task-17 时未修改**：README、品牌资产、语音逻辑、`docs/account-sync-architecture.md`、`docs/account-sync-setup.md`、`supabase/*`、`package.json`（未新增依赖：使用原生 `fetch` + WebCrypto）。**2026-12-29 复习增补后**：`lib/account/{types,sync-engine,local-store}.ts`、account UI、`README.md`、`docs/account-sync-architecture.md` 与本文已更新；`supabase/*` 与 `schema.sql` 未改（无需迁移）。

## 3. Supabase 配置（构建期嵌入，打包后无需终端 env）

两种方式任选其一（或同时）：

1. **构建时环境变量**：`NEXT_PUBLIC_SUPABASE_URL` + `NEXT_PUBLIC_SUPABASE_ANON_KEY` 或 `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`（publishable 优先）。Next 会把 `NEXT_PUBLIC_*` 内联进客户端 bundle。
2. **公共配置模块（推荐给最终 Windows 构建）**：
   ```powershell
   $env:NEXT_PUBLIC_SUPABASE_URL = "https://<ref>.supabase.co"
   $env:NEXT_PUBLIC_SUPABASE_ANON_KEY = "sb_publishable_... 或 legacy anon JWT"
   node scripts/account-config.mjs --from-env     # 写 lib/account/public-config.json（仅公共值）
   node scripts/account-config.mjs --check        # 只显示“configured/未配置 + URL + key 类型”，不打印 key
   ```
   `lib/account/public-config.json` 被 `lib/account/config.ts` 静态 import，会被 Next/Turbopack 同时打进渲染端与 standalone 服务端；因此 `next build` 后用清空 env 的进程启动 `dist/win-unpacked` 仍能读取配置。当前仓库内写入的是本二创版发布构建使用的真实项目公共配置（Project URL + `sb_publishable_…`，二者按 Supabase 设计就是随客户端公开的；数据由 RLS 保护，**不包含** `service_role`、数据库密码或任何用户密钥）。使用自己的 Supabase 项目时用上面的 `--from-env` 覆盖；无账号后端需求时可用 `--clear` 恢复空模板。
3. 兜底：若渲染端构建期配置为空，Provider 会请求同源 `/api/account/config`（服务端按运行时 env → 嵌入 JSON 的顺序解析）再尝试；仍为空则 UI 显示「此版本未配置账号服务」，本地功能不受影响。

脚本与运行时都会拒绝：`sb_secret_…`、JWT `role: service_role`、无时区/非 https URL（`http://localhost|127.0.0.1` 仅本地开发允许）。**绝不使用或接受 `service_role` / 数据库密码**。

**已实际验证（2026-12-27，临时假项目，验证后已清除）**：

- `node scripts/account-config.mjs --from-env` 写入假 URL + 假 anon JWT → `node scripts/build-next.mjs` 干净构建成功（EXIT=0，无 Turbopack 警告）；`.next/static/chunks/*.js` 中检出嵌入的 URL 字符串（客户端 bundle 确实内联）。
- 清空 `NEXT_PUBLIC_*` 后启动 `.next/standalone/server.js`（模拟打包后无终端 env）：`/api/account/config` 返回 `{"configured":true,"url":"https://embedded-project.supabase.co",…}`（来自嵌入 JSON）。
- 反向（不写 JSON、仅运行期 env）启动 standalone：`/api/account/config` 同样返回 configured=true；并且 `/api/account/sync-state`、`POST /api/account/local/chats/apply`、`GET /api/account/local/chats` 在真实 `LH_DATA_DIR`/`LH_AUTH_FILE` 下工作正常（§11 记录）。
- `lib/account/public-config.json` 已恢复为空模板；`.next` 验证产物已删除，避免假配置残留。**最终构建前请由 lead 用真实项目重新 `--from-env` 并构建**。

## 4. 架构（渲染进程为主）

```
设置/侧栏 UI
  └─ AccountProvider（React，客户端）
       ├─ AuthManager ── SupabaseTransport（fetch 直连 /auth/v1、/rest/v1）
       │     └─ SessionStorage：Electron safeStorage IPC（主进程 DPAPI）｜Web localStorage
       ├─ CloudApi（分批 push ≤200、401 刷新重试一次、vault 行读写）
       ├─ SyncEngine（pull 全量 → 分集合合并 → 应用本地 → push → 处理返回行）
       ├─ VaultController（WebCrypto：派生/加解密/合并/重试；派生 key 仅内存）
       └─ LocalApi（同源 fetch）── /api/account/*（Next 本地服务，Node）
                                     ├─ local-store.ts → LH_DATA_DIR（chats/settings/graph/.account-sync.json）
                                     └─ LH_AUTH_FILE（userData/auth.json，0600）
```

- `/api/account/**` 自动受现有 `proxy.ts` → `src/server/desktop-access.ts` 保护（Electron 主进程自动注入 `x-learnharness-desktop`；浏览器/dev 走 Host + 同源规则），渲染端无需手工加 secret。
- 所有会改本机数据/元数据的操作在 Provider 里经过**同一个 promise 队列**串行执行；同步有单飞保护，自动触发（登录后、SSE `chats-changed`/`record-changed`/`turn-settled`/`sources-changed` 去抖 2.5s、设置保存、窗口聚焦、恢复联网、每 45s 且窗口可见）会合并为「本次完成后再跑一轮」。
- 本地应用远端变更后会发出既有事件：chat → `chats-changed`/`record-changed`；graph → `sources-changed`；设置应用后客户端 `notifySettingsSaved("general")`，并在「账号与同步」显示「已应用云端设置 → 重新加载」提示（不打断进行中的对话/回合）。
- 复习同步（增补）：复习 API/ReviewProvider 写入 `data/review/state.json` 后派发 `lh:review-changed`，AccountProvider 去抖 1.5s 触发同步；`SyncEngine` 在 `desktop.settings` 之后、`desktop.graph` 之前合并 `shared.review_item`（3b）与 `shared.review_settings`（3c）。应用远端复习数据后派发 `lh:review-synced`，ReviewProvider 刷新状态并重排提醒（不再派发 `lh:review-changed`，避免循环）。
- 渲染端读本地数据、加密与解密都在本机完成；口令与明文 API Key 不经过 Supabase，也不经过本地服务端路由的请求体（只有解密后的「合并结果」会在 `POST /api/account/local/secrets` 里发给本机 Node 进程写 auth.json；Windows 桌面本机服务视为可信边界；远程 Web 见 §9）。

## 5. 同步数据范围与脱敏

| collection | 本机来源 | 上传门槛 | 删除/tombstone | 备注 |
| --- | --- | --- | --- | --- |
| `desktop.chat` | `data/chats/<id>.json` 原样（含 messages/tree/turns/sideChats/imageSnapshots…） | 本机存在即候选（首次登录回溯） | 本机文件消失 → tombstone（`payload:null`，`deleted:true`，`client_updated_at=now`） | `client_updated_at` = `record.updatedAt`；写回保留原 JSON，不重写时间 |
| `desktop.settings` | `data/settings.json` 经 `sanitizeSettingsForSync` | **仅当本机 settings.json 存在**（用户保存过/已应用过远端） | 不 tombstone | 见下 |
| `desktop.graph` | `data/graph/**` 递归的 UTF-8 文本文件 | 本机存在即候选 | 文件消失 → tombstone | `client_updated_at` = mtime；`payload={content}` |
| `shared.conversation` | 由本机会话生成 `desktop:<chatId>` canonical | 有本机会话即回溯生成/更新 | 会话删除 → canonical tombstone | 只读；同账号跨端列表读取全部平台 |
| `shared.review_item` | `data/review/state.json` 的 `items`（ReviewItem v1） | 本机存在即候选（自动收录/手动加入的条目；首次登录随合并上传） | 本机条目被移除 → tombstone（`payload:null`）；同时记 `suppressedIds` | `client_updated_at = item.updatedAt`；采用远端 tombstone 后删除本地条目、suppress、清会话映射 |
| `shared.review_settings` | `state.json` 的 `settings`（仅 `settingsSavedAt>0`） | 仅当本机显式保存过 | 不 tombstone；远端 tombstone 忽略 | `client_updated_at = settingsSavedAt`；整条 LWW（`overrides` 整体替换） |
| `account.secrets` | auth.json 中 API-Key 形状条目（经 vault 加密） | 仅设置了口令且已解锁（或刚设置）时 | 不 tombstone | 仅由 vault 控制器处理，见 §8 |

**`desktop.settings` 脱敏**（`lib/account/settings-sync.ts`）：

- 只上传/应用已知顶层段：`version, general, dictation, claudeCode, antigravity, agent, models, customProvider, appearance, graph, records, compaction`；未知/未来顶层段**留在本机**（不上传、不被远端覆盖）。
- 设备本地字段永不上传，应用远端时保留本机值：`customProvider.credentialBindingId`、`agent.fileAccess`、`agent.prompts`。
- 递归剔除键名看起来像凭据的字段（`api_key/apikey/secret/token/password/credential/oauth/authorization/private_key/cookie/session`，大小写不敏感）；但标识符映射的键（`agent.tools`、`records`、`agent.models`、`customProvider.overrides`）不当敏感名误删（工具 id / 记录类型 id / 角色名 / 模型 id 不是密钥）。
- `auth.json` 绝不进入 settings；API Key 只走 `account.secrets`。
- 新设备/空数据：local settings 不存在 → 只拉取；不会把出厂默认值上传覆盖云端。应用远端时保留本机设备字段与未知顶层段；损坏的本机 settings 会按现有 store 规则修复为「文件访问受限」策略后再写入。
- `customProvider.baseUrl` / `dictation.customBaseUrl` 按 BRIEF 同步（已由现有 sanitizer 拒绝内嵌凭据/query/hash；localhost/LAN 地址在别机可能不可用，属预期）。

**`desktop.graph` 收录**：`nodes.jsonl`、`chains.jsonl`、`sessions.jsonl`、`coverage.jsonl`、`format.json`、`render-settings.json`、`positions.json`、`source-organization.json`、其它子目录 UTF-8 文本。**排除**（不上传、不拉取、不因它产生 tombstone，本机保留）：`sources.json`（含本机源文件绝对路径与路径 hash 的 `src_` id；由 sync-backend/lead 复核确认）、点文件、`.tmp-<uuid>` 原子写残留、`*.tmp/.temp/.part/.bak/.swp/.swo/.lock`/`*~`、二进制（含 NUL/非法 UTF-8/控制字符过多）、符号链接、>8 MiB 文件、路径含 `..`/绝对路径/反斜杠/Windows 非法字符或设备名（CON/NUL/COM1…）。应用远端路径时同样校验，且所有写入都限制在 `data/graph` 真实目录内（拒绝符号链接父级/目标）。

**复习与出题设置同步（2026-12-29 增补）**：

- `shared.review_item`：payload 为完整 ReviewItem v1（形状见 `docs/account-sync-architecture.md` §7.9；本地类型/校验在 `src/core/review.ts`），`client_updated_at = item.updatedAt`。本机更新严格单调；远端 payload 原样保存（hash 跨端稳定）；未知/高版本或畸形记录忽略（不覆盖、不 tombstone）。本机缺失且快照 live → tombstone；本地删除同时记 `suppressedIds` 并清对应会话映射；手动重新加入会清 suppress。远端 tombstone 采用后同样删除 + suppress + 清映射；仅首次见到的 tombstone 只记快照并 suppress，不回推。
- `shared.review_settings`：payload 为 ReviewSettings v1（`quiz`/`review`/`overrides`），`client_updated_at = settingsSavedAt`。**只有显式保存过（`settingsSavedAt>0`）才推送**；未保存的本机默认值只拉取、不覆盖云端。`settingsSavedAt` 单调；应用远端设置后设为远端时间；整条 LWW（`overrides` 整体替换）。远端 tombstone 忽略：有本机已保存设置时保持本地、不覆盖、不回推；本机未保存时只记 tombstone 快照。
- `suppressedIds`、`sessions` 映射、`reconcileInitialized`、`syncReset`、今日已发/稍后已通知标记、`review-device.json` 均为本机状态，不参与同步；`snoozeUntil` 在条目 payload 内，随条目同步。
- 损坏恢复：`data/review/state.json` 损坏时先备份再保守恢复，恢复后的空队列带 `syncReset`，引擎先忘掉 `shared.review_item` 的旧快照再拉取（`reviewResetPending`），**不会把云端条目误推 tombstone**；文件存在但不可读时以 `local_io` 阻塞同步。首次登录合并摘要/确认列出本机复习条目与已保存设置；换号/清空会删除 `data/review/`（含 suppressed/sessions/settings），不会上传到新账号。

## 6. 同步算法（`lib/account/sync-engine.ts` + `lib/account/merge.ts`）

元数据：`data/.account-sync.json`（0600，不上传，不参与同步）：

```jsonc
{
  "version": 1,
  "userId": "<uuid>", "email": "…", "boundAt": "ISO", "lastSyncedAt": "ISO",
  "records": {
    "desktop.chat": { "<id>": { "clientUpdatedAt": "ISO UTC", "hash": "sha256 hex | deleted", "deleted": false } },
    "desktop.settings": { "settings": { … } },
    "desktop.graph": { "nodes.jsonl": { … } },
    "shared.conversation": { "desktop:<id>": { … } },
    "shared.review_item": { "<itemId>": { "clientUpdatedAt": "ISO UTC", "hash": "sha256 hex | deleted", "deleted": false } },
    "shared.review_settings": { "settings": { … } }
  },
  "vault": { "configured": true, "lastKeysHash": "…", "lastVaultNames": ["DEEPSEEK_API_KEY"], "lastEnvelopeHash": "…", "lastEnvelopeClientUpdatedAt": "ISO", "salt": "base64", "iterations": 600000 }
}
```

- `hash = sha256(stableStringify(payload))`（键序无关，Postgres `jsonb` 往返后仍一致）；graph 为 `sha256(content)`；tombstone 为常量 `"deleted"`。hash 只用于本机变更检测，不写云端。
- 本机「有效状态」由「当前数据 + 上次同步快照」推出：
  - 当前 hash == 快照 hash 且快照为 live → **干净**：有效 `client_updated_at` 取快照时间（**文件 mtime 被远端应用刷新不会污染 LWW**）。
  - hash 变化 → **脏**：时间取本机原始时间（chat.updatedAt / settings mtime / graph mtime / review item.updatedAt / review settings savedAt）。
  - 本机记录消失且快照为 live → **脏 tombstone**（时间 = 本次运行 now）；快照已是 deleted → **干净 tombstone**（保留原 tombstone 时间）。
  - 从未见过的远端记录（本机无、快照无）→ 只应用（新设备恢复）；本机无快照的本机记录 → 首次合并候选。
- 决策表（`decideMerge`，与 architecture §8.2 一致）：远端缺失 → 推送（干净 tombstone 且远端行已不存在 → 不重复推）；本地缺失 + 远端存在 → 应用远端；双 tombstone → 无操作；tombstone vs live / 双 live 且内容不同 → 时间较新者胜，**时间戳相等时只有脏的本地一方胜出**（服务端 `>=` 接受来者覆盖）；本地干净而远端变化 → 应用远端；本地脏而远端未变 → 推送本地。
- 每轮：读元数据 & 校验 `meta.userId === 当前登录 userId`（否则 `isolated_account`/`not_bound`，**不上传任何数据**）→ 拉取全部行（limit 500 + offset 循环，仅取已识别集合：`desktop.chat`、`desktop.settings`、`desktop.graph`、`shared.conversation`、`shared.review_item`、`shared.review_settings`、`account.secrets`，共 7 个；忽略未知集合 `android.*` 等）→ 依次合并 chats → settings → **review item → review settings** → graph → canonical → 写回元数据；每阶段结束就持久化元数据（崩溃/断网后下一轮幂等续跑）。
- **推送**：每集合分批 ≤200（服务端上限 500）；`push_sync_records` 返回本次输入键的当前行。返回行与推送内容「时间戳相同 + deleted 相同 + payload hash 相同」→ 接受并写快照；否则服务端保留了更新的远端行（并发写入）→ 同样应用该行到本机（chat/settings/graph/review item/review settings），canonical 仅更新元数据。返回行缺失/畸形 → 记为冲突，不推进快照，下一轮重试。
- **乐观并发**：应用远端时带上合并决定前读到的 base（chat 的 `updatedAt`；settings 的 payload hash；graph 的 content hash；review item 的 `updatedAt`；review settings 的 `savedAt`）。本机在同步途中被用户/回合修改 → base 不匹配 → 路由返回 `conflict`，不改文件、不推进元数据，下一轮自动重试（不会用旧远端覆盖新本机写入）。
- **重试**：拉取与每次推送使用 `withRetry`（默认 3 次，指数退避 500→1000ms，上限 4s；429 尊重 `Retry-After`，上限 60s）。401 → AuthManager 用 refresh token 刷新一次并重试一次；仍失败 → `session_expired`：清除会话与派生 key，保留本机数据/元数据，要求重新登录。网络/5xx → `offline`/`error` 状态 + 手动重试 + 自动下一轮。
- **canonical**：见 §7。`desktop:<id>` 的 canonical 只在本机有该 chat 或本机曾同步过它（有快照）时参与合并；**只存在于云端、属于另一台电脑的 desktop 会话不会被本机 tombstone**（新设备只读取，不会误删别人的会话）。本机会话删除是权威：canonical 随 chat 一起 tombstone（若该 chat 本轮合并出现冲突则延后）。canonical 生成/上传不改变原生会话；同 `chat.updatedAt` 的 canonical 不重复读取会话内容（快照命中时跳过构建），首次登录/会话更新时才读取。
- **复习阶段（增补）**：3b `shared.review_item` 用 `updatedAt` 做 LWW、`baseUpdatedAt` 做乐观校验；远端 payload 原样保存；tombstone/suppress/损坏恢复见 §5。3c `shared.review_settings` 用 `settingsSavedAt` 做 LWW、`baseSavedAt` 做乐观校验；`savedAt=0` 只拉不推；远端 tombstone 忽略；`overrides` 整体替换。
- **自动同步触发**：登录/启动恢复后立即；本机变化（SSE 事件去抖 2.5s；`lh:settings-saved`；**复习本地变更 `lh:review-changed` 去抖 1.5s**）；窗口聚焦 1.2s；恢复联网 0.3s；每 45s（仅窗口可见且 `navigator.onLine !== false`）；「立即同步」手动。进行中再次触发 → 合并为完成后再跑一轮（`pending`）。
- **settings 重载提示**：应用了远端设置的一轮会在 UI 显示「已应用云端设置 → 重新加载」；不自动刷新页面，避免打断正在进行的会话/输入。
- **冲突提示**：每轮结果带 `conflicts` 数量；若有记录本轮未能应用/推送（例如同步途中本机又被修改、或远端会话版本高于本应用），「账号与同步」显示警告「本次同步有部分记录未能应用…将在下次同步时重试」，本机数据与未推进的元数据保留，下一轮幂等重试（不会用旧数据覆盖新数据）。
- **清号**（换账号确认后）：`chats/`、`graph/`（含 `sources.json`）、`jobs/`、`prompts/`、`themes/`、`debug/`、**`review/`（`data/review/state.json`，含 suppressed/sessions/settings）**、`settings.json`、`auth.json`、`data/.account-sync.json` 全部删除，再重建空的 chats/graph 目录；下载的语音模型（`data/dictation/models`）是设备缓存，保留。之后写入新账号绑定再拉取云端；新账号绝不会看到旧账号本机数据。

**已知取舍**：同步是渲染进程驱动，应用未运行时不会后台同步（再次启动/登录后自动补齐）；canonical 每轮只对变化会话重算；graph 是整文件 LWW（同一文件的并发离线编辑按 mtime 较新者胜）；设置按整记录 LWW（`customProvider` 等整段随较新记录走）；复习条目为记录级 LWW（历史随条目，极端并行可能丢失败者的一次历史），复习设置为整条 LWW（`overrides` 整体替换）；「远端更新 + 本地干净」时应用远端（不按时间比较）；服务端无 DELETE，只发 tombstone。

## 7. 跨平台 canonical 只读对话（`lib/account/canonical.ts`）

- 严格 v1：`{schemaVersion:1,id,sourcePlatform:"desktop",sourceSessionId,title,mode,createdAt,updatedAt,messages:[{id,role,createdAt,markdown}]}`；时间一律 ISO-8601 UTC（`toISOString()`）；`id = "desktop:"+chat.id`，`record_id` 同值；`mode`: `teach`/缺省 → `learn`，`practice` → `practice`，插件会话类型 → `unknown`。不含 `notePoints`，不写未知字段。
- **消息投影复用现有「导出为 Markdown」的 learner-visible 引擎**（`readableTranscriptBlocks`，基于 `sessionMarkdown(..., {learnerRecord:true})` 的同一逻辑，仅去掉锚点）：学习者/教师正文、题卡（题干/选项/已选/正误/解析/参考答案——只在已作答且未跳过时出现）、练习卡、学习者笔记与提交、计划等。
- **绝不包含**：模型 reasoning/thinking（助手的 thinking 块不渲染）、原始工具参数/工具调用 JSON、失败输出调用、侧会话（`sideChats`）、side-question 等隐藏 custom 标记、`imageSnapshots` base64、`turns/extractions/settings/antigravityResume`。`sessionMarkdown` 的既有测试保证未作答/跳过/报错的题不显示正确答案/解析/参考答案；本模块另有回归测试（未作答题的 correctAnswer/explanation/options 不出现）。
- **计划**：`record.tree`（原生计划树）渲染为可读「### Learning plan」列表（标题、摘要、前置 `(after: …)`）；plan-block custom 消息在导出投影里本就隐藏。
- **占位**：会话含图片/附件内容 → 追加一条占位说明（不传图片数据）；插件会话类型（`kind` 非 teach/practice）→ 追加一条「desktop-only plugin session…」占位说明；画布/代码工作区/PDF 标注等桌面专属内容不会以原始数据出现。
- 会话级 `title` 清理控制字符并截断 200 字符；空/坏记录有防御（忽略非消息项、坏时间回退），不抛错。
- 阅读端 `parseCanonicalConversation` 严格校验（schemaVersion=1、平台、模式、消息）；畸形/未来版本记录跳过，不半渲染；未知字段（如 Android 可能附带的 `notePoints`）忽略。`record_id` 必须等于 canonical.id（引擎再校验）。阅读页使用 `PassiveMarkdown`（无原始 HTML/图片/嵌入/富代码围栏，仅显式 https 链接；沿用应用既有被动渲染器）。

## 8. E2E API Key Vault（`lib/account/vault-crypto.ts` + `vault-controller.ts`）

**信封（v1）**

```json
{ "v": 1, "alg": "AES-256-GCM", "kdf": "PBKDF2-HMAC-SHA256", "iterations": 600000,
  "salt": "<base64 16B>", "iv": "<base64 12B>", "ciphertext": "<base64 ciphertext||16B tag>" }
```

- 明文（UTF-8，键排序、无空白）：`{"v":1,"keys":{"DEEPSEEK_API_KEY":"…",…}}`，仅 string→string。
- PBKDF2-HMAC-SHA256，600000 次 → 256-bit key；AES-256-GCM，12B 随机 IV，128-bit tag；AAD 固定 UTF-8 `learnharness-api-keys-v1`；Base64 标准字母表带 `=`。加密用 WebCrypto（渲染端）。密钥派生用 non-extractable `CryptoKey`。
- `payload` = 信封对象本身，存在 `account.secrets / api_keys`；`client_updated_at` = 上次写入时间；不使用 tombstone。
- 未知 `v/alg/kdf` → `vault_unsupported`，不覆盖、保持锁定并提示升级；损坏信封 → `vault_corrupt`；无法解密的密文/错误口令 → `vault_wrong_passphrase`（先解密后写入，失败不改本机/云端任何内容）。

**salt / IV 生命周期（lead 确认，与 Android 对齐）**

- 设置 / 修改 / 重设口令：生成**新随机 salt**（16B）+ 新派生 key + 新 IV，`client_updated_at` 取 `max(now, 远端 ts + 1)`，替换云端 vault。
- 同一口令生命周期内的增量写回（新增/删除 Key、解锁合并、并发重试）：**保留原 salt/iterations/kdf/alg**，只生成新的随机 12B IV，重新 AES-GCM 加密并更新 `client_updated_at`。派生 key 以 `(salt, iterations)` 缓存在内存（渲染端），不落盘；锁定/退出/刷新页面/换 salt 时清除。**绝不复用 key+IV**（每次 `encryptVaultWithKey` 都随机 IV；测试断言所有写入/重试的 IV 互不相同）。
- 其他设备发现云端 salt 变化（口令被改/重设）→ 清缓存、不覆盖远端、状态显示「已锁定 + 口令已变更」，要求输入新口令解锁；`syncUnlocked()` 返回 `locked/saltChanged`，不抛错阻断主数据同步。
- 推送被拒（返回行比本地新）：若 **salt 相同** → 用缓存 key 解密远端 → 合并（本地同名值优先、保留远端未知键、本地新增合并、本地移除生效）→ 新 IV + 更新 `client_updated_at` → 重试（最多 2 次重试）。若 **salt 不同** → 立即停止、清缓存、`vault_salt_changed`，绝不覆盖远端。未知格式 → `vault_unsupported`。
- 撤销/移除：元数据只保存 `lastVaultNames`（键名，不含值）。解锁/合并时 `removed = 上次键名 − 当前本机键名`，移除会从合并结果中去掉，避免已删 Key 被云端旧密文「复活」。远端变化且本地未变 → 以远端为准（含远端移除）；本地变化 → 本地优先并保留远端未知键；双方都变 → union（本地同名优先）+ 本地移除。首次在该设备解锁 → union（本机同名优先）。**跨端口径（与 android-lead 对齐）**：删除写回为桌面端语义（桌面↔桌面有效）；Android 本期不实现删除写回（无 `lastVaultNames`，按「本机非空 Key 优先」合并），因此若某台 Android 本机仍保留被桌面删除的 Key，它会在下次保存/解锁合并时把该 Key 合并回 vault；若 Android 本机也没有该 Key 则不会复活。详见 §13。
- 本机 `auth.json`：只处理 API-Key 形状的字符串条目（`*_API_KEY`、`*_API_TOKEN`、`HF_TOKEN`，排除 `LH_*`/`__*`）；保留 OAuth 绑定、`LH_CUSTOM_AUTH_BINDING`、`LH_CUSTOM_STT_AUTH`（对象）等非 API-Key 记录。`applySecrets` 以 key-map hash 做乐观并发；冲突返回 `local_conflict` 而不写；写文件保持 0600 原子写。未知平台键名保留在 vault 内（不写进桌面 auth.json，若不符合桌面键名规则）。
- 流程：`设置同步口令`（云无 vault；本地 Key 可为空，稍后添加后同步）；`解锁`（新设备/重启后；错误口令明确报错且不改任何数据）；`锁定`（清内存 key，其他数据照常同步）；`重设同步口令`（仅本机 Key；需确认旧密文不可恢复；无本机 Key 时拒绝 `vault_no_local_keys` 以免清空云端）；`修改同步口令`（已解锁时入口）。未解锁时 vault 不写；主数据照常同步，UI 显示锁定状态与提示。
- 互操作向量：`tests/fixtures/account-vault-vectors.json` 含 3 组固定测试口令/假 Key（第一组与 architecture §9.4 的 `qingxue-test-passphrase-2026` 向量的期望密文逐字节一致，已用 Node crypto 独立核对）；`tests/account-vault.test.ts` 用 WebCrypto 解密向量并复现相同 ciphertext。

## 9. 安全模型与边界

**Windows 桌面（主要场景，E2E 完整）**

- 应用 = 本机 Electron 壳 + 127.0.0.1 上的 Next 服务（`LH_DESKTOP_SERVER=1`、每次启动随机 `LH_DESKTOP_API_SECRET`、`/api/**` 校验 `x-learnharness-desktop`；数据在 `%APPDATA%\Qingxue`，`LH_DATA_DIR`/`LH_AUTH_FILE` 注入）。
- 渲染端直接与 Supabase 通信（HTTPS）；本地服务只接触本机数据。登录密码只发给 Supabase Auth；同步口令、派生 key、明文 API Key 只在渲染进程内存/本机文件中；Supabase 只收到 vault 信封密文与普通同步载荷。
- 会话令牌：主进程 `safeStorage`（DPAPI）加密后写 `userData/account-session.bin`（0600 原子写），渲染端只经 `window.lh.accountStorage` 四个窄 IPC（`available/get/set/clear`）读写整段 JSON；仅受信窗口主帧且同源可调用；不记录 token。`safeStorage` 不可用/解密失败 → 视为未登录并告知渲染端（浏览器回退 localStorage，UI 明示「浏览器模式」）。
- 日志/崩溃：账号代码不 console.log 载荷、token、口令、API Key；错误只带稳定错误码与（内部）简短英文 detail；`/api/account/*` 错误只返回 `{error:code}`，不回显输入。
- 本机元数据、binding、hash 在 `data/.account-sync.json`（0600）；auth.json 0600；复习状态 `data/review/state.json` 仅含条目/设置/本机 suppress 等（无凭据）；本机服务端视为可信边界（本机其他进程/恶意软件不在防护范围；OS 账户安全与磁盘加密由用户负责）。

**Web 部署**

- 同一份代码可在浏览器运行：会话存 `localStorage`（`qingxue:account-session:v1`）；`/api/account/*` 仍由同源/Host 规则保护，但**没有 Electron 的 per-launch secret**。若页面由**远程服务器**托管，该服务器可以篡改页面代码，从而在解锁期间看到口令与明文 Key（即使加密本身在浏览器完成）；普通同步数据（会话/设置/图谱/canonical/复习条目与设置）本机本来就以明文存于该服务器/浏览器，由部署者负责访问控制。UI 与文档明确：**端到端 API Key 同步面向 Windows 桌面版与 Android App**；远程 Web 部署时请自行评估或避免在远端 Web 输入同步口令。部署在用户本机的 Web 模式（localhost）与桌面安全边界大致相同（本机服务可信）。
- Supabase 项目所有者/管理员可在控制台看到云端明文普通数据与 vault 密文，但无口令不能解出 API Key；RLS 保证账号间隔离；publishable key 公开。`service_role`/数据库密码只有项目所有者持有，不进入应用、不写入日志或仓库。

**隐私/数据最小化**

- 上传：会话原样（含完整对话/卡片/计划等）、脱敏 settings、graph 文本快照（不含本地来源路径）、canonical 只读副本、复习条目（知识点标题/内容、FSRS 状态、复习历史）与复习/出题设置（默认与知识点覆盖）、vault 密文、账号昵称/邮箱、同步元数据行。
- 不上传：auth.json 明文/OAuth、同步口令/派生 key、本机绝对路径（`sources.json`、`agent.fileAccess`、`agent.prompts`、绑定 nonce）、`data/prompts`、`data/themes`、jobs/debug 日志、语音模型、`sideChats` 到 canonical、图片 base64 到 canonical、模型 reasoning/工具私有参数到 canonical、本机提醒标记（今日已发/稍后已通知）、`suppressedIds`/复习会话映射、`review-device.json`（关闭到托盘/开机自启）。
- 隐私提示：复习系统通知在本机显示知识点标题与到期摘要，可能出现在系统通知中心；共享屏幕/截图时注意。复习 payload 不含 API Key，API Key 仍只走 E2E Vault。

## 10. 账号绑定、首次登录与换号

- 登录成功（或启动恢复会话）后：读 `data/.account-sync.json` 绑定与本地摘要。
  1. 已绑定同一 userId → 正常同步。
  2. 未绑定 + 有本机数据 → 显示合并确认（默认推荐「合并本机数据」；另有「清除本机数据，仅使用云端副本」与「取消登录」）。合并：写绑定 → 同步（本机为候选、远端按 LWW 合并、显示结果）；清除：清本机账号数据 → 绑定 → 只拉取。取消：退出新会话，本机数据不动。
  3. 已绑定另一个 userId → 显示换号确认（列出旧账号邮箱、将清除内容、明确「旧数据绝不上传新账号」）；确认：清本机账号数据 → 写新绑定 → 拉取；取消：退出新会话，保留旧绑定/本机数据。本机数据为空也要求确认（绑定关系仍属于旧账号）。
  4. 元数据损坏/读不出 → 报错 `local_io`，**不**视为未绑定，不自动上传；UI 提示。
- 页面刷新/关闭设置后若确认尚未完成：会话已存，`pendingChoice` 在 Provider 内保留（重新打开设置/账号分区仍显示确认），期间不自动同步、不上传；取消或确认后继续。
- 退出登录：清除 Supabase 会话（safeStorage/localStorage）、清内存派生 key、清云端会话缓存与同步状态；**本机数据保留并继续绑定该账号**；同账号再次登录直接续同步；换号则走上面的清除确认。
- 换号后 UI 提示建议重新加载（`reloadRecommended`）；本机应用远端设置的轮次提示重新加载以生效（语言/外观等）。清除时服务端发出 `chats-changed`/`sources-changed` 让侧栏/图谱刷新。

## 11. 测试

新增测试（全部离线可跑，无真实项目/真实 Key）：

| 文件 | 覆盖 |
| --- | --- |
| `tests/account-vault.test.ts` | 3 组独立 Node-crypto 互操作向量（含 architecture §9.4 向量）解密/复现密文；错误口令；AAD/密文/IV/salt 篡改；未知 v/alg/kdf；坏 base64/长度；密钥生命周期（同 salt 新 IV、换口令新 salt）；键名过滤；明文确定性 |
| `tests/account-vault-controller.test.ts` | 设置/解锁/锁定/修改/重设；新设备恢复；增量同 salt 新 IV；本地新增/移除与远端未知键合并；错误口令零副作用；salt 变化清缓存不覆盖；并发同 salt 推送被拒→合并重试；并发不同 salt 停止；未知格式不覆盖；损坏信封；短口令旧 vault 解锁；local_conflict；云端行缺失重建；`account.secrets/api_keys` 形状 |
| `tests/account-merge.test.ts` | `localState`/`decideMerge` 的 LWW/tombstone/相等/复活/干净 vs 脏规则、`settledMeta`、`pushAccepted`、`mergeKeyMaps`、时间规范化 |
| `tests/account-sync.test.ts` | 内存本地 + 假云（真实 LWW/返回行语义）：首次合并、新设备恢复、双向 LWW、tombstone 传播/不重复/复活、账号隔离（isolated/unbound 不上传）、乐观冲突重试、网络重试/耗尽、settings 脱敏与设备字段保留、graph 排除/非法路径、canonical 上传/占位/tombstone/不误删他机会话、205 条分批 ≤200、二次同步无操作 |
| `tests/account-canonical.test.ts` | 严格 v1 字段/UTC/确定性；reasoning、原始工具参数、失败输出不泄漏；**未作答题**不泄漏选项/正确答案/解析/参考答案；侧会话/侧问题/图片快照排除 + 占位；计划树渲染；mode 映射；插件占位；坏记录防御；阅读端校验/未知字段/Android 记录 |
| `tests/account-auth.test.ts` | 配置解析（publishable/anon/service_role 拒绝/URL）；请求头（apikey + Authorization anon vs 用户 token）；注册/确认邮箱分支；错误码映射；429 Retry-After；分页 500×N；profile PATCH + 缺失行修复；logout；vault 行读取；AuthManager 恢复/刷新/单飞/401 重试一次/断网保会话/换 token 后仍 401 → session_expired/资料更新；CloudApi 205→200+5；三种会话存储适配器；源码无 service_role/secret |
| `tests/account-local-store.test.ts` | 真实临时目录：chats 列表/读取/创建/更新/删除/乐观 base/坏 payload/非法 id；settings 读取脱敏/应用保留设备字段与未知段/损坏修复/base 冲突；graph 遍历排除（sources.json、点文件、tmp、二进制/非法 UTF-8、符号链接、Windows 设备名）/路径穿越/符号链接目标/删除；auth.json 只取 API Key/保留保留记录/removeMissing/0600/损坏不覆盖；元数据校验/损坏报错/摘要；清号范围与保留语音模型 |
| `tests/account-routes.test.ts` | 真实路由 + 真实磁盘（临时 LH_DATA_DIR/LH_AUTH_FILE）：config 未配置→env 配置→service_role 拒绝不回显；sync-state GET/PUT/坏形状/损坏；clear-local；chats/settings/graph/secrets 的 GET/POST/坏 body/冲突/排除路径 |
| `tests/account-ui.test.tsx` | 各状态英文 SSR（断言无中文字符）+ 中文 SSR：加载/未配置/登录错误/确认邮箱/会话过期/合并确认/换号确认/已登录（资料、同步、vault 各状态、隐私与存储说明、离线/失败/待处理/已应用设置/切号重载提示/持久化告警）；云端会话列表/空/加载/错误；阅读页（角色、来源、只读、空会话、中英）；校验与全部错误码双语；linkedom 交互（切注册页、空表单校验、错误清除、确认按钮动作） |
| `tests/account-electron-store.test.ts` | 主进程 store：加密落盘（文件不含明文 token）/读写/清空/坏载荷拒绝/不可解密视为未登录/safeStorage 不可用不崩/仅受信窗口主帧同源可调所有通道 |
| `tests/review-sync.test.ts` | 复习同步：`savedAt` 门槛、LWW/tombstone/suppress、不复活、远端 settings tombstone 忽略、损坏恢复不 tombstone 云端 |
| `tests/review-account-ui.test.tsx`、`tests/review-ui.test.tsx`、`tests/review-reminder.test.ts`、`tests/desktop-review.test.ts` 等 | 复习账号 UI/同步结果、复习页/日历/自评、提醒调度、Electron 托盘/通知/关闭到托盘/IPC（完整清单见 `docs/review-and-quiz.md` §6） |

运行（PowerShell；`NODE_ENV=test` 让 i18n 默认英文）：

```powershell
$env:NODE_ENV = "test"
npx tsx --test tests/account-auth.test.ts tests/account-canonical.test.ts tests/account-local-store.test.ts tests/account-merge.test.ts tests/account-routes.test.ts tests/account-sync.test.ts tests/account-ui.test.tsx tests/account-vault-controller.test.ts tests/account-vault.test.ts tests/account-electron-store.test.ts
```

task-17 时结果（2026-12-27）：**145 项全部通过**（含新增「远端 settings tombstone 不删本机/不自动回推」）。既有相关测试（`settings-dialog-interaction`、`settings-signal`、`chat-dev-render`、`page-surface-integration`）52 项通过；`node scripts/check-i18n.mjs` 通过（词典 2586 条，全部静态 key 有中文）；对新增/修改文件 `eslint` 无错误；`npx tsc --noEmit` 无错误；`npm run build`（含 `next build` 类型检查）成功，`/api/account/*` 8 条路由全部生成。

2026-12-29 复习增补结果：`npx tsc --noEmit` 通过；`npm run i18n:check` 通过（2779 entries / 1883 static keys）；复习相关套件合计 **233/233**；FSRS-6 核心 53 项通过；account 相关批量 **251** 项通过；chat/prompt 批量 **103** 项通过；Electron 相关 **87 pass / 5 skip**（Electron 代理另报 dev shell 25/25、packaged 12/12，根代理未复跑）；`npm run build`、server build/smoke、`electron-builder` 成功。**完整 `npm test` 未全绿**：最近全量 8011 tests / 7805 pass / 179 fail；仓库基线 `.tests-full2.log`（12-27）为 7604 tests / 7420 pass / 160 fail；失败集中在 antigravity / ACP / remote model catalog / plugin / network / provider-routing 等环境或既有问题。详见 `docs/review-and-quiz.md` §8。以上数字仅表示对应定向套件/构建结果，不代表全量通过。

为新增的 `account` 设置分区与 `accountStorage` 预加载桥，同步更新了既有测试期望（`bae1351`）：`tests/chatgpt-connection-ui.test.tsx`（导航 ids 增加 `account`，位于 `general` 与 `core-plugins` 之间）、`tests/desktop-platform.test.ts` 与 `tests/file-path-preload.test.ts`（`window.lh` 键列表增加 `accountStorage`）；顺带把 `desktop-platform` 的 `/fixture/server-data` 断言改为 `path.resolve(...)`，修复 Windows 上 host 路径语义导致的既有失败（POSIX 结果不变）。三文件 **82 项通过**。`tests/plugin-*`、`tests/settings-*` 等既有测试按上文 313 项通过。

> 注意：验证期间曾出现 `dist-qingxue-verify/`（lead 的验证构建产物）参与类型检查/打包追踪导致 `tsc`/`next build` 报错的情况（该目录后来已被 lead 移走）。已把 `dist-*` 加入 `tsconfig.json` 的 `exclude`（一行，不影响既有 `dist` 排除）；同时建议验证构建产物不要留在仓库根目录（Next 的文件追踪可能把其中的副本当作源码）。`.next` 若残留旧追踪缓存，清理后再构建。

## 12. 真实 Supabase E2E

### 12.0 验证清单（对照 architecture §10.3）

准备：按 `docs/account-sync-setup.md` 建项目、关闭 Confirm email、执行 `supabase/schema.sql`，取得 Project URL + anon/publishable key；`node scripts/account-config.mjs --from-env`；`npm run build` 后打包/运行桌面应用（或 `npm run dev` + 浏览器）。真实 E2E 需验证（对应 architecture §10.3）：

1. **配置嵌入**：清空终端的 `NEXT_PUBLIC_*` 环境变量后启动 `dist/win-unpacked/Qingxue.exe`（EXE 文件名为保留技术标识；或 standalone server），账号 UI 显示已配置、可注册/登录；`curl http://127.0.0.1:<port>/api/account/config` 返回 configured=true（仅本机验证用，勿公开此端口）。
2. **注册/登录/退出/资料**：注册 A（昵称）→ 自动登录或提示确认邮箱（应已关闭 Confirm email）；登录错误密码 → 中文错误；修改昵称 → profiles 更新且其他设备可见；退出 → 本机数据保留。
3. **首次合并**：A 先在本机积累会话/设置/图谱/API Key → 登录 → 出现合并确认 → 合并后检查云端 `desktop.chat`、`desktop.settings`、`desktop.graph`、`shared.conversation`、`account.secrets`；`sources.json`/`fileAccess`/`prompts`/绑定 nonce/明文 Key 不在云端；Supabase 表里 `account.secrets.payload` 只有信封密文；`data/.account-sync.json` 绑定 A。
4. **新设备/新目录恢复**：换 `--user-data-dir`（或另一台电脑/新 `LH_DATA_DIR`）登录 A → 不弹合并提示（无本机数据）→ 拉回会话/设置/图谱/云端会话列表；设置应用后提示重新加载；`sources.json` 不在本机生成；API Key 显示锁定 → 输入同步口令 → 恢复本机 auth.json 且不产生新 vault 推送。
5. **A/B 隔离**：在已绑定 A 的同一设备登录 B → 出现换号确认 → 取消（保留 A）不产生 B 的任何上传；确认 → 本机 A 数据清除、拉取 B（空）；Supabase 中 B 的 `sync_records` 不含 A 内容；`sources.json` 等未上传。B 的新会话不覆盖 A。
6. **LWW/删除/冲突**：两台设备（或两个 userData 目录）登录 A：设备 1 改会话 → 设备 2 稍后改同一会话 → 较新者胜；设备 1 删除会话 → 设备 2 同步后本机文件消失且云端为 tombstone、canonical 同步 tombstone、不再复活；设备 2 同时离线改旧会话 → 不覆盖删除（按时间较新者）。
7. **离线/重试/401**：断网同步 → 离线状态 + 本地数据保留；恢复网络/点击立即同步 → 成功；手动把 access token 过期/撤销 → 刷新一次成功或提示重新登录（本机数据保留）。
8. **Vault**：A 设口令保存 Key → 设备 2 解锁恢复；错口令明确报错且本机/云端不变；设备 2 新增 Key → 设备 1 同步后 key 合并、salt 不变、IV 变化、设备 1 仍用缓存 key（无需重输）；设备 1 移除 Key → 设备 2 同步后移除；A 在设备 1 重设口令 → 设备 2 同步显示锁定/口令已变更且不覆盖，输入新口令后恢复；旧密文不可用；未解锁时其他数据照常同步；未知 v/alg/kdf 不覆盖（可手工改表模拟）。
9. **云端会话只读**：Windows 会话出现在「云端会话」标「电脑」，Android 会话标「手机」；列表/详情只读、Markdown 正常、不泄露未作答答案（结合 Android 侧 fixture）；两端互不修改原生会话。
10. **Electron 安全存储**：登录后确认 `%APPDATA%\Qingxue\account-session.bin` 存在且非明文 token；重启应用保持登录（或接近过期自动刷新）；删除该文件/DPAPI 不可用场景表现为需重新登录而非崩溃。
11. **构建产物**：最终打包后含真实 URL/key（or 公共配置嵌入）且无 `service_role`/数据库密码；`supabase/tests/e2e-real.mjs` 由 sync-backend 执行（注册 A/B、RLS/LWW 隔离），结果回填 architecture 文档。
12. **复习同步（2026-12-29 增补）**：登录合并摘要列出本机复习条目与已保存设置；云端出现 `shared.review_item` / `shared.review_settings`；Android 加入/评分/删除后桌面同步更新；`shared.review_item` 达到 live 后 suppressed 清空；确认未重新执行 SQL。详见 §12.2 与 `docs/review-and-quiz.md` §8。

### 12.1 真实执行结果（2026-12-28）

项目：`https://imakpprjfyxnkcrjjrsm.supabase.co`（真实 Supabase 免费项目，用户创建并执行了完整 `supabase/schema.sql`，关闭 Confirm email；客户端只嵌入 Project URL 与 `sb_publishable_…`）。测试账号均为一次性 `@example.com` 账号，**不含任何真实用户数据/真实 API Key**；真实 Key 的 DeepSeek 云端语音调用未测试（见 §13）。

**后端契约（真实 PostgREST/Auth）**：`supabase/tests/e2e-real.mjs` → **48 passed, 0 failed**：注册+自动 profile 触发器、profiles RLS、匿名访问被拒（401/42501）、RPC 输入校验、LWW（旧记录被拒/同时间戳来者胜/更新被接受）、tombstone、批次内重复、返回排序、A/B 账号隔离、直接写表受约束、500 条批量上限、清理 tombstone。

**桌面端真实流程**（隔离 `win-unpacked` + 专用 `--user-data-dir` 与 `APPDATA`，终端没有任何 `NEXT_PUBLIC_*` 环境变量；`Configured` 来自嵌入的 `public-config.json`）：

- **注册/合并**：本机预置 1 个会话、settings、6 个图谱文件（`nodes/chains/coverage/sessions/positions/render-settings`）、`auth.json` 两个假 Key；UI 注册 A（昵称）、出现「合并本机数据并登录」→ 合并成功。云端共 **10 条**：`desktop.chat` 1、`desktop.graph` 6、`desktop.settings` 1、`shared.conversation` 1、`account.secrets` 1；**`sources.json` 未上传**；`shared.conversation` 含完整会话内容；`desktop.settings` payload 仅 `models/general/version/customProvider`。
- **Vault**：在账号页设置同步口令 → 状态 `unlocked`，本机 2 个 Key；云端 `account.secrets` 为 7 字段信封（`v=1, alg=AES-256-GCM, kdf=PBKDF2-HMAC-SHA256, iterations=600000, salt 16B, iv 12B, ciphertext`），payload 不含明文 Key；用口令独立解密得到两个 Key 与原值一致。
- **新设备恢复**：全新 `profile-b` 登录 A（无合并提示）→ 自动拉取 1 个会话、6 个图谱文件、settings；本机生成 `chats/chat_…json`、`graph/*`、`settings.json`、`.account-sync.json`，**没有 `sources.json`**；云端会话列表 1 个；设置应用后提示重新加载。Vault 初始 `locked`：错误口令 → 明确报错且本机 API Key/其他数据未改；正确口令 → 恢复 `auth.json` 两个 Key、状态 `unlocked`。
- 备注：首次 seed 的 `auth.json` 被 Windows 工具写成带 UTF-8 BOM，导致密钥库读出失败（应用正确报「无法读写本机数据」）；重写为无 BOM 后恢复，属测试 seed 问题，应用本身写入无 BOM。UI 自动化打开设置用 `account-entry` 入口比 Ctrl+, 稳定；截图在 `F:\Study\qingxue-work\`。

**安卓端真实流程与跨端只读（真实 Android 16 模拟器 + 同一真实项目）**：

- **首轮（账号 A）**：桌面已上传 `desktop:chat_my5whz5i_613548f6`；安卓 seed 1 个会话/2 条要点/settings 后登录合并 → `android.session` 1、`android.note` 2、`android.settings` 1、`shared.conversation android:session-and-e2e-1` 上传成功，canonical 含题卡作答/计划/要点且未作答答案不泄露，`android.settings` 不含 Key；真实 Android Keystore 登录态持久化与 Vault 解锁成功（约 10–20 秒 PBKDF2 600k；云端保险库 2 个 Key，解锁后本机 `qingxue_settings.xml` 的 `api_key` 恢复为 DEEPSEEK 测试 Key）。**发现阻塞 bug**：安卓首次合并把只读拉取的 `desktop:*` canonical 误标 tombstone（同步摘要「删除 1 条」、桌面 canonical 变 `deleted=true`）；原因/修复见 Android 仓库 `SyncEngine.kt` 提交 `1c0d47d`（canonical 仅本机拥有的 `android:<id>` 才可因本地缺失发 tombstone；`desktop:*` 与他机只读 canonical 永不 tombstone；补 4 个 `SyncEngineTest` + 1 个 `AccountManagerTest` 回归，全量 393 测试通过）。
- **修复后复验（新账号 C，避开账号 A 云端的旧 tombstone）**：桌面 profile C 登录合并 → 9 条记录（desktop.chat 1、desktop.graph 6、desktop.settings 1、shared.conversation 1）；重装修复版 debug APK 并清空/seed 安卓后登录 C、选「合并并同步」→ **上传 5 条 · 采用远端 1 条 · 删除 0 条 · 云端会话 2 条**。云端共 **14 条、0 条 tombstone**：`desktop:chat_my5whz5i_613548f6` 内容与时间戳保持不变；`android:session-and-e2e-1` alive；`android.session/note/settings` 正常。再次手动同步与强杀重启后自动同步均为「上传 0 条 · 删除 0 条 · 云端会话 2 条」，云端仍 0 tombstone。桌面端再次同步后「云端会话」显示 **2 个会话**；安卓「云端会话（2）」列出「安卓设备上的傅里叶变换课（手机）」与「我想理解傅里叶变换（电脑）」，桌面端也能打开安卓来源的只读会话并正确渲染题卡作答/解析。两端均明确标注只读、无输入框。
- 未覆盖：A/B 账号切换/隔离的真实 UI 走查、离线/401 真机场景、Vault 重设口令/换 salt 的真机流程、实体真机/真机 Keystore、真实 DeepSeek 云端 ASR（无测试 Key）；这些由自动化测试覆盖但未做真实端到端。首轮账号 A 云端残留的错误 `desktop:*` tombstone 不影响其他账号；其测试账号在 Dashboard 清理即可。

### 12.2 复习/出题设置真实 E2E（2026-12-29）

环境：Windows 打包版 + 隔离 profile D + 本地 mock OpenAI 兼容自定义服务商（`127.0.0.1:8788`）；账号 D（`qx-review-7c41d2@example.com`）登录真实 Supabase 项目；Android 16 模拟器上修复后的 Android 构建，同一账号 D。**模型为 mock，不是真实模型**；本轮验证请求/提示注入、UI 与同步流程，不验证真实模型遵循度。

- **自动收录/登录合并**：知识图谱的 5 个命题自动入队并分散到期；登录 D 时首次合并提示列出 **5 个复习条目**。随后云端可见 `desktop.graph` 6、`desktop.settings` 1、`shared.review_item` 5、`shared.review_settings` 1；Android 加入后 `shared.review_item` 增至 7。
- **出题注入**：复习会话首条提示词实际包含「本次出题配置（App 生成…）」块与「共 2 题；极限的 ε-δ 定义 需要 2 题、难度自适应」；请求实际发送到 mock 服务商。
- **复习/自评/同步**：mock 出题 → 作答 → conclude → 答对 1 题，会话内复习条显示已答 1/2；自评对话框预选「记得」，四档下次日期预览为 12/30、12/30、12/31、1/6；确认后 `dueDay=2026-12-31`、`reps=1`、`stability=2.3065`、`difficulty=2.11810397`、`state=2`，历史为 `rating=3`、`questionCount=1`、`correctCount=1`（含 `dueBefore`/`dueAfter`），并同步到云端。Android 拉取后显示已完成；Android 对 `n_derivative` 的自评（`due=2026-12-31`、`reps=1`）又被桌面拉取，跨端双向成功；7 条 live 后桌面同步清空针对 Android 条目的 `suppressedIds`。
- **跨端竞态（Android 端，非桌面缺陷）**：Android 冷启动 `requestOpenReview → refreshReview` 在加载前用空 notes 误删条目并推 tombstone；桌面曾按 LWW 拉取到这些 tombstone 并把对应 `android:note:*` 记入 `suppressedIds`。Android 修复并重新加入后，桌面拉取到 7 条 live 并清空 suppressed。**表述：跨端测试发现并修复的 Android 端竞态，桌面按 LWW 同步到恢复后的 7 条。**
- **提醒/托盘（打包版）**：在 UI 保存提醒时间 10:26 并同步；用 Win32 `WM_CLOSE`（不是 renderer `window.close()`）关闭主窗口后进程存活、窗口隐藏；再次启动第二实例恢复窗口；跨过提醒时间后重启，`main.log` 出现 `notification shown: kind=digest`，localStorage `lh.review.daily-notified=2026-12-29`，下次提醒/日历显示正常。打包版实测的是「错过时刻后的启动补发」；隐藏到托盘时精确时刻触发由 Electron 代理的隐藏计时器/通知测试覆盖，根代理未单独在打包版复验。`window.close()` 会直接退出，未用于关闭到托盘验证。
- **其他交互与导出**：提醒关闭时不再发 snooze（F2 已修并测试）；图谱来源 canonical 合并（F3 已修）；稍后/明天/暂停/恢复/移除/单点覆盖等由 desktop-ui 浏览器验收（26 张截图）与单元测试覆盖，根代理未逐一在打包版复验；自评/开始复习对话框在打包版实测；`.ics` 导出由单元测试覆盖，根代理未单独走浏览器下载。
- **mock 限制**：桌面首条复习会话曾在 provider 尚未绑定正确时创建，后修复 custom auth binding 并真实发送/注入验证；实际评分使用 mock 题，真实模型抽样遵循度未做。
- **测试数据**：测试账号 D（`qx-review-7c41d2@example.com`）与旧 A/B/C 的云端测试数据待人工清理（文档不记录密码）。
- 测试/构建总结果、完整 `npm test` 未全绿与基线对比见 `docs/review-and-quiz.md` §8；复习全部限制见同文 §7/§8.6。

## 13. 已知限制 / 未决项

- **真实 Supabase E2E 已执行**（§12.1，2026-12-28；复习同步见 §12.2，2026-12-29）：后端契约、桌面注册/合并/Vault/新设备恢复、安卓登录合并/Vault 解锁、双端只读会话均已真实走通；复习条目/设置在真实账号 D 上完成桌面打包版 ↔ Android 模拟器双向同步。仍**未**在真实环境验证的项目见 §12.1 末段（换号 UI、离线/401、Vault 重设、DeepSeek 真 Key/真机等）与 §12.2（mock 模型等）。
- **复习同步（2026-12-29 增补）**：`shared.review_item` 为记录级 LWW，历史随条目同步，两端同时离线编辑同一知识点可能丢失败者的一次历史；`shared.review_settings` 为整条 LWW（`overrides` 整体替换）；云端 tombstone 沿用现有语义保留（不物理删除）；`suppressedIds`、sessions 映射、本机提醒标记与 `review-device.json` 不参与同步。Flashcards 仍是独立队列，不并入、不同步/合并。
- **复习验证范围**：本轮 E2E 使用 mock 模型与隔离 profile D，真实模型遵循度未抽样；仅验证 Windows 打包版（macOS/Linux 未构建）；打包版仅复验启动补发与部分对话框，隐藏到托盘的精确时刻通知、其余交互、`.ics` 下载由 Electron 代理或单元/UI 测试覆盖。**完整 `npm test` 未全绿**，数字/基线见 `docs/review-and-quiz.md` §8.2。
- **测试数据清理**：测试账号 D（`qx-review-7c41d2@example.com`）与旧 A/B/C 的云端测试数据待人工清理；文档不记录密码。
- **Android 侧 canonical/信封互操作**：桌面按 lead/sync-backend 契约实现并给出共享向量夹具；2026-12-28 真实环境已验证双端只读会话与 Android Vault 解锁（§12.1），2026-12-29 验证复习条目/设置双向同步（§12.2）。共享向量仍作为双端回归契约（Android 单测与文档由 Android 仓库维护）。
- **同步只在应用运行时进行**（渲染进程驱动；无后台服务/Service Worker 同步）；未运行时另一设备的变更在下次启动/登录/手动同步时合并。
- **设置整记录 LWW**：`desktop.settings` 是整份 delta 记录，两台设备同时改不同 settings 段时较新记录整体胜出（不按段合并）；设备字段/未知本机段始终保留。
- **graph 整文件 LWW**：同一文件并发离线编辑按 mtime；不合并 JSONL 内容。`sources.json` 不同步导致换机后需重新关联本机来源文件（设计如此）。
- **canonical 为只读快照**：只含 learner-visible Markdown + 计划/占位；画布/代码工作区/PDF 标注/图片/侧会话不跨端；`mode` 对插件会话为 unknown。
- **附件/图片/侧会话**：完整保留在 `desktop.chat`（加密之外的普通同步数据，云端可见），canonical 不携带；若用户介意图片进入云端，需要后续增加「不同步图片/附件」开关或排除策略（当前未做，BRIEF 未要求）。
- **vault 密钥删除**：本机移除依赖元数据 `lastVaultNames`；若本机元数据丢失后直接解锁（firstTime），会按 union 恢复远端全部 Key（不会丢 Key，但已删 Key 若仍在远端会被恢复）；重置/清号前请注意。两台设备同时各删不同 Key 的极端情况可能保留其一（整 envelope LWW 的已知限制，BRIEF 已接受）。**与 Android 的跨端删除（android-lead 2026-12-27 确认）**：Android 本期不实现删除写回（无 lastVaultNames，合并时本机非空 Key 优先）；桌面删除某 Key 后，若某台 Android 设备本机仍保留同名 Key，该设备下次保存/解锁合并会把 Key 合并回 vault，桌面下次同步会重新采用（已知限制）；若 Android 本机也没有该 Key 则不会复活。需要彻底作废某个 Key 时，请在各端移除/更换该 Key（Supabase 侧撤销旧 Key），必要时重置同步口令；后续 Android 可补删除语义（已告知 android-lead）。
- **Web 远程部署**的 E2E Key 安全边界已在 §9/UI 说明，未做强制禁用 gating（Windows Electron 必须可用；如 lead 希望远程 Web 禁用 vault，可在 Provider 里按 `storageKind !== "safeStorage" && 非 localhost` 禁用设置/解锁，需另行决定）。
- **`dist-qingxue-verify/`**（非本任务产物）导致全量 `tsc` 报错，见 §11 备注。
- 未新增依赖（未使用 `@supabase/supabase-js`）；REST 契约按文档直连，若未来 Supabase 网关对 `Authorization: Bearer sb_publishable_…` 有额外要求，以真实 E2E 为准（当前按 BRIEF §2.1 同时带 `apikey` 与 Authorization）。
- 星标/昵称长度限制：注册/资料昵称 1–60 字符；密码由 Supabase 规则（≥6 字符）；同步口令≥8（仅设置/修改/重设时要求，解锁接受旧短口令）。

## 14. 给 README 的片段（早期草稿；最终以仓库根 `README.md` 为准）

```md
### 账号与云同步（可选）

LearnHarness 非官方二创版支持使用你自己的 Supabase 项目在多台电脑与安卓设备之间同步（本地优先：不登录也能完整使用）。

- 在「设置 → 账号与同步」或侧栏底部账号入口注册/登录（邮箱 + 密码 + 昵称）。
- 同步内容：会话（含题卡/计划/作答）、非敏感设置、知识图谱文本快照（不含本机来源路径），以及跨端只读「云端会话」。本机文件路径、自定义提示词覆盖、OAuth 凭据和登录密码不会上传。
- 复习条目（知识点、FSRS 状态与复习历史）和出题/复习设置（含知识点单独覆盖）也会随账号同步；复用现有 `sync_records`，无需 SQL 迁移。桌面复习与提醒见 `docs/review-and-quiz.md`。
- API Key 使用独立的「同步口令」做端到端加密（PBKDF2-HMAC-SHA256 600000 + AES-256-GCM，与安卓字节兼容）；云端只存密文。忘记口令只影响 API Key，可在这台仍有 Key 的设备上重设。未解锁时其他数据照常同步。
- 登录后首次合并本机数据会先询问；切换账号会先清除旧账号本机数据，绝不会把旧账号数据上传到新账号。
- 构建时需要嵌入 Supabase Project URL 与 anon/publishable key（不要使用 service_role 或数据库密码）：见 `docs/account-sync-desktop.md` 与 `docs/account-sync-setup.md`。
- 安全提示：Windows 桌面版用系统安全存储保存登录会话；浏览器 Web 模式下会保存在 localStorage。远程 Web 部署的服务器可能观察解锁期间的口令与明文 Key，端到端 API Key 同步建议使用 Windows 桌面版或安卓 App。
```

## 15. 快速排查

| 现象 | 可能原因 / 处理 |
| --- | --- |
| 「此版本未配置账号服务」 | 构建时未设置 `NEXT_PUBLIC_SUPABASE_URL/…` 且未生成 `lib/account/public-config.json`；运行 `node scripts/account-config.mjs --check` 检查，`--from-env` 后重新构建 |
| 登录提示「Email is not confirmed」 | Supabase 项目未关闭 Confirm email；按 `docs/account-sync-setup.md` 关闭后重试 |
| 「此设备已保存另一个账号的本机数据」 | 换号保护；确认清除（旧数据不上传）或取消登录保留原账号 |
| 同步失败 `isolated_account`/`not_bound` | `data/.account-sync.json` 绑定与当前登录不一致/缺失（可能被手工改/删）；退出后重新登录并确认合并/清除；不要手工把 `userId` 改成别的账号 |
| 同步失败 `local_io` | 元数据/复习状态损坏、权限或磁盘；检查 `data/.account-sync.json`、`settings.json`、`auth.json`、`data/review/state.json` 是否可读写；程序不会把损坏当作未绑定或“全部条目已删除” |
| 「云端密钥库格式不受支持」 | 云端 vault 为更新版本/损坏；升级应用；不要删除/覆盖该记录（保留供更新版本解密） |
| 解锁提示口令错误 | 确认不是登录密码（同步口令独立）；确认其他设备未改口令（saltChanged）；错口令不会改动任何数据 |
| 同步一直转/离线 | 检查网络与 Supabase 项目状态；429/5xx 自动退避重试；可在「账号与同步」点「立即同步」；`offline` 时下次联网/聚焦自动重试 |
| 换机后「知识笔记来源」缺失 | 预期：`sources.json` 不同步（含本机路径）；在新机器重新关联来源文件即可 |
| 恢复后界面语言/外观未变 | 云端设置已应用但需重新加载；点击提示中的「重新加载」 |
| 云端没有 `shared.review_settings` | 只有显式保存过出题/复习设置（`settingsSavedAt>0`）才上传；仅打开页面、使用默认值或只改本次会话设置不会上传。可到「复习与出题」保存后等待/手动同步 |
| 另一台设备改的复习条目/设置未及时出现 | 同步无实时推送；等待 45 秒周期、让窗口聚焦或点「立即同步」；确认两端同一账号且本机绑定一致（`isolated_account` 时先按换号流程处理） |
| 删除的复习条目又被加入，或删除后仍显示 | 自动收录不会重建本机已移除并记入 `suppressedIds` 的条目；手动重新加入会清除 suppress。跨端以较新 LWW 为准：另一端在删除后重新加入属正常“复活”，本机同步后接受 |
| 复习设置被另一端改回 | `shared.review_settings` 整条 LWW（`overrides` 整体替换），“后保存且时间较新”者胜；设备时钟明显偏差会影响 LWW，先校准系统时间再重试 |
| 真实项目 403 / 42501 | `supabase/schema.sql` 未执行或 RLS/权限不符；让项目所有者重新执行 schema 并核对 `docs/account-sync-setup.md` |
