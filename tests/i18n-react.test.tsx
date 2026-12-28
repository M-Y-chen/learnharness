/**
 * React i18n bindings: provider locale reaches hooks during SSR, the default
 * (no provider) stays English for existing tests, inline React nodes can be
 * interpolated, and the settings language switch renders its two choices.
 */
import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider, createTranslate, useLocale, useT } from "../lib/i18n/react.tsx";

function Probe() {
	const t = useT();
	const locale = useLocale();
	return (
		<div data-locale={locale}>
			<span data-testid="cancel">{t("Cancel")}</span>
			<span data-testid="greeting">{t("LearnHarness 非官方二创版 {version} is ready", { version: "1.2.3" })}</span>
			<span data-testid="rich">{t("Press {key} to send", { key: <kbd>Enter</kbd> })}</span>
		</div>
	);
}

describe("i18n React bindings", () => {
	it("defaults to English without a provider (existing tests stay English)", () => {
		const html = renderToStaticMarkup(<Probe />);
		assert.ok(html.includes('data-locale="en"'));
		assert.ok(html.includes(">Cancel<"));
		assert.ok(html.includes("LearnHarness 非官方二创版 1.2.3 is ready"));
	});

	it("SSR renders Simplified Chinese inside an I18nProvider", () => {
		const html = renderToStaticMarkup(
			<I18nProvider locale="zh-CN">
				<Probe />
			</I18nProvider>,
		);
		assert.ok(html.includes('data-locale="zh-CN"'));
		assert.ok(html.includes(">取消<"));
		assert.ok(html.includes("LearnHarness 非官方二创版 1.2.3 已就绪"));
	});

	it("interpolates React nodes in Chinese and English", () => {
		const zh = renderToStaticMarkup(
			<I18nProvider locale="zh-CN">
				<Probe />
			</I18nProvider>,
		);
		assert.match(zh, /<span data-testid="rich">按 <kbd>Enter<\/kbd> 发送<\/span>/);
		const en = renderToStaticMarkup(<Probe />);
		assert.match(en, /<span data-testid="rich">Press <kbd>Enter<\/kbd> to send<\/span>/);
	});

	it("createTranslate returns English identities and Chinese strings", () => {
		const en = createTranslate("en");
		assert.equal(en("Cancel"), "Cancel");
		const zh = createTranslate("zh-CN");
		assert.equal(zh("Cancel"), "取消");
		assert.equal(zh("Delete {name}?", { name: "X" }), "删除 X？");
	});
});
