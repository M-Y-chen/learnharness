/**
 * Account & sync UI — review additions: the merge/switch inventory lists
 * review items + saved review settings, the sync summary reports review
 * pulls/pushes/settings, and the privacy copy names the review queue.
 */
import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it as test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "../lib/i18n/react.tsx";
import { AccountContext, initialAccountState, initialSyncState, noopAccountActions, type AccountState } from "../components/account/account-context.tsx";
import { AccountSection } from "../components/account/account-section.tsx";
import type { VaultStatusInfo } from "../lib/account/vault-controller.ts";

const CJK = /[\u3400-\u9fff]/;
const USER = { id: "user-1", email: "learner@example.com", displayName: "Lin" };

function vault(status: VaultStatusInfo["status"]): VaultStatusInfo {
	return {
		status,
		configured: status !== "not_configured",
		hasCloudVault: status !== "not_configured",
		cloudClientUpdatedAt: "2026-12-27T10:00:00.000Z",
		saltChanged: false,
		localKeyCount: 2,
	};
}

function baseState(partial: Partial<AccountState>): AccountState {
	return {
		...initialAccountState(),
		ready: true,
		config: { configured: true, keyKind: "publishable", reason: "ok" },
		storageKind: "safeStorage",
		boundUserId: USER.id,
		local: { chats: 3, graphFiles: 2, hasSettings: true, hasSecrets: false, reviewItems: 7, hasReviewSettings: true },
		sync: initialSyncState(),
		vault: vault("unlocked"),
		...partial,
	};
}

function renderState(state: AccountState, locale: "en" | "zh-CN" = "en"): string {
	return renderToStaticMarkup(
		<I18nProvider locale={locale}>
			<AccountContext.Provider value={{ state, actions: noopAccountActions({}) }}>
				<AccountSection />
			</AccountContext.Provider>
		</I18nProvider>,
	);
}

function textOf(html: string): string {
	return html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
}

describe("account merge / switch inventory includes review data", () => {
	test("merge-local lists review items + saved review settings in both locales", () => {
		const state = baseState({ user: USER, boundUserId: null, vault: null, pendingChoice: { kind: "merge-local", user: USER, local: { chats: 3, graphFiles: 2, hasSettings: true, hasSecrets: false, reviewItems: 7, hasReviewSettings: true } } });
		const en = renderState(state);
		const enText = textOf(en);
		assert.ok(en.includes('data-testid="account-local-review-items"'));
		assert.ok(en.includes('data-testid="account-local-review-settings"'));
		assert.ok(enText.includes("Review items: 7"), "review item count is visible before merging");
		assert.ok(enText.includes("Saved review settings"), "saved review settings are visible before merging");
		assert.ok(!CJK.test(enText), "English mode must not contain Chinese");
		const zh = textOf(renderState(state, "zh-CN"));
		assert.ok(zh.includes("复习条目：7"));
		assert.ok(zh.includes("已保存的复习与出题设置"));
	});

	test("an unreadable review file is called out and promised untouched", () => {
		const state = baseState({ user: USER, boundUserId: null, vault: null, pendingChoice: { kind: "merge-local", user: USER, local: { chats: 0, graphFiles: 0, hasSettings: false, hasSecrets: false, reviewItems: 0, hasReviewSettings: false, reviewUnreadable: true } } });
		const enText = textOf(renderState(state));
		assert.ok(enText.includes("Review data on this device could not be read. It is kept untouched and will not be merged."));
		const zh = renderState(state, "zh-CN");
		assert.ok(zh.includes('data-testid="account-local-review-unreadable"'));
		assert.ok(textOf(zh).includes("本机的复习数据无法读取"));
	});

	test("switch-account and clear copy name review data explicitly", () => {
		const switching = baseState({ user: USER, boundUserId: "old-user", vault: null, pendingChoice: { kind: "switch-account", user: USER, local: { chats: 1, graphFiles: 1, hasSettings: true, hasSecrets: false, reviewItems: 4, hasReviewSettings: true }, boundEmail: "old@example.com" } });
		const enText = textOf(renderState(switching));
		assert.ok(enText.includes("review items, review settings and sync state"), "switch warning names the review data that will be cleared");
		assert.ok(enText.includes("never be uploaded to the new account"), "the old-data promise is preserved");
		assert.ok(!CJK.test(enText));
		const zhText = textOf(renderState(switching, "zh-CN"));
		assert.ok(zhText.includes("复习条目、复习设置与同步状态"));
		assert.ok(zhText.includes("绝不会被上传到新账号"));

		const merge = baseState({ user: USER, boundUserId: null, vault: null, pendingChoice: { kind: "merge-local", user: USER, local: { chats: 3, graphFiles: 2, hasSettings: true, hasSecrets: false, reviewItems: 4, hasReviewSettings: true } } });
		const mergeEn = textOf(renderState(merge));
		assert.ok(mergeEn.includes("review items and review settings before pulling the cloud copy"));
		const mergeZh = textOf(renderState(merge, "zh-CN"));
		assert.ok(mergeZh.includes("复习条目与复习设置"));
	});
});

describe("account sync summary reports review activity", () => {
	const lastResult = {
		chatsPulled: 2,
		chatsPushed: 1,
		graphPulled: 1,
		graphPushed: 0,
		conversationsPushed: 0,
		reviewItemsPulled: 3,
		reviewItemsPushed: 1,
		reviewSettingsPulled: true,
		conflicts: 0,
	};

	test("review pulls/pushes/settings get their own lines next to the original summary", () => {
		const state = baseState({ user: USER, sync: { ...initialSyncState(), status: "success", lastSyncedAt: "2026-12-27T10:05:00.000Z", lastResult } });
		const en = renderState(state);
		const enText = textOf(en);
		assert.ok(enText.includes("Last sync: 2 sessions pulled, 1 pushed, 1 graph files pulled, 0 conversations uploaded."), "existing summary line stays unchanged");
		assert.ok(enText.includes("Review items: 3 pulled, 1 pushed."));
		assert.ok(enText.includes("Review settings updated from the cloud."));
		assert.ok(en.includes('data-testid="account-sync-result-review"'));
		assert.ok(en.includes('data-testid="account-sync-result-review-settings"'));
		assert.ok(!CJK.test(enText));
		const zhText = textOf(renderState(state, "zh-CN"));
		assert.ok(zhText.includes("复习条目：拉取 3 条，推送 1 条。"));
		assert.ok(zhText.includes("已从云端更新复习与出题设置。"));
	});

	test("without review activity the original summary is shown alone", () => {
		const state = baseState({
			user: USER,
			sync: { ...initialSyncState(), status: "success", lastResult: { ...lastResult, reviewItemsPulled: 0, reviewItemsPushed: 0, reviewSettingsPulled: false } },
		});
		const en = renderState(state);
		assert.ok(en.includes("Last sync: 2 sessions pulled"));
		assert.equal(en.includes('data-testid="account-sync-result-review"'), false);
		assert.equal(en.includes("Review items:"), false);
	});

	test("a review-only sync still reports its result", () => {
		const state = baseState({
			user: USER,
			sync: { ...initialSyncState(), status: "success", lastResult: { ...lastResult, chatsPulled: 0, chatsPushed: 0, graphPulled: 0, graphPushed: 0, conversationsPushed: 0, reviewItemsPulled: 5, reviewItemsPushed: 0, reviewSettingsPulled: true } },
		});
		const enText = textOf(renderState(state));
		assert.ok(enText.includes("Review items: 5 pulled, 0 pushed."));
		assert.ok(enText.includes("Review settings updated from the cloud."));
		assert.equal(enText.includes("Last sync: 0 sessions pulled"), false, "no zero-filled legacy line when only review data moved");
	});
});

describe("account privacy copy names the review queue", () => {
	test("Synced / What leaves this device mention review queue + quiz settings", () => {
		const state = baseState({ user: USER });
		const enText = textOf(renderState(state));
		assert.ok(enText.includes("the review queue with quiz defaults and per-knowledge-point overrides"));
		assert.ok(enText.includes("the review queue (knowledge points, FSRS state, review history, quiz/review defaults and per-knowledge-point overrides)"));
		assert.ok(enText.includes("device-only reminder marks"), "local reminder marks are called out as never uploaded");
		const zhText = textOf(renderState(state, "zh-CN"));
		assert.ok(zhText.includes("复习队列与出题默认、知识点单独覆盖"));
		assert.ok(zhText.includes("复习队列（知识点、FSRS 状态、复习历史、出题与复习默认、知识点单独覆盖）"));
		assert.ok(zhText.includes("仅本机的提醒记录"));
	});
});
