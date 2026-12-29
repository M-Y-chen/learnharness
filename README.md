<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/lh_banner_dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/lh_banner_light.png">
    <img src="docs/assets/lh_banner_light.png" alt="LearnHarness 非官方二创版" width="640">
  </picture>
</p>

# LearnHarness 非官方二创版

<p align="center"><strong>一步一步，把知识真正学会。</strong><br>基于 LearnHarness 的非官方简体中文二创版 · AGPL-3.0 · 非官方、不受上游背书</p>

<p align="center">
  <a href="#下载与安装">下载</a> ·
  <a href="https://m-y-chen.github.io/">官网</a> ·
  <a href="#功能一览">功能</a> ·
  <a href="docs/README.md">文档</a> ·
  <a href="#许可与上游署名">许可与署名</a>
</p>

> **非官方二创版声明**：**LearnHarness 非官方二创版**是基于 [Amos Blomqvist 的 LearnHarness](https://github.com/amosblomqvist/learnharness)（AGPL-3.0）的**独立衍生作品**：非官方版本，与上游项目没有隶属关系，也未获得其背书。上游的 LearnHarness 名称、螺旋图标与官方发布归其作者所有；本二创版恢复上游名称与图标并叠加「非官方」角标，**不是官方版**。中文汉化、账号云同步与语音增强是本二创版新增的内容。
>
> 为保留现有数据并与官方 LearnHarness 独立共存，本二创版沿用一组既有技术标识（`com.mychen.qingxue`、package name `qingxue`、`Qingxue.exe`、`%APPDATA%\Qingxue`、`%LOCALAPPDATA%\Programs\qingxue` 等，详见下文）。**这些是保留的技术标识，不是显示名**；显示名统一为 `LearnHarness 非官方二创版`。

**LearnHarness 非官方二创版**是一个本地优先的 AI 学习应用。你告诉它想学会什么，它会先找出你目前理解的边界，制定学习计划，一步一步讲解，用题卡检验你是否真的理解，再通过有针对性的练习把知识用起来；学过的要点会沉淀为持续积累的知识图谱，带到之后的学习中。

桌面端面向 Windows/Web，安卓端是独立的「LearnHarness 非官方二创版」App。**新安装默认可使用发布者提供的限免模型（免费体验，无需填 Key；经发布者 Supabase 代理转发给智谱 GLM-4.5-Flash，按设备/IP/全局每日限额）**；也可以自带模型 API Key，或使用自己已登录的 CLI/订阅连接。学习记录保存在本机。

## 与官方 LearnHarness 独立共存

本二创版沿用改名时期的独立应用身份，**不会覆盖官方 LearnHarness，也不共用其数据目录**；显示名与图标已恢复为「LearnHarness 非官方二创版」+ 上游螺旋（带「非官方」角标）：

| 项目 | LearnHarness 非官方二创版 | 官方 LearnHarness |
| --- | --- | --- |
| 显示名（窗口标题/快捷方式/卸载项/关于） | `LearnHarness 非官方二创版` | `LearnHarness` |
| Windows `appId` | `com.mychen.qingxue`（保留技术标识） | `com.learnharness.LearnHarness` |
| package name | `qingxue`（保留；决定安装目录） | `learnharness` |
| 可执行文件名 | `Qingxue.exe`（保留技术标识；macOS 为 `LearnHarness 非官方二创版`） | `LearnHarness` |
| 默认安装目录（当前用户） | `%LOCALAPPDATA%\Programs\qingxue`（保留） | `%LOCALAPPDATA%\Programs\learnharness` |
| 用户数据目录 | `%APPDATA%\Qingxue`（保留；现有数据继续可用） | `%APPDATA%\LearnHarness` |
| Windows 安装包 | `LearnHarness-unofficial-<version>-x64-setup.exe` | 官方发布 |
| Windows 便携版 | `LearnHarness-unofficial-<version>-win-x64-portable.zip` | — |
| 开始菜单/桌面快捷方式、卸载项 | `LearnHarness 非官方二创版` | `LearnHarness` |

- 两版可以同时安装、同时运行；安装器默认安装到独立目录（`%LOCALAPPDATA%\Programs\qingxue`），卸载本二创版不会删除官方版程序或数据。由于使用独立的数据目录（`%APPDATA%\Qingxue`），本二创版也不会读取官方版的设置、会话或密钥。
- **为什么保留 `Qingxue` 技术标识**：`com.mychen.qingxue`、package name `qingxue`、`Qingxue.exe`、`%APPDATA%\Qingxue`、`%LOCALAPPDATA%\Programs\qingxue`、`.account-sync.json` 等是既有技术标识，为保留现有数据与安装/升级路径、并与官方 LearnHarness 共存而不改；它们不代表产品显示名，界面、窗口标题、快捷方式与安装器均显示 `LearnHarness 非官方二创版`。
- **旧发布**：此前以 `Qingxue / 轻学` 命名的测试发布已撤下。更早的中文版 `v0.9.3-zh.1` 使用旧名称 LearnHarness 与 `%APPDATA%\LearnHarness`，与本二创版的数据目录不同，**旧数据不会自动迁移**；需要保留旧会话时请先备份，或继续使用旧版。
- 本分支默认禁用自动更新（避免被上游英文版静默替换）；详见 [中文版与本地化说明](docs/localization.md)。
- **上游公告默认关闭**：打包版不会拉取/展示上游 `learnharness.ai` 的启动公告，避免在本二创版中显示上游的发布与下载信息。维护者如确需查看，可显式设置 `LH_ENABLE_UPSTREAM_FEED=1`，此时显示的上游内容由其自行负责。
- **社区插件目录**：社区插件列表仍来自上游社区数据源（`learnharness.ai/community-plugins.json`，第三方作者发布）；这只是功能数据源，不代表本二创版是官方版本或获得上游背书，插件内容归属各自作者。

## 下载与安装

**官网**：<https://m-y-chen.github.io/>（产品介绍、界面预览、账号注册/登录与全部下载入口）。

**Windows x64**：从 [Releases](https://github.com/M-Y-chen/learnharness/releases) 下载当前构建（[v0.11.0-unofficial.1](https://github.com/M-Y-chen/learnharness/releases/tag/v0.11.0-unofficial.1)，发布标题 `LearnHarness 非官方二创版 v0.11.0-unofficial.1`）：

- **安装包**：`LearnHarness-unofficial-0.11.0-x64-setup.exe`（183,424,712 字节，约 174.93 MB；SHA-256 `582C4DD1E40FAE35738AB438AB2D0E5BFDCC7B93354B71576211450399518950`）。当前未签名，Windows 可能显示“未知发布者”或 SmartScreen 提示；安装后在开始菜单/桌面看到的是「LearnHarness 非官方二创版」，安装目录 `%LOCALAPPDATA%\Programs\qingxue`，卸载项显示「LearnHarness 非官方二创版 0.11.0」，EXE 文件名为 `Qingxue.exe`，EXE 的产品/版权信息显示 `LearnHarness 非官方二创版`（版权行含上游署名：Based on LearnHarness © Amos Blomqvist，AGPL-3.0）。
- **便携版**：`LearnHarness-unofficial-0.11.0-win-x64-portable.zip`（239,968,606 字节，约 228.85 MB；SHA-256 `14D27A49B05FA85B95BD9B46398CA76F8CE23F2601F3B37D9D1059D0E07FE472`），解压后运行 `Qingxue.exe`，无需安装。

当前构建已嵌入真实 Supabase 项目的**公共**配置（Project URL + `sb_publishable_…`；见[账号与云同步](#账号与云同步可选)）。**v0.11.0 新增默认免费体验**：新安装/尚未配置任何服务商时自动经发布者的 Supabase Edge Function 代理使用智谱 GLM-4.5-Flash，无需填写 Key、无需登录（每设备 50 / 每 IP 150 / 全局 1000 次模型请求/天，北京时间；代理不保存对话正文，上游智谱会收到完整上下文）；已有自己的 Key/订阅/自定义端点不受影响。详见 [免费体验模型](docs/free-tier.md)。`v0.10.0` 历史 Release 与资产保留供回退；更早的 `v0.9.3-zh.1` 仍是旧命名（LearnHarness 中文版）安装包，仅保留供回退/参考；旧版数据不会自动迁移到本二创版（两者数据目录不同）。

**macOS / Linux**：打包配置保留，但本分支当前只提供 Windows x64 构建；其他平台需自行构建（macOS 签名/公证未配置）。

**Web / 开发运行**：见[开发与测试](#开发与测试)。

## 功能一览

- **自适应教学**：先摸底定位理解边界 → 生成学习计划 → 分步讲解、随时追问 → 题卡检查理解 → 纠错后再继续。每一步都建立在你已经理解的内容上。
- **免费体验（默认，限免）**：新安装/未配置任何服务商时自动启用，无需填写 Key 或登录；当前上游为智谱 GLM-4.5-Flash，经发布者 Supabase Edge Function 代理转发，默认每设备 50 次、每 IP 150 次、全局 1000 次模型请求/天（北京时间）。代理不保存对话内容；上游会收到完整上下文并受智谱条款约束；**不要发送敏感信息**。已有自己 Key/订阅/自定义端点的安装不会被切换；可随时在设置中改用自己的服务商。详见 [免费体验模型](docs/free-tier.md)。
- **题卡与练习**：单选、多选、简答；作答前不展示答案与解析，提交后给出判分/点评与参考要点；练习会话会变换题型与情境，直到知识能脱离提示被想起来。
- **出题设置与 FSRS-6 复习提醒**：可调摸底、每步检查、每知识点与自由练习的题量和难度（全局默认、知识点单独覆盖、本次会话覆盖；摸底/检查只有本次与全局），在新建学习/练习会话与开始复习时生效；学过的知识点自动进入 FSRS-6 复习队列，复习页提供月历、到期/逾期任务、稍后/暂停，复习会话内提供自评与下次日期预览；支持每日到期摘要、系统托盘与通知、开机自启和 `.ics` 导出。桌面复习会话复用练习的开放题（不是选择题卡），Flashcards 保持独立。详见 [出题设置与 FSRS-6 复习提醒](docs/review-and-quiz.md)。
- **知识图谱**：把学到的内容沉淀为命题与推理链，记录来源会话；后续教学和练习可以直接使用，也可以导入自己的笔记。
- **文件与可视化**：桌面端可附加 PDF、图片或其他文件（保持原位置读取）；支持研究、可视化、交互演示、PDF 截图标注等。
- **语音输入**：默认本地 `SenseVoice`（中文友好，支持中/英/粤/日/韩），由本地 Silero VAD 自动分段并做起音补偿；也支持本地 `Parakeet`、可选云端 DeepSeek（复用 `DEEPSEEK_API_KEY`，按录音时长计费，单次 ≤120 秒）以及 Deepgram/OpenAI/Groq/自定义转写。本地语音在显式下载模型后于本机运行；DeepSeek 云端需用户显式选择，不会成为默认引擎。详见 [SenseVoice 模型说明](docs/sensevoice-model.md)、[DeepSeek 云端语音说明](docs/deepseek-asr.md) 与 [Parakeet 模型说明](docs/parakeet-model.md)。
- **自带模型与服务**：DeepSeek、OpenAI、通义千问、Kimi、智谱 GLM、硅基流动、自定义 OpenAI 兼容端点（含本地模型服务）、ChatGPT 订阅连接、Claude Code CLI、Antigravity CLI 等，详见 [自定义服务商](docs/custom-providers.md) 与 [Claude Code](docs/claude-code.md)。
- **插件**：内置核心插件（闪卡、编程题、画板、富代码块、随堂笔记等），以及可信的本地/社区插件；见[插件开发指南](docs/plugin-authoring.md)。
- **界面语言**：默认简体中文；可在 **设置 → 通用 → 界面语言** 切换为 English。英文模式沿用上游英文文案；正式显示名（窗口标题、菜单、About、更新横幅标题）中英文均为 `LearnHarness 非官方二创版`，英文正文提示以 “this unofficial build” 指代本作。
- **本地优先**：会话、设置、知识图谱与 API Key 默认只保存在本机；使用自带 Key 时模型请求只发给你配置的服务商；使用默认「免费体验」时会经发布者 Supabase 代理转发给智谱（上游 Key 不在客户端；代理不保存正文，详见 [免费体验模型](docs/free-tier.md)）。完整说明见 [中文版与本地化说明](docs/localization.md)。

### 账号与云同步（可选）

账号与云同步面向「自己与少数朋友」：**本地优先**，不登录时本地功能与数据完全照旧；登录后在本机执行同步，直连 Supabase 项目（Auth + REST），不经过自建后端。可同步桌面会话、非敏感设置、知识图谱文本快照、跨端只读「云端会话」、复习条目与出题/复习设置（含知识点单独覆盖），以及用独立「同步口令」端到端加密的 API Key（云端仅存密文）。客户端只使用 Project URL 与 anon/publishable key，**绝不使用 service_role / secret key**。换账号必须显式确认，绝不把上一账号的数据上传到新账号；桌面会话令牌在 Electron 中用系统安全存储加密（Web 回退 localStorage，风险见文档）。

复习条目与设置复用现有 `sync_records` / `push_sync_records` 与 RLS，**无需重新执行 SQL 或数据库迁移**；桌面与 Android 两端均可读写：复习条目按记录级 LWW 合并、删除用 tombstone，出题/复习设置仅在显式保存过时上传（不产生 tombstone）；账号切换/清空本机数据会一并清除本机复习数据。

**当前发布的 Windows 构建**已内置本二创版发布者的 Supabase 公共配置（URL + publishable key，随客户端公开；数据由 RLS 保护），安装后可直接注册试用；也可按下方文档使用自己的 Supabase 项目重新构建。该后端面向「自己与少数朋友」，不承诺可用性/容量/长期保留，**请勿存放敏感或必须长期保存的资料**。

> **真实环境验证（2026-12-28）**：真实 Supabase 项目 + Windows 打包版 + Android 16 模拟器已走通注册/登录、首次合并、云端记录（`sources.json` 不上传）、换机恢复、错误/正确同步口令、Android Vault 解锁、双端只读云端会话互见；后端契约测试 48 项通过。首轮发现并修复了安卓误 tombstone 桌面 canonical 的问题。未在真实环境验证：真实 DeepSeek 云端 ASR（无测试 Key）、真机/真机 Keystore、A/B 换号隔离、离线/401、Vault 重设口令等（有自动化测试覆盖）。细节与测试账号清理见 [桌面账号实现说明](docs/account-sync-desktop.md) §12 与 Android 仓库文档。

> **复习同步真实验证（2026-12-29）**：真实 Supabase 账号 + Windows 打包版 + Android 16 模拟器已走通 `shared.review_item` / `shared.review_settings` 双向同步（登录合并提示列出 5 个复习条目，云端 `shared.review_item` 最终恢复为 7 条 live；跨端测试发现并修复的是 Android 端冷启动竞态，桌面按 LWW 同步到恢复后的 7 条）。复习流程本轮使用本地 mock 模型，真实模型遵循度未抽样；完整桌面测试未全绿，本分支仅提供 Windows 构建。复习同步复用现有 `sync_records`，**无需 SQL 迁移**。细节与未验证项见 [出题设置与 FSRS-6 复习提醒](docs/review-and-quiz.md) §8 与 [桌面账号实现说明](docs/account-sync-desktop.md) §12.2。

本期**未做**：邮箱验证（项目已关闭 Confirm email）、自助找回密码、修改密码、账号注销/删除；正式公开前应补齐。桌面 Web 部署的服务器可观察解锁期间的同步口令/明文 Key，端到端 API Key 同步建议使用 Windows 桌面版或安卓 App。

- 配置步骤：[账号云同步：创建你自己的 Supabase 项目](docs/account-sync-setup.md)
- 实现与安全边界：[桌面账号与云同步实现说明](docs/account-sync-desktop.md)

## 界面预览

以下为本二创版 Windows 打包版在隔离测试配置中的实拍（深色主题；测试账号 `Qx Cross C`、`Qx Review D` 与一次性测试数据，未调用真实 DeepSeek 云端 ASR；复习截图使用本地 mock 模型）：

| 首页 · 知识图谱 | 教学会话（Markdown / LaTeX / 代码块） |
| --- | --- |
| <img src="docs/screenshots/desktop-home.png" width="420" alt="桌面首页"> | <img src="docs/screenshots/desktop-chat.png" width="420" alt="桌面会话"> |
| **语音输入设置：本地 SenseVoice + Silero VAD（默认）** | **云端会话（只读：电脑 + 手机）** |
| <img src="docs/screenshots/desktop-settings-voice.png" width="420" alt="语音输入设置"> | <img src="docs/screenshots/desktop-cloud-list.png" width="420" alt="云端会话列表"> |
| **云端会话只读详情（安卓来源的题卡作答）** | |
| <img src="docs/screenshots/desktop-cloud-reader.png" width="420" alt="云端会话只读详情"> | |
| **复习中心：FSRS-6 日历、时钟与提醒（v0.10.0 新增）** | |
| <img src="docs/screenshots/desktop-review.png" width="420" alt="桌面端复习中心：到期与逾期任务、月历、实时时钟和提醒设置"> | |

> 截图中的会话内容与知识图谱为公开测试/示例数据，账号为一次性测试账号；真实账号邮箱在 Android 截图中已裁切。Android 实拍见 Android 仓库 `docs/screenshots/`。

## 你的 Key，你的数据

- **自带 Key 或免费体验**：没有本二创版订阅或加价；使用自己的 Key 时费用取决于你的服务商、CLI 配置或本地模型（费用估算只针对已知 API 价格，不含订阅、CLI 或自定义端点）。默认免费体验由发布者承担上游费用，额度有限且不承诺 SLA。
- **本地存储**：会话、知识图谱、设置与 API Key 保存在你的机器上；学习记录是可直接查看的文件。
- **外部服务**：使用自带 Key 时模型请求经你配置的服务商；使用免费体验时会经发布者 Supabase 代理转发给智谱。联网研究、DeepSeek 云端语音、云端/自定义转写也会访问外部服务（本地语音模型在显式下载后在本机运行，音频不离开本机）。本地存储不等于离线处理。
- **可审查**：系统提示词可见、可编辑；应用以 AGPL-3.0 开源。

## 文档

- [文档索引](docs/README.md) · [快速上手](docs/getting-started.md) · [架构](docs/architecture.md) · [快捷键](docs/keyboard.md) · [主题](docs/themes.md) · [桌面构建与发布](docs/desktop-release.md)
- 免费体验（默认限免模型、限额与隐私）：[免费体验模型](docs/free-tier.md)
- 出题与复习：[出题设置与 FSRS-6 复习提醒](docs/review-and-quiz.md)
- 中文界面、安装包与共存说明：[中文版与本地化说明](docs/localization.md)
- 语音模型：[SenseVoice + Silero VAD](docs/sensevoice-model.md) · [DeepSeek 云端语音（可选）](docs/deepseek-asr.md) · [Parakeet](docs/parakeet-model.md)
- 高级缓存与成本：[上下文、缓存与成本](docs/compaction-accounting.md)
- 安全漏洞：请按 [SECURITY.md](SECURITY.md) 私下报告，不要在公开 Issue 中披露。

## 开发与测试

```bash
npm ci
npm run plugins:setup
npm run dev          # http://localhost:3000
npm test             # fixtures 与假服务商
npm run typecheck
npm run lint
npm run i18n:check   # 中英文案覆盖检查
```

桌面端打包、Windows 安装包/便携版构建见 [desktop-release.md](docs/desktop-release.md)。所有内置界面与 AI 教学输出的中文化实现见 [localization.md](docs/localization.md)。

### 0.11.0 验证记录（2026-12-29）

- **类型检查**：`npx tsc --noEmit` 通过。`tsconfig.json` 排除 `supabase/`，避免 Next 构建误把 Deno Edge Function 当应用代码类型检查。
- **自动化**：定向 19 个测试文件 **425 tests，422 pass / 3 fail**；3 个失败均在 `tests/model-catalog.test.ts` 的 Claude Code CLI 环境相关用例（依赖本机 Claude CLI 安装/opt-in，非本次改动）；新增 `tests/free-tier.test.ts` 4 项通过；`tests/desktop-platform.test.ts` 版本断言更新为 0.11.0。**本轮未重跑全量 `npm test`**，不宣称全量测试全绿。证据在仓库外 `free-llm/desktop-targeted-tests-final.log`。
- **构建**：`npm run build`、`node scripts/smoke-provider-runtime.mjs`、`node scripts/build-server.mjs`、`node scripts/smoke-server.mjs --electron`、`npx electron-builder --win --x64 --publish never` 全部退出码 0；打包 EXE 的 ProductVersion/FileVersion 为 0.11.0。
- **真实 GLM-4.5-Flash + 限额（28/28 通过）**：Edge 探针（`/models`、正文「你好」、工具调用 `get_weather({"city":"北京"})`、SSE 81 个 chunk）；设备 50 / IP 150 / 全局 1000 的边界 429 与余量头；同一设备 10 并发与 10 新设备并发的原子计数；9 天前计数清理；anon 读表/RPC 均 401；测试后 `free_llm_usage` 清零。详见 [free-tier.md](docs/free-tier.md) §6。
- **打包版 E2E（`dist/win-unpacked`，隔离 profile/data，5/5 通过）**：全新 profile 自动写入免费端点（随机安装 ID）/keyless binding/三槽 `custom:glm-4.5-flash`；`/api/models` 名称 `免费体验（GLM-4.5-Flash）`；模型选择器实际渲染该名称；真实练习回合经打包版 + 发布者代理调用 `problem` 工具成功（3 条消息、题目成功 posed）；扫描构建未发现上游 Key。另测既有 BYOK 保留（预置 `auth.json` 的 `DEEPSEEK_API_KEY` 假 Key，2/2）：无 custom/免费模型、`/api/free-llm` `{available:true, enabled:false}`、不生成 `settings.json`、`auth.json` 不变、页面不显示免费提示。
- **未验证**：全量测试；实际运行 NSIS 安装/卸载与从 v0.10.0 安装包升级（E2E 使用与安装包/便携版同构建的 `win-unpacked`）；真实滥用压测、不同网络 IP 转发差异、智谱长期政策、Supabase Edge 冷启动/墙钟上限；BYOK 使用假 Key（未调用真实 DeepSeek）。
- **Android 1.3.0**：620 tests / 0 failures / 2 skipped；已签名 release 全新安装、真实 GLM-4.5 学习会话、切换自带 Key、v1.2.0→v1.3.0 覆盖升级保留 BYOK；详见 Android 仓库 README 与 `docs/FREE_TIER.md`。

品牌资产：图标恢复为上游原版 LearnHarness 螺旋（`build/icon-flat.svg`），并叠加琥珀色「非官方」角标（`build/icon-badge.svg` / `.png`）；README 顶部 banner 来自上游仓库（`docs/assets/lh_banner_light.png` / `lh_banner_dark.png`，未改动）。图标集可复现：

```bash
node scripts/make-icons.mjs   # build/icon.ico、icon.png、icon.icns、build/icon-badge.*、app/icon.svg
```

问题反馈：请在本仓库的 [Issues](https://github.com/M-Y-chen/learnharness/issues) 提交（上游的下载、Discord 与 Issue 入口指向原项目）。

> 说明：本仓库已恢复上游 LearnHarness 名称与螺旋图标并叠加「非官方」角标；此前以 Qingxue/轻学 命名的测试发布已撤下，界面预览与各端 `docs/screenshots/` 为本二创版实拍。

## 许可与上游署名

- **许可证**：[GNU AGPL-3.0](LICENSE)（AGPL-3.0-only）。分发修改版本时须遵守 AGPL-3.0，包括向网络用户提供对应源代码等义务。
- **上游致谢**：本二创版的教学理念、产品结构与原始代码来自 **Amos Blomqvist** 的开源项目 [LearnHarness](https://github.com/amosblomqvist/learnharness)。**LearnHarness 非官方二创版**是基于 LearnHarness（AGPL-3.0）的独立衍生作品，**非官方，不受上游项目背书**；上游名称、螺旋图标与官方发布归其作者所有，本二创版不声称与其存在关联。
- **品牌资产**：图标为恢复的上游原版 LearnHarness 螺旋，并叠加「非官方」角标；README banner 来自上游仓库，未作改动。旧「打开的书 + 星」图标已废弃。
- **第三方组件与许可**：见 `docs/licenses/`、`docs/sensevoice-model.md`、`docs/parakeet-model.md` 等文档中的说明；上游保留的版权与许可声明继续有效。
- 本分支更早的中文版（`v0.9.3-zh.1` 等）按其当时名称与许可证发布；此前以 Qingxue/轻学 命名的测试发布已撤下。
