# Documentation

> **LearnHarness 非官方二创版（`zh-CN` 分支）**：本二创版恢复上游 LearnHarness 的名称与螺旋图标（叠加「非官方」角标），显示名为 `LearnHarness 非官方二创版`；基于 Amos Blomqvist 的 LearnHarness（AGPL-3.0），**非官方、不受上游项目背书**。本目录大部分是上游 LearnHarness 的使用/开发文档，保留作事实性参考（其中出现的 LearnHarness 是上游名称与署名，不代表官方版；二创版新增/改写的说明见下方中文文档）。品牌、安装包、共存与中文化说明见 [LearnHarness 非官方二创版说明](localization.md)。

## User guides

- [Getting started](getting-started.md) — connections, models, sessions, dictation, files, and notes imports.
- [Keyboard shortcuts](keyboard.md) — defaults, rebinding, and navigation.
- [Claude Code](claude-code.md) — use an installed CLI and troubleshoot its connection.
- [Custom and local models](custom-providers.md) — configure an OpenAI-compatible endpoint.
- [免费体验模型（发布者代理）](free-tier.md) — 默认限免模型、设备/IP/全局每日限额、隐私边界、部署与验证（中文）。
- [Context, caching, and costs](compaction-accounting.md) — understand the session meters and advanced cache preferences.
- [Learning-data skill](../skills/learnharness/SKILL.md) — a read-only guide and standalone readers for local learning records.
- [LearnHarness 非官方二创版说明（中文优先、本地化与桌面版）](localization.md) — 品牌与共存、Windows 安装包、默认语言、汉化范围、i18n 结构与维护检查（中文）。
- [账号云同步：创建你自己的 Supabase 项目](account-sync-setup.md) — 可选账号/云同步的配置步骤（中文）。
- [桌面账号与云同步实现说明](account-sync-desktop.md) — 同步范围、E2E API Key Vault、安全边界与测试（中文）。
- [出题设置与 FSRS-6 复习提醒](review-and-quiz.md) — 桌面/Web 的题量与难度设置、FSRS-6 复习队列与自评、日历与提醒、`.ics` 导出、同步集合、验证结果与限制（中文）。
- [DeepSeek 云端语音识别](deepseek-asr.md) — 可选的云端 ASR 引擎（英文，二创版新增）。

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
