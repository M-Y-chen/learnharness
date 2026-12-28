<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/qingxue-banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/qingxue-banner-light.png">
    <img src="docs/assets/qingxue-banner-light.png" alt="轻学 Qingxue" width="640">
  </picture>
</p>

<p align="center"><strong>一步一步，把知识真正学会。</strong></p>

<p align="center">
  <a href="#下载与安装">下载</a> ·
  <a href="#功能一览">功能</a> ·
  <a href="docs/README.md">文档</a> ·
  <a href="#许可与上游署名">许可与署名</a>
</p>

> **轻学 Qingxue** 是基于 [Amos Blomqvist 的 LearnHarness](https://github.com/amosblomqvist/learnharness)（AGPL-3.0）的**独立衍生作品**：非官方版本，与上游项目没有隶属关系，也未获得其背书。上游的 LearnHarness 名称与官方发布归其作者所有；轻学使用独立的品牌、图标与用户数据目录。

**轻学**是一个本地优先的 AI 学习应用。你告诉它想学会什么，它会先找出你目前理解的边界，制定学习计划，一步一步讲解，用题卡检验你是否真的理解，再通过有针对性的练习把知识用起来；学过的要点会沉淀为持续积累的知识图谱，带到之后的学习中。

桌面端面向 Windows/Web，安卓端是独立的「轻学」App。你自带模型 API Key（或使用自己已登录的 CLI/订阅连接），学习记录保存在本机。

## 与官方 LearnHarness 独立共存

新版轻学使用全新的应用身份，**不会覆盖官方 LearnHarness，也不共用其数据目录**：

| 项目 | 轻学 Qingxue | 官方 LearnHarness |
| --- | --- | --- |
| Windows `appId` | `com.mychen.qingxue` | `com.learnharness.LearnHarness` |
| `productName` / 可执行文件 | `Qingxue`（`Qingxue.exe`） | `LearnHarness` |
| 默认安装目录（当前用户） | `%LOCALAPPDATA%\Programs\qingxue` | `%LOCALAPPDATA%\Programs\learnharness` |
| 用户数据目录 | `%APPDATA%\Qingxue` | `%APPDATA%\LearnHarness` |
| Windows 安装包 | `Qingxue-<version>-x64-setup.exe` | `LearnHarness-...` |
| Windows 便携版 | `Qingxue-<version>-win-x64-portable.zip` | — |
| 开始菜单/桌面快捷方式 | 轻学 | LearnHarness |

- 两版可以同时安装、同时运行；安装器默认安装到独立目录（`%LOCALAPPDATA%\Programs\qingxue`），卸载轻学不会删除官方版程序或数据。
- **旧版数据不会自动迁移**：旧品牌版本（如 Windows `v0.9.3-zh.1`、Android `v1.0.0`）的数据目录/包名与新版不同。升级到轻学新品牌前，请先在旧版中备份需要保留的内容；旧 Release 保留不删除，仍可继续下载旧版。
- 本分支默认禁用自动更新（避免被上游英文版静默替换）；详见 [中文版与本地化说明](docs/localization.md)。
- **上游公告默认关闭**：打包版不会拉取/展示上游 `learnharness.ai` 的启动公告，避免在新品牌中显示 LearnHarness 的发布与下载信息。维护者如确需查看，可显式设置 `LH_ENABLE_UPSTREAM_FEED=1`，此时显示的上游内容由其自行负责。
- **社区插件目录**：社区插件列表仍来自上游社区数据源（`learnharness.ai/community-plugins.json`，第三方作者发布）；这只是功能数据源，不代表轻学是官方版本或获得上游背书，插件内容归属各自作者。

## 下载与安装

**Windows x64**：从 [Releases](https://github.com/M-Y-chen/learnharness/releases) 下载新品牌构建（当前：[v0.9.3-qingxue.1](https://github.com/M-Y-chen/learnharness/releases/tag/v0.9.3-qingxue.1)）：

- **安装包**：`Qingxue-0.9.3-x64-setup.exe`（约 174 MB；SHA-256 `56279519D4643C5A8AED8213691E12239C62DED55A84F86F98511A2F661A1E57`）。当前未签名，Windows 可能显示“未知发布者”或 SmartScreen 提示；安装后在开始菜单/桌面看到的是「轻学」，安装目录 `%LOCALAPPDATA%\Programs\qingxue`，卸载项显示「轻学 0.9.3」，EXE 产品/版权信息为 Qingxue contributors（含上游 AGPL 署名）。
- **便携版**：`Qingxue-0.9.3-win-x64-portable.zip`（约 228 MB；SHA-256 `8FDDAE60F02C6352170870F6107001D6145F87DE2DE9DAA3B1C78BF84DA84A9B`），解压后运行 `Qingxue.exe`，无需安装。

当前构建已嵌入真实 Supabase 项目的**公共**配置（Project URL + `sb_publishable_…`；见[账号与云同步](#账号与云同步可选)）。旧的 `v0.9.3-zh.1` 仍是旧品牌（`LearnHarness`）安装包，仅保留供回退/参考；旧版数据不会自动迁移到新品牌（两者数据目录不同）。

**macOS / Linux**：打包配置保留，但本分支当前只提供 Windows x64 构建；其他平台需自行构建（macOS 签名/公证未配置）。

**Web / 开发运行**：见[开发与测试](#开发与测试)。

## 功能一览

- **自适应教学**：先摸底定位理解边界 → 生成学习计划 → 分步讲解、随时追问 → 题卡检查理解 → 纠错后再继续。每一步都建立在你已经理解的内容上。
- **题卡与练习**：单选、多选、简答；作答前不展示答案与解析，提交后给出判分/点评与参考要点；练习会话会变换题型与情境，直到知识能脱离提示被想起来。
- **知识图谱**：把学到的内容沉淀为命题与推理链，记录来源会话；后续教学和练习可以直接使用，也可以导入自己的笔记。
- **文件与可视化**：桌面端可附加 PDF、图片或其他文件（保持原位置读取）；支持研究、可视化、交互演示、PDF 截图标注等。
- **语音输入**：默认本地 `SenseVoice`（中文友好，支持中/英/粤/日/韩），由本地 Silero VAD 自动分段并做起音补偿；也支持本地 `Parakeet`、可选云端 DeepSeek（复用 `DEEPSEEK_API_KEY`，按录音时长计费，单次 ≤120 秒）以及 Deepgram/OpenAI/Groq/自定义转写。本地语音在显式下载模型后于本机运行；DeepSeek 云端需用户显式选择，不会成为默认引擎。详见 [SenseVoice 模型说明](docs/sensevoice-model.md)、[DeepSeek 云端语音说明](docs/deepseek-asr.md) 与 [Parakeet 模型说明](docs/parakeet-model.md)。
- **自带模型与服务**：DeepSeek、OpenAI、通义千问、Kimi、智谱 GLM、硅基流动、自定义 OpenAI 兼容端点（含本地模型服务）、ChatGPT 订阅连接、Claude Code CLI、Antigravity CLI 等，详见 [自定义服务商](docs/custom-providers.md) 与 [Claude Code](docs/claude-code.md)。
- **插件**：内置核心插件（闪卡、编程题、画板、富代码块、随堂笔记等），以及可信的本地/社区插件；见[插件开发指南](docs/plugin-authoring.md)。
- **界面语言**：默认简体中文；可在 **设置 → 通用 → 界面语言** 切换为 English。英文模式沿用上游英文文案（应用身份、产品名与品牌相关提示已改为 Qingxue）。
- **本地优先**：会话、设置、知识图谱与 API Key 默认只保存在本机；模型请求只发给你配置的服务商。完整说明见 [中文版与本地化说明](docs/localization.md)。

### 账号与云同步（可选）

账号与云同步面向「自己与少数朋友」：**本地优先**，不登录时本地功能与数据完全照旧；登录后在本机执行同步，直连 Supabase 项目（Auth + REST），不经过自建后端。可同步桌面会话、非敏感设置、知识图谱文本快照、跨端只读「云端会话」，以及用独立「同步口令」端到端加密的 API Key（云端仅存密文）。客户端只使用 Project URL 与 anon/publishable key，**绝不使用 service_role / secret key**。换账号必须显式确认，绝不把上一账号的数据上传到新账号；桌面会话令牌在 Electron 中用系统安全存储加密（Web 回退 localStorage，风险见文档）。

**当前官方 Windows 构建**已内置发布者的 Supabase 公共配置（URL + publishable key，随客户端公开；数据由 RLS 保护），安装后可直接注册试用；也可按下方文档使用自己的 Supabase 项目重新构建。该后端面向「自己与少数朋友」，不承诺可用性/容量/长期保留，**请勿存放敏感或必须长期保存的资料**。

> **真实环境验证（2026-12-28）**：真实 Supabase 项目 + Windows 打包版 + Android 16 模拟器已走通注册/登录、首次合并、云端记录（`sources.json` 不上传）、换机恢复、错误/正确同步口令、Android Vault 解锁、双端只读云端会话互见；后端契约测试 48 项通过。首轮发现并修复了安卓误 tombstone 桌面 canonical 的问题。未在真实环境验证：真实 DeepSeek 云端 ASR（无测试 Key）、真机/真机 Keystore、A/B 换号隔离、离线/401、Vault 重设口令等（有自动化测试覆盖）。细节与测试账号清理见 [桌面账号实现说明](docs/account-sync-desktop.md) §12 与 Android 仓库文档。

本期**未做**：邮箱验证（项目已关闭 Confirm email）、自助找回密码、修改密码、账号注销/删除；正式公开前应补齐。桌面 Web 部署的服务器可观察解锁期间的同步口令/明文 Key，端到端 API Key 同步建议使用 Windows 桌面版或安卓 App。

- 配置步骤：[账号与云同步：创建你自己的 Supabase 项目](docs/account-sync-setup.md)
- 实现与安全边界：[桌面账号与云同步实现说明](docs/account-sync-desktop.md)

## 界面预览

以下为 Windows 打包版在隔离测试配置中的实拍（深色主题；测试账号 `Qx Cross C` 与一次性测试数据，未调用真实 DeepSeek 云端 ASR）：

| 首页 · 知识图谱 | 教学会话（Markdown / LaTeX / 代码块） |
| --- | --- |
| <img src="docs/screenshots/desktop-home.png" width="420" alt="桌面首页"> | <img src="docs/screenshots/desktop-chat.png" width="420" alt="桌面会话"> |
| **语音输入设置：本地 SenseVoice + Silero VAD（默认）** | **云端会话（只读：电脑 + 手机）** |
| <img src="docs/screenshots/desktop-settings-voice.png" width="420" alt="语音输入设置"> | <img src="docs/screenshots/desktop-cloud-list.png" width="420" alt="云端会话列表"> |
| **云端会话只读详情（安卓来源的题卡作答）** | |
| <img src="docs/screenshots/desktop-cloud-reader.png" width="420" alt="云端会话只读详情"> | |

> 截图中的会话内容与知识图谱为公开测试/示例数据，账号为一次性测试账号；真实账号邮箱在 Android 截图中已裁切。Android 实拍见 Android 仓库 `docs/screenshots/`。

## 你的 Key，你的数据

- **自带 Key**：没有轻学订阅或加价；费用取决于你的服务商、CLI 配置或本地模型。费用估算只针对已知 API 价格，不含订阅、CLI 或自定义端点。
- **本地存储**：会话、知识图谱、设置与 API Key 保存在你的机器上；学习记录是可直接查看的文件。
- **外部服务**：模型请求经你配置的服务商；联网研究、DeepSeek 云端语音、云端/自定义转写也会访问外部服务（本地语音模型在显式下载后在本机运行，音频不离开本机）。本地存储不等于离线处理。
- **可审查**：系统提示词可见、可编辑；应用以 AGPL-3.0 开源。

## 文档

- [文档索引](docs/README.md) · [快速上手](docs/getting-started.md) · [架构](docs/architecture.md) · [快捷键](docs/keyboard.md) · [主题](docs/themes.md) · [桌面构建与发布](docs/desktop-release.md)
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

品牌资产由仓库脚本从原创 SVG 生成，可复现：

```bash
node scripts/make-icons.mjs        # build/icon.ico、icon.png、icon.icns、app/icon.svg
node scripts/make-brand-assets.mjs # docs/assets/qingxue-banner-light/dark.svg/.png
```

问题反馈：请在本仓库的 [Issues](https://github.com/M-Y-chen/learnharness/issues) 提交（上游的下载、Discord 与 Issue 入口指向原项目）。

> 说明：本仓库已完成新品牌、图标与 README 的替换；旧品牌营销截图已移除，新品牌实拍截图见[界面预览](#界面预览)与各端 `docs/screenshots/`。

## 许可与上游署名

- **许可证**：[GNU AGPL-3.0](LICENSE)（AGPL-3.0-only）。分发修改版本时须遵守 AGPL-3.0，包括向网络用户提供对应源代码等义务。
- **上游致谢**：轻学的教学理念、产品结构与原始代码来自 **Amos Blomqvist** 的开源项目 [LearnHarness](https://github.com/amosblomqvist/learnharness)。轻学是基于 LearnHarness（AGPL-3.0）的独立衍生作品，**非官方，不受上游项目背书**；上游名称、Logo 与官方发布归其作者所有，轻学不声称与其存在关联。
- **品牌资产**：轻学的“打开的书 + 星”图标与字标为原创设计（与安卓版轻学共用概念），不复用上游螺旋 Logo。
- **第三方组件与许可**：见 `docs/licenses/`、`docs/sensevoice-model.md`、`docs/parakeet-model.md` 等文档中的说明；上游保留的版权与许可声明继续有效。
- 本分支的旧版本（`v0.9.3-zh.1` 等）仍按原名称与许可证发布，历史 Release 不删除。
