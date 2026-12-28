# 汉化（i18n）开发者指南

本目录是 **LearnHarness 非官方二创版**（`zh-CN` 分支）的国际化底座。**英文原文即 key**，`zh-CN` 词典把英文映射为简体中文；英文模式原样返回 key，因此英文界面与上游基本一致（显示名、品牌相关提示与本二创版新增文案除外）。

## 结构

| 文件 | 作用 |
| --- | --- |
| `locale.ts` | `Locale = "en" \| "zh-CN"`、默认语言解析（生产默认 `zh-CN`，`NODE_ENV=test` 默认 `en`） |
| `translate.ts` | 纯函数 `translate(locale, key, params)`、`translateTemplate(locale, key)`、`interpolate` |
| `react.tsx` | `I18nProvider`、`useLocale()`、`useT()`、`createTranslate(locale)` |
| `language-policy.ts` | 中文模式下追加给模型的输出语言规则（英文模式不追加） |
| `zh-CN/*.json` | 分域词典，扁平对象 `{ "English source": "中文译文" }` |
| `scripts/check-i18n.mjs` | 覆盖检查：缺译、冲突、动态 key |
| `src/server/locale.ts` | 服务端当前语言解析（读取 `settings.json` 的 `general.language`） |

语言切换：设置 → 通用 → 界面语言（`general.language`），保存后整页重载；界面、AI 教学语言、Electron 原生菜单一起生效。

## 写组件

```tsx
"use client";
import { useT } from "@/lib/i18n/react.tsx";

export function Foo({ count }: { count: number }) {
	const t = useT();
	return (
		<div>
			{/* 普通文本 */}
			<button aria-label={t("Delete session")}>{t("Delete")}</button>

			{/* 插值：占位符名用 {name}，不要翻译占位符 */}
			<span>{t("Delete {name}?", { name: "Foo" })}</span>

			{/* 英文单复数：两个英文 key 都写进词典，中文可共用同一译文 */}
			<span>{t(count === 1 ? "{n} session" : "{n} sessions", { n: count })}</span>

			{/* 行内标签：把 ReactNode 作为参数传入（仅客户端 useT 支持） */}
			<span>{t("Press {key} to send", { key: <kbd>Enter</kbd> })}</span>
		</div>
	);
}
```

要点：

- **必须**在组件函数顶层调用 `const t = useT();`（hook 规则）；每个用到 `t` 的子组件各自调用。
- 文件以 `"use client"` 开头的组件才可以 `useT()`。服务端组件（没有 `"use client"`）用 `translate(locale, "Key", params)`，`locale` 由页面用 `currentUiLocale()`（`@/src/server`）取得，或把 `locale` 作为 prop 传给客户端组件；**不能**在服务端组件里调用 `useT()`。
- `t()` / `translate()` 的 key **必须是静态英文字面量**。禁止 `` t(`Hello ${name}`) ``、`t(someVar)`、`t(cond ? "A" : "B")`；把条件写在参数或 key 选择里（如上面的单复数写法）。
- 含插值的文案必须转成 `{name}` 占位符，英文输出保持与原文**逐字符一致**（空格、引号、省略号、标点）。例：原 `` `Downloading version ${v}…` `` → `t("Downloading version {version}…", { version: v })`。
- 行内 React 标签：原文 `Click <a>here</a> to open` → `t("Click {link} to open", { link: <a href="...">here</a> })`，其中英文 key 写成 `Click {link} to open`。中文可自由调整语序。
- `aria-label`、`title`、`placeholder`、`alt`、`aria-description`、`aria-valuetext`、传给组件的 `label`/`hint` 等**用户可见/可访问文本**都要翻译；`data-testid`、`id`、`className`、`href`、事件名不翻译。
- 纯函数/导出 helper（比如 `formatRelativeTime`、`updateStatusText`、`folderDeleteCopy`）**不要**用 hook。让它们接受 `t: TranslateFunction` 或 `locale: Locale = "en"` 参数，默认英文以兼容现有测试；组件调用处把 `t` 或 `useLocale()` 传进去。占位符与复数同理。
- 常量里的英文标签（如 `src/core` 中的动作名、工具名、主题名、来自 Electron 主进程的错误文案）保持英文常量不变，在渲染处用 `translateKnown(useLocale(), label)`（来自 `@/lib/i18n/translate.ts`）按词典翻译；未收录的值原样返回（品牌名保持英文）。动态但已知的文本（不是静态 key 字面量）都用 `translateKnown`，不要用 `t(variable)`（覆盖脚本会拒绝动态 key）。
- **不要**翻译：注释、日志、`data-testid`、内部 id、模型名、服务商品牌（OpenAI、DeepSeek、Anthropic、ChatGPT、Claude、Gemini、Ollama 等）、代码/命令/公式、URL、文件路径、用户或 AI 生成的内容、第三方社区插件内容。
- **不要**改动任何布局、样式、交互行为或导出签名（除非为了新增默认英文参数）。英文输出必须与改动前一致，现有测试（默认英文）应保持通过。
- 不要删除注释。不要改 `scripts/`、`tests/`（除非任务明确要求）；不要改 `common.json` 或别人的词典文件。
- 文件名/导出名保持不变；只翻译用户可见文本。

## 词典

- 词典文件位于 `lib/i18n/zh-CN/`，扁平 JSON。**只写你负责的域文件**（任务会指定）。
- 每个你新增的 `t("...")` key 都要在你负责的词典里有条目；缺失会回退英文并通过 `check-i18n` 报错。
- 同一英文 key 若已存在于别的域且译文一致可以重复；**同一 key 不同译文会报冲突**。如果你需要不同译法，换一个更具体的英文 key（需与英文界面原文一致）或向 lead 报告。
- JSON 合法、UTF-8、无注释、无尾逗号。中文使用全角标点（，。？！：；""''、（）），但 key 内的英文标点保持原样。
- 占位符 `{name}` 原样保留，不要翻译花括号里的名字。
- 专有名词保留英文：LearnHarness、AI、API、PDF、Markdown、LaTeX、JSON、GitHub、Electron、macOS、Windows、Linux、Token（可写“Token”）、URL 等。
- 品牌措辞：正式显示名统一写作 `LearnHarness 非官方二创版`（窗口标题、About、更新横幅标题等），正文句英文用 `this unofficial build`、中文用「本二创版」指代本作；不要再用旧显示名「轻学」/`Qingxue` 作为产品名（`com.mychen.qingxue`、`Qingxue.exe`、`%APPDATA%\Qingxue` 等保留的技术标识除外）。
- 一致术语见下表。

### 术语表

| English | 中文 |
| --- | --- |
| session | 会话 |
| session kind | 会话类型 |
| teaching / teach | 教学 |
| practice / practitioner | 练习 / 练习助手 |
| probe / probing / prober | 摸底 / 摸底 / 摸底助手（界面里 "Prober" 可译“摸底阶段”） |
| teacher / tutor | 教师 / 导师 |
| learner | 学习者 |
| plan / step / node | 学习计划 / 步骤 / 节点 |
| question / quiz / problem | 题目 / 测验 / 练习题 |
| recall / explain | 回忆题 / 讲解题 |
| confidence | 把握程度 |
| thinking (learner/agent) | 思考 / 思考过程 |
| answer / why explanation | 答案 / 解析 |
| feedback | 反馈 |
| knowledge graph / proposition / chain | 知识图谱 / 命题 / 推理链 |
| source / note / folder | 来源 / 笔记 / 文件夹 |
| extraction / extractor / auditor / coverage | 知识抽取 / 抽取器 / 审核器 / 覆盖度 |
| compaction / compacted | 上下文压缩 / 已压缩 |
| transcript / compose(r) | 对话记录 / 输入框 |
| side question / follow-up | 追问 / 追问 |
| background job / worker | 后台任务 / 后台任务 |
| research / demo / visual / figure | 研究 / 交互演示 / 图示 / 插图 |
| plugin / community plugin / core plugin | 插件 / 社区插件 / 内置插件 |
| provider / model / API key / custom provider | 服务商 / 模型 / API 密钥 / 自定义服务商 |
| appearance / theme / palette | 外观 / 主题 / 配色 |
| dictation / transcription | 语音输入 / 语音转写 |
| keyboard shortcut | 快捷键 |
| update / restart / release notes | 更新 / 重启 / 更新说明 |
| overrides / default | 覆盖 / 默认 |
| save / cancel / delete / dismiss / retry | 保存 / 取消 / 删除 / 忽略 / 重试 |

## 服务端用户可见文案

服务端/核心层生成的、会直接展示给用户的错误、提示、状态文案，用：

```ts
import { currentUiLocale } from "./locale.ts"; // 或相对路径 / server barrel
import { translate } from "../../lib/i18n/translate.ts";
return Response.json({ error: translate(currentUiLocale(), "Session is busy") }, { status: 409 });
```

- 只翻译**会展示给用户**的应用自身文案；内部异常、日志、测试断言、协议错误码、外部服务/模型返回的原始错误文本保持英文。
- 纯函数若同时被浏览器组件使用，按上面“纯函数”的办法处理，或在调用处翻译。
- `src/server/locale.ts` 已导出 `currentUiLocale()` / `resolveUiLocale(record)`；测试环境默认 `en`，现有断言不受影响。

## 检查

```bash
node scripts/check-i18n.mjs          # 缺译 / 冲突 / 动态 key
node scripts/check-i18n.mjs --verbose
npx tsc --noEmit                      # 类型检查（较慢，可只跑一次）
npx eslint <你改的文件>
```

`check-i18n` 会扫描 `components/`、`app/`、`lib/`、`src/` 中导入了 i18n 模块的 TS/TSX。纯文本 `t("...")` 调用必须能在词典里找到；动态 key 会报错。测试渲染不套 `I18nProvider` 时默认为英文，原测试断言不变。

## 测试

- 新增/修改组件后运行相关测试；绝大多数渲染测试直接 `renderToStaticMarkup` 组件，未包 provider 时 `useT()` 返回英文。
- 想验证中文：套 `<I18nProvider locale="zh-CN">`，或在组件测试里设置；不要在测试中依赖默认 `zh-CN`（`NODE_ENV=test` 默认 `en`）。
- 英文输出需与上游改动前一致。
