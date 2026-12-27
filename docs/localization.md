# 简体中文汉化版说明

本分支（`zh-CN`）是 LearnHarness 的非官方简体中文版，基于上游 [amosblomqvist/learnharness](https://github.com/amosblomqvist/learnharness)（AGPL-3.0）。目标是让中文用户从界面到 AI 教学都获得完整的简体中文体验，同时保留可切回的英文体验。

## 界面预览

以下截图来自本地假 OpenAI 兼容端点的真实运行（不是设计稿；模型回复内容为演示数据）：

| 中文首页 | 中文教学会话（Markdown / 代码 / 公式） |
| --- | --- |
| ![中文首页](assets/localization/home-zh.png) | ![中文会话](assets/localization/chat-zh.png) |

| 设置 → 通用：界面语言切换 | 设置 → 服务商：本地 SenseVoice 语音识别 |
| --- | --- |
| ![界面语言](assets/localization/settings-language-zh.png) | ![本地语音识别](assets/localization/settings-voice-zh.png) |

英文模式（设置中切回 English 后）保持上游外观与文案：

![English home](assets/localization/home-en.png)

## Windows 安装包与便携版

汉化版提供 Windows x64 安装包与免安装便携版（Release 标签 `v0.9.3-zh.1`，属于本 fork，与上游 `v0.9.3` 标签无关）：

| 打包应用：中文首页（深色） | 打包应用：设置 → 服务商，默认本地 SenseVoice |
| --- | --- |
| ![打包应用中文首页](assets/localization/win-packaged-home-zh.png) | ![打包应用默认本地语音](assets/localization/win-packaged-voice-zh.png) |

- **下载**：<https://github.com/M-Y-chen/learnharness/releases/tag/v0.9.3-zh.1>
- **安装包**：`LearnHarness-0.9.3-zh-CN-x64-setup.exe`（181,943,984 字节，约 173.5 MiB，NSIS，未签名）。SHA-256 `F418F6EDE81B5081E5A5F25B81E742A0AFC507B0CE8679E325C86784B0DAFE8E`。
- **便携版**：`LearnHarness-0.9.3-zh-CN-win-x64-portable.zip`（239,016,781 字节，约 227.9 MiB）；解压后运行 `LearnHarness.exe`，无需安装。SHA-256 `B22C8AC37137846038806833F46222BCF84A911A2C7CF0E6F9DD7FDC2C9B43B9`。

首次启动即为简体中文。在全新配置目录（无 `settings.json`）下，“设置 → 服务商 → 语音输入”默认显示 `SenseVoice（本地）` 与 `SenseVoice Small / 下载 · 240 MB`，语音输入语言默认“自动识别”，不依赖 Deepgram 等付费 API；自动更新已禁用（仅显示版本与更新说明）。

> **与上游官方版共存**：本构建沿用上游的 `appId`（`com.learnharness.LearnHarness`）、`productName`（`LearnHarness`）与用户数据目录（`%APPDATA%\LearnHarness`），因此安装包默认安装位置与官方版相同，已安装官方版时可能覆盖同目录的程序文件；两版还会共用设置、会话与知识图谱数据，并且同一时间只能运行一个实例。**想保留官方版时请优先使用便携版；安装前先退出 LearnHarness 并备份数据。** 要回到官方版，请重新安装上游官方包。由于汉化版禁用自动更新，不会被上游更新静默替换。

打包应用已验证：`npm run build`、`node scripts/build-server.mjs`、`node scripts/smoke-server.mjs --electron` 与 `npx electron-builder --win --x64 --publish never` 全部成功；打包后的 Electron 应用在隔离配置目录中启动，经 DevTools 协议确认窗口标题、`<html lang="zh-CN">`、中文首页与设置，以及服务商页默认选中本地 SenseVoice。未做安装器逐步点击安装/卸载测试；安装包与便携版均未做代码签名，Windows 可能显示“未知发布者”/SmartScreen 提示。构建步骤见 [desktop-release.md](desktop-release.md)。

## 默认语言与切换

- **生产/日常运行默认简体中文**：界面、AI 教学输出、Electron 原生菜单一起使用中文。
- 切换：**设置 → 通用 → 界面语言**，选择“简体中文 / English”。保存后页面自动重载，界面、AI 语言政策与原生菜单一起生效。
- 保存位置：`<数据目录>/settings.json` 的 `general.language`（`"zh-CN"` 或 `"en"`）。未保存时：
  - 生产/开发默认 `zh-CN`；
  - `NODE_ENV=test` 默认 `en`（保持上游英文断言不变）；
  - 可用环境变量 `LH_DEFAULT_LOCALE=en|zh-CN` 覆盖默认值（设置了 `general.language` 时以保存值为准）。
- 英文模式：界面文本、提示词、Electron 菜单与上游保持一致；不追加中文输出规则。

## 覆盖范围

已汉化（简体中文模式）：

- **Web/桌面界面**：首页、新会话、会话记录、题卡（单选/多选/简答、把握程度、解析）、学习计划、追问/浮动窗口、练习、对话记录与产物卡片、知识图谱与链视图、来源/文件夹/笔记导入、右侧面板、会话结构、全部设置分区（模型/密钥、Agent、外观、图谱、键盘、通用、语音输入、插件、更新、提示词编辑器等）、弹窗、toast、空状态、错误提示、tooltip、`aria-label`、快捷键说明、内置主题名称与说明。
- **内置核心插件**：Flashcards、编程题、画板、富代码块、随堂笔记的宿主界面、插件界面与用户可见反馈；插件名称/说明。
- **Electron 原生层**：应用菜单、右键菜单、更新相关原生文案，以及由主进程返回并展示在设置中的 ChatGPT/订阅连接错误。
- **应用自身产生的提示与错误**：服务端/核心层返回给界面的校验、拒绝、忙碌、未配置等文案。
- **AI 输出**：中文模式下，面向学习者的模型调用（摸底、教学、练习、追问、标题、知识图谱抽取、研究/演示/可视化/PDF、内置插件生成、会话压缩摘要）末尾统一追加“使用简体中文、保留代码/公式/JSON/协议格式”的语言规则。

保持上游原样（有意不翻译或无法翻译）：

- **系统提示词正文**：`src/agent/prompts/` 下的英文提示词是上游调优结果，不翻译；中文模式通过末尾语言规则控制输出语言。设置页的“提示词”编辑器界面已汉化，编辑内容仍为英文。
- **用户与 AI 生成的内容**、模型/服务商名称、代码、命令、公式、路径、标识符、日志、URL、快捷键按键名。
- **第三方社区插件自身内容**：插件自带的界面/文案无法由宿主保证中文；宿主提供可选的 `locale` 与翻译能力，插件可自行适配。
- **外部服务/模型返回的原始错误文本**（如服务商的 401 说明）：保留原文，周围的应用提示与按钮为中文。
- **工具调用的原始输出/模型工具结果**、开发者文档正文；README 增加中文说明，但不逐篇翻译全部开发文档。
- **技术性进度细节**：如 `web_search: "query"`、`write_svg: 12 KB` 等工具名+参数形式的后台活动行保留技术原文；活动类别（研究中/构建演示中/读取 PDF 中等）已汉化。

## 实现结构

| 位置 | 作用 |
| --- | --- |
| `lib/i18n/locale.ts` | `en` / `zh-CN` 类型、默认语言解析 |
| `lib/i18n/translate.ts` | 纯函数 `translate(locale, key, params)`、`translateKnown(locale, text, params)`、`interpolate`、`translateTemplate` |
| `lib/i18n/react.tsx` | `I18nProvider`、`useLocale()`、`useT()`、`createTranslate(locale)`；SSR 与客户端同语言 |
| `lib/i18n/language-policy.ts` | 中文模式追加给模型的输出语言规则 |
| `lib/i18n/ai-locale.ts` | agent 层读取当前输出语言的注册点（由 `src/server/locale.ts` 注入） |
| `lib/i18n/zh-CN/*.json` | 分域词典（`common/app/chat/transcript/question/settings/graph/plugins/server/electron/ui`） |
| `src/server/locale.ts` | 服务端/Electron 对应语言解析（`general.language` → 默认值） |
| `app/layout.tsx` | 解析语言、设置 `<html lang>`、挂载 `I18nProvider`、本地化 metadata |
| `components/settings/language-settings.tsx` | 设置里的语言切换控件 |
| `electron/i18n.cjs` + `electron/i18n-zh.json` | 主进程翻译；`i18n-zh.json` 由 `scripts/sync-electron-i18n.mjs` 从 `lib/i18n/zh-CN/electron.json` 生成并随 asar 打包 |
| `scripts/check-i18n.mjs` | 缺译/冲突/动态 key/Electron 词典漂移检查 |
| `docs/localization.md` | 本文件 |

### 英文原文即 key

- 组件与 helper 把用户可见英文原文作为 key：`t("Delete session")`、`t("Delete {name}?", { name })`。
- 英文模式原样返回 key（替换占位符），所以英文界面不需要英语词典，也保证与上游逐字符一致；
- 中文模式查 `zh-CN` 词典，缺失条目回退英文；
- 占位符写成 `{name}`；英文单复数各用一个 key，中文可共用同一译文；
- 行内标签可用 ReactNode 参数：`t("Press {key} to send", { key: <kbd>Enter</kbd> })`；
- 常量标签、主题名、来自主进程/服务端的已知文案等**动态但已知**的文本使用 `translateKnown(locale, text)`；
- 禁止 `t(variable)` / 模板字符串动态 key：覆盖脚本会报错。

### 组件

```tsx
"use client";
import { useT } from "@/lib/i18n/react.tsx";

export function Example({ name }: { name: string }) {
  const t = useT();
  return <button aria-label={t("Delete {name}?", { name })}>{t("Delete")}</button>;
}
```

- 只有客户端组件能调用 `useT()`；在组件顶层声明 `const t = useT();`。
- 不要在非组件函数、循环/条件调用的渲染 helper 内调用 hook；把 `t` 作为参数传入，并保留英文默认值以兼容既有测试。
- 服务端组件用 `translate(currentUiLocale(), "...")`（`currentUiLocale` 来自 `@/src/server`）。
- 既有测试默认英文：组件测试未包 `I18nProvider` 时 `useT()` 返回英文；`NODE_ENV=test` 下默认语言为 `en`。新增中文测试时显式套 `<I18nProvider locale="zh-CN">` 或设置 `LH_DEFAULT_LOCALE=zh-CN`。

### 服务端与 AI

- 服务端/agent 需要“当前语言”时使用 `currentUiLocale()`（`src/server/locale.ts`）；`src/agent` 不能导入 server 层，通过 `lib/i18n/language-policy.ts` 的 `withLanguagePolicy(prompt)` 读取由 `src/server/locale.ts` 注册的解析器。
- 面向学习者的模型指令在组装完成、追加插件指令之后调用 `withLanguagePolicy(...)`；英文模式为逐字节 no-op。
- 新增面向学习者的模型调用点时，请在 system prompt 末尾套用 `withLanguagePolicy`。

### Electron

- 主进程语言与设置记录一致；`installMenu()` 在应用启动与每次页面加载完成（含语言切换后的重载）时重建原生菜单；右键菜单在弹出时解析语言。
- 新增原生菜单/对话框文案：英文 key 写入 `lib/i18n/zh-CN/electron.json`，运行 `node scripts/sync-electron-i18n.mjs` 生成 `electron/i18n-zh.json`。
- 主进程返回、由设置界面展示的错误文案已收录在 `electron.json`，渲染处通过 `translateKnown` 翻译。

## 检查与测试

```bash
node scripts/check-i18n.mjs             # 缺译 / 冲突 / 动态 key / Electron 词典漂移
node scripts/sync-electron-i18n.mjs     # 改 electron.json 后同步
npm run typecheck
npm run lint
npm test                                 # NODE_ENV=test，默认英文，保证上游断言不变
npx tsx --test tests/i18n.test.ts tests/i18n-react.test.tsx tests/electron-i18n.test.ts
```

`npm test` 在 Windows 上可用等价方式运行：`$env:NODE_ENV='test'; npx tsx --test tests/*.test.ts tests/*.test.tsx`（PowerShell 通配符由 tsx 处理）。

## 语音输入：默认本地 SenseVoice（中文友好、免 API 付费）

上游的语音输入支持 Deepgram/OpenAI/Groq 云端转写与本地 Parakeet；Parakeet 主要面向欧洲语言，且模型从 Hugging Face 下载，在部分网络环境中不可用。汉化版新增**本地 SenseVoiceSmall**（支持中文、英文、粤语、日语、韩语，自动识别语言），让中文用户无需任何付费 API Key 即可使用语音输入：

- 中文界面在“未保存引擎且没有 Deepgram key”时自动选择 `SenseVoice (on-device)`；可在 **设置 → 服务商 → 语音输入** 中查看/下载模型（约 240 MB，int8 ONNX）、取消/删除，或改回 Parakeet、Deepgram、自定义转写服务器、OpenAI、Groq。
- 模型下载先短超时探测 `huggingface.co`，不可达时自动回退到 `hf-mirror.com`；文件大小与 SHA-256 校验通过后才发布，半成品与下载失败不会启用。Parakeet 同样获得镜像回退。
- 推理在独立子进程里由 `sherpa-onnx-node` 在本机 CPU 执行；音频只在浏览器 → 本机 LearnHarness 服务器之间传输，不发送给云端转写服务。与 DSH 类似，这是“运行 LearnHarness 的机器”上的本地识别；如浏览器在另一台设备上访问，音频会发到服务器所在的机器。
- 首次加载模型约 2–3 秒，之后约 0.3 秒/短句；仅支持录完再转写（非流式）；语言/情感等标签会被剥离，只返回文本。
- 模型未下载时点击麦克风不会录音，而是提示“请先下载 SenseVoice 语音模型”并引导到设置。
- 模型来源、许可（FunASR Model License v1.1 + SenseVoiceSmall 澄清条款）、转换与限制见 [SenseVoice 模型说明](sensevoice-model.md)。

## 与上游的关系与限制

- **自动更新已禁用（汉化版特有）**：上游更新源会下载官方英文版并覆盖汉化版，因此本分支打包后的应用不执行 electron-updater 自动检查/下载/安装。设置里只显示版本与发布说明链接、不再提供自动更新开关或“检查更新”。如确需恢复上游更新逻辑，可设置环境变量 `LH_ENABLE_UPDATES=1`（不建议，除非你已把更新源改到自己的发布仓库）。测试仍以 `NODE_ENV=test` 覆盖上游更新逻辑，避免回归。
- 本分支改动范围较大（160+ 界面文件、2000+ 条文案、内置插件与 Electron），后续合并上游时需要解决冲突并补齐新增文案；`check-i18n` 会报告缺失的译文。
- AI 输出语言由提示词规则控制，模型偶尔可能混入英文；结构化 JSON/代码不会被要求翻译。
- 第三方社区插件与外部服务错误不做保证；英文模式保持上游行为。
- 本分支为非官方版本，与上游项目无隶属关系；许可证保持 AGPL-3.0。
