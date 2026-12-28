# Documentation

> **轻学 Qingxue（`zh-CN` 分支）**：本目录大部分是上游 LearnHarness 的使用/开发文档，保留作事实性参考（其中出现的 LearnHarness 是上游名称与署名）。品牌、安装包、共存与中文化说明见 [轻学 Qingxue 说明](localization.md)。

## User guides

- [Getting started](getting-started.md) — connections, models, sessions, dictation, files, and notes imports.
- [Keyboard shortcuts](keyboard.md) — defaults, rebinding, and navigation.
- [Claude Code](claude-code.md) — use an installed CLI and troubleshoot its connection.
- [Custom and local models](custom-providers.md) — configure an OpenAI-compatible endpoint.
- [Context, caching, and costs](compaction-accounting.md) — understand the session meters and advanced cache preferences.
- [Learning-data skill](../skills/learnharness/SKILL.md) — a read-only guide and standalone readers for local learning records.
- [轻学 Qingxue 说明（中文优先、本地化与桌面版）](localization.md) — 品牌与共存、Windows 安装包、默认语言、汉化范围、i18n 结构与维护检查（中文）。
- [轻学账号与云同步：创建你自己的 Supabase 项目](account-sync-setup.md) — 可选账号/云同步的配置步骤（中文）。
- [桌面账号与云同步实现说明](account-sync-desktop.md) — 同步范围、E2E API Key Vault、安全边界与测试（中文）。
- [DeepSeek 云端语音识别](deepseek-asr.md) — 可选的云端 ASR 引擎（中文）。

## Development and maintenance

- [Development](development.md) — setup, configuration, safe local work, debugging, and checks.
- [Plugin authoring](plugin-authoring.md) — public API, local installation, and [release packaging and catalog discovery](plugin-authoring.md#get-your-plugin-discovered).
- [Architecture](architecture.md) — runtime flows, storage, and integration boundaries.
- [Prompt composition](../src/agent/prompts/README.md) — source fragments and user overrides.
- [Tool-content recovery](tool-content-recovery.md) — display-only recovery of model-authored escaping defects.
- [Desktop builds and releases](desktop-release.md) — packaging, release gates, and updates.

## Teaching method

[The theory of learning and teaching](teaching-methodology.md) is the owner's theory underlying the teaching method. It is not a runtime specification or evidence of measured learning outcomes.

## History

[Archived design documents](archive/README.md) preserve earlier plans and decisions. They are not current specifications or instructions for development.

## About these docs

These guides follow the repository source. For a particular installed release, use the documentation at its Git tag and its release notes. Archived plans are historical; unmerged proposals are not documented as available features.
