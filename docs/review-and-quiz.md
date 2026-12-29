# 出题设置与 FSRS-6 复习提醒

> 适用范围：Windows 桌面（Electron，0.10.0 起）/ Web 桌面构建。Android 端见 Android 仓库的 `docs/REVIEW_AND_QUIZ.md`；两端通过 `shared.review_*` 同步集合共享复习计划与出题默认值。实现契约与测试边界见仓库外 `review-feature/SPEC.md`（工作区）。

## 1. 产品概览

- **出题可调**：摸底题量、每步检查题量、每知识点题量、自由练习总题量、难度都能设置；优先级为「本次会话 > 知识点单独覆盖 > 全局默认」（摸底与检查没有“知识点单独覆盖”，使用本次/全局）。
- **按知识点多练**：每个知识点（桌面图谱命题、Android 课程要点）可单独设置练习题量与难度，用于练习和复习。
- **遗忘曲线复习**：学习产生的知识点自动进入复习队列；采用 FSRS-6（与内置 Flashcards 同一代算法，但**独立队列**）安排下一次复习；每次复习结束按答题表现预选「忘记 / 模糊 / 记得 / 轻松」，可改选后确认。
- **日历 + 时钟 + 提醒**：复习页有月历、当前时钟、下次提醒倒计时、今日/逾期任务、稍后与暂停；每天一个提醒时刻（默认 20:00，本地时间）发送到期摘要；支持系统通知、桌面托盘、开机自启与 `.ics` 导出。
- **跨端同步**：出题默认、复习默认、知识点覆盖、复习条目/FSRS 状态/历史随账号同步；桌面与 Android 可互相看到并继续复习。

## 2. 出题设置

### 2.1 全局默认（设置 → 复习与出题）

| 设置 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- |
| 默认难度 | 自适应 | 自适应 / 基础 / 标准 / 挑战 | 难度含义在 UI 中有说明；本文 §2.4 |
| 默认摸底题量 | 3 | 1–8 | 计划前的诊断题；单次会话可覆盖 |
| 每步检查题量 | 1 | 1–5 | 每次讲解后的检查题数；单次会话可覆盖 |
| 每知识点题量 | 2 | 1–10 | 用于按知识点练习与复习；单点覆盖优先 |
| 自由练习总题量 | 5 | 1–20 | 未选择知识点练习时的会话题量 |

### 2.2 优先级与“本次会话”

- 学习（摸底/检查）：`本次 > 全局`。创建学习会话前的「出题设置（本次）」可改摸底、每步检查与难度；创建时写入 ChatRecord.study，此会话内冻结。本次控件出现在首页（Home）与 `/chat/new`（NewSession）；插件会话不提交本次覆盖。
- 练习（选了知识点）：每个知识点 `本次统一题量 > 该知识点覆盖 > 全局每知识点题量`；难度 `本次统一 > 该知识点覆盖 > 全局`。会话的本次设置是「统一覆盖所有已选知识点」的（留空即跟随知识点/全局）。
- 练习（未选知识点）：`本次总题量 > 全局自由练习总题量`。
- 复习：`本次 > 该知识点覆盖 > 全局`；开始复习前可调本次题量与难度。
- 单点覆盖：在复习页的「全部知识点」/任务「出题设置」中调整（1–10 题、自适应/基础/标准/挑战，可留空恢复跟随）。覆盖对本端与同步后的另一端都生效，作用于练习与复习。
- 旧会话没有 `study` 配置时按原行为，不回溯修改。

### 2.3 提示词注入

- 会话创建时服务端把设置解析为 `StudyConfig` 并冻结在 `ChatRecord.study`；每次构建 agent 系统提示时，在末尾追加「本次出题配置（App 生成；优先级高于其它默认题量/难度规则）」，再由语言策略追加中文输出规则。
- 配置块包含：难度与具体语义、摸底题量、每步检查题量、练习/复习目标题量与逐知识点题量/难度、覆盖优先级、达到目标后先点评再总结不再出题；并声明它覆盖静态提示里的默认数量。练习/复习场景还注入进度（已出/目标题量、当前题状态），到目标且无未结题时提示停止出题。
- 静态提示（`src/agent/prompts/teacher/20-teaching.md`、`practice/00-base.md`、`prober/10-probe-doctrine.md`）已改为“默认值（本次出题配置可覆盖）”，保留原有教学法、一次一题与等待作答规则。用户对提示词段的覆盖仍然有效，但本次题量/难度配置用于约束它们。
- 例：`默认难度` 改为基础后，固定难度会话不会因答对自动升档；自适应会话沿用原探测/调节逻辑。

### 2.4 难度语义（写入提示词）

- **自适应**：沿用原逻辑——摸底用二分定位理解边界，检查按表现调节。
- **基础**：直接回忆与单步理解；干扰项明显但不荒谬。
- **标准**：理解与应用，1–2 步推理。
- **挑战**：多步应用/迁移、易混概念辨别；干扰项更具迷惑性但仍公平可解。

## 3. 复习队列与 FSRS-6

### 3.1 来源与收录

- **桌面来源**：知识图谱的全部命题节点（`GraphNode`）：标题 = `name`，内容 = `statement`，来源 id `n_…`；复习项 id 为 `desktop:graph:<nodeId>`。
- 自动收录默认开启：首次打开/同步复习时把现有知识点纳入；之后新知识点自动入队。首次/重新开启时按“存量”在至少 7 天窗口内尽量分散（超出窗口时顺延），且每日新入队不超过每日新任务上限（默认 20，可 1–100）；之后新增知识点从次日开始，按每日上限顺延（同批按来源顺序尽量分散）。
- **Android 来源**：Android 端产生的 `android:note:<noteId>` 条目同步到桌面后只读保留（桌面不按图谱对账改写或重建它，内容以 Android 同步为准），可在「全部知识点」中手动移除；桌面端对条目的暂停、稍后、出题覆盖等通用操作仍适用，变更按 LWW 回传。
- 新入队条目的 FSRS 初始为“新卡”（state 0, reps 0），首日即排期日；**新学知识点默认次日首次复习**。
- 手动：可从「全部知识点/未入队的来源」加入；可暂停（保留 FSRS 与历史，不进入到期/提醒）；可移除（同时移出复习历史，来源知识点保留，之后可重新加入）。移除/远端删除会记入本机 `suppressedIds`，自动收录不会把它重新创建；手动加入会清除该标记。
- 来源更新：图谱节点命题变化时同步更新复习项标题/内容但保留 FSRS/历史/暂停状态；来源删除时移除复习项并阻止自动重建。复习页会定期刷新（约 60 秒）并在聚焦/本地操作/同步后刷新，因此新知识点通常在 1 分钟内入队。
- 现有 **Flashcards 核心插件保持独立**（自己的卡组与 FSRS 状态，不在这个队列中）。旧会话/旧 Flashcard 不迁移到复习队列。

### 3.2 排期（FSRS-6）

- 采用 FSRS-6 权重/公式（与 `plugins/flashcards/src/scheduler.cjs` 同源，MIT/ts-fsrs 归属见 `src/review/FSRS-LICENSE.txt`），固定参数 `retention=0.9, learningSteps=[], relearningSteps=[], dayStart=0`：全部按整日排期。新卡自评结果大致为：忘记→1 天、模糊→1 天、记得→2 天、轻松→8 天；之后按 FSRS 记忆状态调整。
- 字段：`fsrs { due, stability, difficulty, elapsed_days, scheduled_days, reps, lapses, learning_steps, state, last_review, dueDay }`；`dueDay` 是本地日历到期日，是日历/提醒依据；`due` 是该日本地 00:00 的 epoch ms（跨端算法字节兼容）。本端追加历史时最多保留 50 条（超出丢弃最旧）。
- 自评：复习会话结束前/中可点会话内「完成并自评」；至少答一题。预选规则按已作答情况：全部可判定正确（或其余为不可判定简答）→ 记得；有可判定错误且多数正确/有混合→模糊；否则→忘记。用户可改选四档。选择会立即显示下次日期预览（FSRS preview），确认后更新条目、追加历史、更新日历/提醒并触发同步。
- 何时算已答：桌面 practice 以 cleanly posed + concluded 的 problem 计；简答无法判定对错时不计入正确数。Android 以 session.answers 为准，未收到点评的简答计为不可判定。
- 同一复习会话不能重复评分；桌面用 review session 映射 `completedAt` 与 409 保护，Android 防重复；之后可为同一知识点开始新的复习会话。

### 3.3 复习会话

- 复用现有练习（practice）机制：桌面为 practice chat（`problem` 工具，开放题/推导题，不是选择题卡），Android 为 practice 模式（`lh-question` 题卡，单选/多选/简答）。每个复习会话只针对一个知识点；桌面若该知识点已有未完成复习会话会复用它，Android 每次新建会话。
- 桌面复习页「开始复习」提供本次题量/难度；服务端创建 practice chat、写 `study.kind=review`、review 映射与初始 prompt（含知识点内容快照），UI 用 `stashOpeningPrompt` 后打开 `/chat/<id>`。会话内显示「复习条」：知识点标题、已答/目标、难度、完成并自评（达到目标题量时提示）；点开自评对话框。
- Android 复习页开始后进入题卡聊天；会话内显示复习条；自评确认后回到/继续查看，并刷新复习状态。
- 会话内目标题量/难度由 `StudyConfig` 控制；用户可在会话中要求调整（提示词允许），但自评记录的题量按实际作答题数。

## 4. 日历、时钟与提醒

### 4.1 复习页（/review，侧栏「复习」）

- 顶部：当前本地时钟（每秒更新）、下次提醒/倒计时、今日到期与逾期计数、开始/继续/完成入口、刷新、导出 `.ics`、提醒设置。
- 月历：周一开头，6×7；上月/下月/今天；每天显示计划到期数（`dueDay` 当天，含暂停排除）与完成标记（按历史 `at` 的本地日期）；今天还显示逾期总数。点击日期查看当天任务；今天列表包含所有逾期。
- 任务操作：开始/继续复习、完成并自评、稍后 10 分钟、稍后 1 小时、明天再提醒、暂停/恢复、该知识点出题设置、移除。
- 「全部知识点」：已入队项 + 未入队来源（可加入），显示暂停/覆盖状态。设置 → 复习与出题包含全部默认值、单点覆盖与设备选项。

### 4.2 桌面通知与托盘

- 每天一个本地时间（默认 20:00）最多一条摘要；只有存在到期且未处于稍后窗口的条目才发。标题/正文按当前界面语言生成；摘要列出最多 3 个标题，并说明逾期数量；无到期任务不发送。
- 「稍后 10 分钟/1 小时」写入 `snoozeUntil`，到点发送一次该条提醒并清除 snooze；之后回到待复习列表。若到点应用不在，下次启动发现已过期且未通知的 snooze 会补发一次并清除。「明天再提醒」直接改 `dueDay` 到明天、清空 snooze，不额外发一次性通知；不改 FSRS 记忆参数。
- 桌面需应用在运行（可关闭到托盘）。默认**关闭窗口最小化到托盘**（`closeToTray=true`），托盘菜单：打开主窗口、打开复习、退出应用；托盘双击/点击恢复窗口。**开机自启**（`launchAtLogin`）默认关闭，可在设置中开启（`app.setLoginItemSettings`）。
- 完全退出（托盘退出）后不能发送系统通知；下次启动时若今天已过提醒时间、尚未发过今天摘要且当前有到期任务，会补发一次。无任务时不发。今日已发标记与 snooze 通知标记保存在本机 localStorage，不参与同步。
- Web 浏览器构建没有桌面系统通知/托盘；复习页、侧栏角标与自评/提醒设置仍在应用内可用。浏览器中提醒设置会明确说明限制。
- 系统通知使用 Electron `Notification`；点击通知/托盘「打开复习」会聚焦主窗口并打开 `/review`。若 Windows 通知被系统关闭/勿扰模式拦截，应用内仍显示待复习角标和任务。
- 系统通知内容是本机知识点标题与到期摘要，会显示在系统通知/通知中心；共享屏幕、截图或录屏时请留意隐私。
- 测试通知按钮可用于确认本机送达。

### 4.3 `.ics` 导出

- 「导出 .ics」导出当前全部未暂停的复习条目（包括到期、逾期与未来）为 RFC 5545 日历：每项一个全天 `VEVENT`，标题 `复习：<title>`、内容为知识点内容与来源；UID 稳定（`<item-id>@learnharness`）；含 `VALARM`（相对提醒时刻；提醒关闭时不写）；使用本地日历日，不含双向同步。数据变化后需重新导出。
- 桌面通过浏览器下载（Electron 同样可保存）；导出文件是快照，不会回写应用。

### 4.4 数据与设备设置

- 本地复习状态：`<learning data>/review/state.json`（即 Electron `%APPDATA%/Qingxue/data/review/state.json` 或对应 LH_DATA_DIR）；损坏时备份为 `state.json.corrupt-*.bak` 并保守恢复（见实现说明/`syncReset`）；原子写。
- 桌面设备选项：`<userData>/review-device.json`（closeToTray/launchAtLogin），不参与账号同步；每日摘要/稍后通知标记：localStorage 本机。
- 复习数据不包含 API Key 或模型凭据。

## 5. 账号同步

### 5.1 新增集合（无需数据库迁移）

| collection | record_id | payload | 说明 |
| --- | --- | --- | --- |
| `shared.review_item` | `desktop:graph:<nodeId>` 或 `android:note:<noteId>` | ReviewItem v1（形状见 `account-sync-architecture.md` §7.9；SPEC §2.2） | 两端均可读写；记录级 LWW；删除为 tombstone |
| `shared.review_settings` | `settings` | ReviewSettings v1（quiz/review/overrides；见 `account-sync-architecture.md` §7.10） | 两端共享；只有本机显式保存过（`savedAt>0`，即 `settingsSavedAt>0`）才推送；远端 tombstone 忽略 |

- 现有 `sync_records` 对 collection 无白名单；RLS/RPC 原样适用，**不需要重新执行 SQL 或迁移**。需要在既有 Supabase 项目中能读写上述集合（只要已执行现有 schema 即可）。
- 桌面同步引擎按现有 LWW/推送返回处理扩展：ReviewItem 的 `updatedAt` 即 `client_updated_at`；本地更新用严格单调 `updatedAt`；首次推送完整字段（源为 null 的字段也显式写 null）；`fsrs.dueDay` 是跨端日历依据。未知/更高 schemaVersion 的远端记录不覆盖本地；损坏的本地复习文件不会导致云端队列被 tombstone（`syncReset` 恢复再拉取）。
- 本地删除/远端 tombstone：移除条目、把 id 记入 `suppressedIds`、删除对应复习会话映射；之后自动收录不再创建。手动重新加入会清除 suppress 并以新 FSRS 入队。
- 账号切换/清空本地数据会删除 `data/review/state.json`（含 suppressed、sessions、settings）并清空同步元数据；不会把上一账号的复习数据上传到新账号。首次登录合并摘要/确认中包括复习条目。新设备/空数据登录会拉取云端复习数据。
- 变更触发：本地 review API 写入后 UI/服务端派发 `lh:review-changed`，AccountProvider 去抖同步；同步采用远端后派发 `lh:review-synced`，ReviewProvider 刷新并重排提醒。同步节奏沿用现有（登录后/本地变更/聚焦/45s/手动），没有实时推送。
- 多设备并发编辑同一知识点为记录级 LWW（后同步者胜出）；历史数组随条目同步，极端并行可能丢失败者的一次历史。设置也是整条 LWW（`overrides` 整体替换）。
- 删除通过 tombstone 表达；云端 tombstone 沿用现有 `sync_records` 语义保留（不物理删除、不自动清理）。本机 `suppressedIds` 阻止自动收录重建，手动重新加入会清除 suppress；`sessions` 映射与本机提醒标记不参与同步。`snoozeUntil` 随条目同步，`lh.review.daily-notified` / `lh.review.snooze-notified` 与 `<userData>/review-device.json` 仅本机。
- 没有实时推送；手工验收/测试需等待 45 秒周期、让窗口聚焦，或点「立即同步」触发。

### 5.2 同步/备份的既有边界

- 复习只在登录状态下跨端同步；未登录时本地完整可用，登录后按账号绑定/合并/换号确认规则处理。
- API Key 仍只走现有 E2E Vault；复习 payload 不含密钥。
- 现有 Flashcards 不参与同步/合并。

## 6. 关键代码位置

| 区域 | 文件 |
| --- | --- |
| FSRS-6 核心 | `src/review/fsrs.ts`（Kotlin 镜像 `review/Fsrs.kt`） |
| 共享纯逻辑（设置、StudyConfig、排期、自评、日历、提醒、ICS） | `src/core/review.ts`, `src/core/review-prompt.ts`, `src/core/review-ics.ts`, `src/core/index.ts` |
| 复习存储/对账 | `src/store/review.ts`, `src/server/review.ts` |
| API | `app/api/review/**`；`app/api/chats/route.ts`（studyOverrides） |
| 提示注入 | `src/agent/teacher-agent.ts`、`src/server/chat-handler.ts`、`src/agent/prompts/**` |
| 同步 | `lib/account/{types,sync-engine,local-store}.ts`、`app/api/account/local/review-*`、`components/account/account-provider.tsx` |
| UI | `app/review/page.tsx`, `components/review/**`, `components/settings/settings-dialog.tsx`, `components/sidebar.tsx`, `components/chat.tsx`, `components/home.tsx`, `components/new-session.tsx` |
| Electron | `electron/main.cjs`, `electron/preload.cjs`, `electron/review-device.cjs`, `electron/assets/tray.*`, `types/review-desktop.d.ts` |
| 测试 | `tests/review-*.test.ts(x)`, `tests/desktop-review.test.ts`, `tests/fixtures/review-fsrs-vectors.json`, 更新后的 account/prompt/practice 测试 |
| 文案 | `lib/i18n/zh-CN/review.json`（及 `electron.json` 少量键） |

## 7. 已知边界（务必如实理解）

- 桌面复习会话是 practice 开放题（problem 工具），不是原生选择题卡；Android 复习会话是 lh-question 题卡。题量、难度、自评与 FSRS 规则一致。
- 完全退出桌面应用或未开机自启时，系统通知无法在后台触发；启动补发按 §4.2。系统勿扰/通知设置可拦截通知。
- Android 通知受系统省电/厂商策略影响，可能延迟；精确闹钟需要系统特殊权限；细节见 Android 文档。
- `.ics` 是一次性快照，没有系统日历双向同步/订阅。
- 每台设备可独立维护本机是否已发今日摘要；提醒时刻同步后以各端本地时区解释。跨时区旅行时 `dueDay` 是排期设备生成的本地日期，另一时区可能显示不同日历日；这是当前日粒度设计的已知取舍。
- 同一知识点跨端同时离线复习/编辑为 LWW；不会做字段级合并。
- 现有 Flashcards 插件不并入。
- 不提供按旧成绩/错题自动生成复习题；复习题仍由 AI 按知识点快照生成。
- 首次版本的复习会话未实现自动到达题量后强制停止 AI；提示词 + 进度注入引导，UI 允许用户提前完成并自评。实际模型遵循度需以真实模型抽样验收。
- 复习/出题设置同步属于现有账号云同步能力的一部分；若服务端被用户自行改动或 RLS 不匹配，复习集合不会同步（错误会显示在账号同步状态中）。
- **验证范围**：完整 `npm test` 未全绿（仅复习/账号等定向套件通过）；真实 E2E 使用 mock 模型与隔离 profile，真实模型遵循度未抽样；仅验证 Windows 打包版，macOS/Linux 未构建。详见 §8。

## 8. 验证结果与真实限制

> 验证时间：2026-12-29（桌面 0.10.0）。以下只记录本轮实际执行过的检查；未执行或仅由其他角色执行的项目会明确标注。证据与脚本在仓库外工作区 `review-feature/`（`evidence/`、`audit/`、`SPEC.md`），不随仓库发布；账号同步侧的执行明细另见 `docs/account-sync-desktop.md` §12.2。

### 8.1 环境与方法

- **桌面**：Windows 打包版（真实 `electron-builder` 产物）；隔离 profile D（专用 `--user-data-dir` / `APPDATA`），`lib/account/public-config.json` 使用真实 Supabase 公共配置。
- **账号/云端**：账号 D 为真实 Supabase 项目上的测试账号（`qx-review-7c41d2@example.com`）；登录、合并、同步走真实 Auth/PostgREST/RLS。测试账号 D 与旧 A/B/C 的测试数据待人工清理；文档不记录密码。
- **模型**：本地 mock OpenAI 兼容自定义服务商（`127.0.0.1:8788`），**不是真实模型**。本轮验证请求注入、提示词内容、UI 与流程，不验证真实模型对题量/难度的遵循度；实际评分题由 mock 模型生成。
- **Android**：Android 16 模拟器上修复后的 Android 构建，同一真实 Supabase 账号 D，用于双向同步验证（Android 侧实现与验证细节见 Android 仓库文档）。

### 8.2 静态检查、定向测试与构建

| 检查 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | 通过 |
| `npm run i18n:check` | 通过（2779 entries / 1883 static keys） |
| 复习相关套件（review-core / store / sync / api / prompt-injection / fsrs / reminder / UI 等） | 233/233 通过 |
| 最终定向回归（33 个相关测试文件：review-*、desktop-review、desktop-platform、account-sync/ui、chat-flow、chat-plugin-action-refresh、practice-agents、prompt-*、home-*、settings*、i18n*、verify-release 等） | **677/677 通过（0 fail / 0 skip）** |
| FSRS-6 核心（`tests/review-fsrs.test.ts` + 共享向量） | 53 项通过 |
| account 相关批量 | 251 项通过 |
| chat/prompt 相关批量 | 103 项通过 |
| Electron 相关 | 87 pass / 5 skip |
| Electron 代理报告（dev shell / packaged） | 25/25、12/12（由 Electron 代理执行；根代理未复跑） |
| `npm run build`、server build/smoke、`electron-builder` | 成功 |

**完整 `npm test` 并非全绿**：最近一次全量运行记录为 **8011 tests / 7805 pass / 179 fail**（按日志原样记录）；失败集中在 antigravity / ACP / remote model catalog / plugin / network / provider-routing 等环境或既有问题。仓库基线 `.tests-full2.log`（12-27）为 **7604 tests / 7420 pass / 160 fail**。因此本文不声称“全部测试通过”；表中的 233/233、251 等是定向套件结果，不等于全量。

### 8.3 桌面真实流程（账号 D，Windows 打包版）

- **自动收录与合并**：知识图谱的 5 个命题自动入队并分散到期；登录账号 D 时首次合并提示列出 **5 个复习条目**。随后云端可见 `desktop.graph` 6、`desktop.settings` 1、`shared.review_item` 5、`shared.review_settings` 1；Android 加入后 `shared.review_item` 增至 7。
- **出题配置注入**：复习会话首条提示词实际包含「本次出题配置（App 生成…）」块，并包含「共 2 题；极限的 ε-δ 定义 需要 2 题、难度自适应」；请求实际发送到 mock 服务商。
- **复习与自评**：mock 出题 → 作答 → conclude → 判定答对 1 题，会话内复习条显示已答 1/2；自评对话框按作答表现预选「记得」，四档下次日期预览为 12/30、12/30、12/31、1/6。确认后条目 `dueDay=2026-12-31`、`reps=1`、`stability=2.3065`、`difficulty=2.11810397`、`state=2`；历史记录为 `rating=3`、`questionCount=1`、`correctCount=1`，并含 `dueBefore`/`dueAfter`；变更随账号同步。
- **双端继续**：Android 拉取后显示该条已完成；Android 对 `n_derivative` 的自评（`due=2026-12-31`、`reps=1`）又被桌面拉取，跨端双向成功；`shared.review_item` 达到 7 条 live 后，桌面同步清空了本机针对这些 Android 条目的 `suppressedIds`。
- **本轮发现的 Android 冷启动竞态**：Android 端 `requestOpenReview → refreshReview` 在数据加载前用空 notes 对账，误删条目并推送 tombstone；**这不是桌面代码缺陷**。桌面在竞态期间曾按 LWW 拉取到这些 tombstone，并把对应 `android:note:*` 记入 `suppressedIds`；Android 修复后重新加入，桌面再次同步拉取到 7 条 live 并清空这些 suppressed。准确表述：**跨端测试发现并修复的是 Android 端竞态，桌面按 LWW 同步到恢复后的 7 条。**
- **提醒时间同步**：在打包版 UI 保存提醒时间 10:26 并同步成功。

### 8.4 提醒、托盘与其他交互

- **关闭到托盘（打包版，真实 Win32 测试）**：用 Win32 `WM_CLOSE` 关闭主窗口（不是 renderer `window.close()`）后进程存活、窗口隐藏；再次启动第二实例可恢复窗口。`window.close()` 会直接退出应用，因此没有用它做“关闭到托盘”验证。
- **启动补发（打包版）**：跨过提醒时间后重启应用，`main.log` 出现 `notification shown: kind=digest`，localStorage `lh.review.daily-notified=2026-12-29`；之后下次提醒与日历显示正常。打包版实测的是「错过时刻后的启动补发」；隐藏到托盘时精确时刻触发由 Electron 代理的隐藏计时器/通知测试覆盖，根代理未单独在打包版复验。
- **已修复的审查发现（F2/F3）**：F2「提醒关闭后仍发 snooze」——已加 `reminderEnabled` 门控，关闭期间不通知、不清 `snoozeUntil`，重新开启后过期 snooze 补发一次并清空，有测试覆盖；F3「复习来源取 raw graph 最新行，与 `getGraph` 派生节点不一致」——改用与 `getGraph` 一致的 canonical 合并语义（首行 name/statement 为准，后续行并入 aliases/provenance），有用例覆盖。
- **其他交互**：稍后 10 分钟/1 小时、明天再提醒、暂停/恢复、移除、单点覆盖等由 desktop-ui 的浏览器验收（26 张截图）与单元测试覆盖，根代理未逐一在打包版复验；自评/开始复习对话框在打包版实测。`.ics` 导出由单元测试覆盖，根代理未单独在浏览器走下载；未做真实系统日历导入验证。

### 8.5 模型、安全与隐私

- **mock 模型限制**：本轮只证明请求注入与 UI/流程；没有用真实模型抽样验证「题量/难度遵循度」。桌面首条复习会话曾在自定义服务商凭据尚未正确绑定时创建；修复 custom auth binding 后重新真实发送并验证了注入；实际评分使用 mock 题。
- **密钥边界**：review payload 不含 API Key；API Key 仍只走现有 E2E Vault；`data/review/state.json` 无敏感凭据。
- **系统通知隐私**：通知内容是本机知识点标题与到期摘要，会显示在系统通知/通知中心；共享屏幕或截图时注意。
- **测试数据**：测试账号 D 与旧 A/B/C 的数据待人工清理。

### 8.6 已知限制与未验证项

1. **桌面全量测试未绿**：见 §8.2 的数字与基线；不能把复习定向套件通过理解为 `npm test` 全绿。
2. **验证环境有限**：本轮 E2E 使用 mock 模型与隔离 profile D；真实模型遵循度未抽样；只验证了 Windows 打包版，macOS/Linux 未构建。
3. **题量是引导而非硬截断**：桌面复习会话达到目标题量依靠提示词 + 进度引导，不是强制截断模型输出；模型可能多出题，用户也可提前完成并自评。
4. **提醒依赖应用运行**：需要应用在运行（含关闭到托盘）或下次启动补发；系统勿扰/通知设置可拦截。隐藏到托盘时精确时刻触发只由 Electron 代理测试覆盖，根代理在打包版实测的是启动补发。
5. **`.ics` 是快照**：没有系统日历双向同步/订阅；数据变化后需重新导出；根代理未单独做打包版浏览器下载与真实日历导入。
6. **LWW 与 tombstone**：跨端同时离线编辑同一知识点是记录级 LWW，可能丢失失败者的一次历史；`shared.review_settings` 为整条 LWW（`overrides` 整体替换）；历史与条目一起同步，不做字段级合并。云端 tombstone 沿用现有语义保留（不物理删除、不自动清理），`suppressedIds` 为本机状态。
7. **打包版未逐一复验的交互**：稍后/明天/暂停/恢复/移除/单点覆盖、`.ics` 下载等由单元/UI/浏览器验收覆盖，但未全部在打包版手工复验。
8. **功能边界**：Flashcards 仍独立，不并入复习队列、不参与同步/合并；不按旧错题自动生成复习题；复习题仍由 AI 按知识点快照生成。
9. **跨端与账号**：同步无实时推送，手工测试需等待 45 秒、聚焦窗口或手动同步；换号清理/登录合并已接入并有自动化测试覆盖，但本轮真实 E2E 重点为同账号双端同步，未单独做真实换号/新设备恢复的复习 UI 走查；Android 通知/闹钟细节见 Android 文档。
10. **测试账号清理**：账号 D（`qx-review-7c41d2@example.com`）与旧 A/B/C 的云端测试数据待人工清理；不要在公开渠道分享测试账号凭据。
