/**
 * Account & sync UI — SSR snapshots of every account state (English + zh-CN;
 * English output must never contain Chinese), cloud-conversation list/reader,
 * form validation copy, and one client interaction (register tab + validation
 * + signIn call) over linkedom. All network/Electron actions are injected.
 */
import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { parseHTML } from "linkedom";
import { I18nProvider, createTranslate } from "../lib/i18n/react.tsx";
import { AccountContext, initialAccountState, initialSyncState, noopAccountActions, type AccountActions, type AccountState } from "../components/account/account-context.tsx";
import { AccountSection } from "../components/account/account-section.tsx";
import { CloudConversationReader, CloudConversations } from "../components/account/cloud-conversations.tsx";
import { accountErrorText } from "../components/account/account-copy.ts";
import { accountFormErrorText, validateNewPassphrase, validateSignIn, validateSignUp, validateUnlockPassphrase } from "../components/account/account-validation.ts";
import type { VaultStatusInfo } from "../lib/account/vault-controller.ts";
import type { CanonicalConversation, CloudConversationEntry } from "../lib/account/types.ts";

const CJK = /[\u3400-\u9fff]/;
const USER = { id: "user-1", email: "learner@example.com", displayName: "Lin" };
const LOCAL = { chats: 3, graphFiles: 2, hasSettings: true, hasSecrets: true, reviewItems: 0, hasReviewSettings: false, boundUserId: USER.id, boundEmail: USER.email };

function baseState(partial: Partial<AccountState> = {}): AccountState {
	return {
		...initialAccountState(),
		ready: true,
		config: { configured: true, keyKind: "publishable", reason: "ok" },
		storageKind: "safeStorage",
		boundUserId: USER.id,
		local: LOCAL,
		sync: initialSyncState(),
		vault: vault("unlocked"),
		...partial,
	};
}

function vault(status: VaultStatusInfo["status"], overrides: Partial<VaultStatusInfo> = {}): VaultStatusInfo {
	return {
		status,
		configured: status !== "not_configured",
		hasCloudVault: status !== "not_configured",
		cloudClientUpdatedAt: "2026-12-27T10:00:00.000Z",
		saltChanged: false,
		localKeyCount: 2,
		...overrides,
	};
}

function signedIn(partial: Partial<AccountState> = {}): AccountState {
	return baseState({ ...partial, user: USER, local: LOCAL });
}

function renderState(state: AccountState, locale: "en" | "zh-CN" = "en", actions: Partial<AccountActions> = {}): string {
	return renderToStaticMarkup(
		<I18nProvider locale={locale}>
			<AccountContext.Provider value={{ state, actions: noopAccountActions(actions) }}>
				<AccountSection />
			</AccountContext.Provider>
		</I18nProvider>,
	);
}

function assertNoChinese(html: string, label: string): void {
	const match = CJK.exec(html);
	assert.equal(match, null, `${label}: English mode must not contain Chinese characters (found ${match?.[0]})`);
}

const conversation = (platform: "desktop" | "android", id: string, title: string): CanonicalConversation => ({
	schemaVersion: 1,
	id: `${platform}:${id}`,
	sourcePlatform: platform,
	sourceSessionId: id,
	title,
	mode: platform === "desktop" ? "learn" : "practice",
	createdAt: "2026-12-27T09:00:00.000Z",
	updatedAt: "2026-12-27T10:05:00.000Z",
	messages: [
		{ id: "u1", role: "user", createdAt: "2026-12-27T09:01:00.000Z", markdown: "What is a derivative?" },
		{ id: "a1", role: "assistant", createdAt: "2026-12-27T09:02:00.000Z", markdown: "### Teacher\n\nA rate of change." },
	],
});

const ENTRIES: CloudConversationEntry[] = [
	{ conversation: conversation("desktop", "c1", "Derivatives lesson"), recordId: "desktop:c1", clientUpdatedAt: "2026-12-27T10:05:00.000Z" },
	{ conversation: conversation("android", "s1", "Phone practice"), recordId: "android:s1", clientUpdatedAt: "2026-12-27T10:04:00.000Z" },
];

describe("AccountSection — unsigned states", () => {
	it("shows a loading state before boot completes", () => {
		const state = { ...initialAccountState(), ready: false };
		const en = renderState(state);
		assert.ok(en.includes('data-testid="account-loading"'));
		assert.match(en, /Loading account/);
		assertNoChinese(en, "loading en");
		const zh = renderState(state, "zh-CN");
		assert.match(zh, /正在加载账号/);
	});

	it("explains an unconfigured build without blocking local features", () => {
		const state: AccountState = { ...baseState(), config: { configured: false, keyKind: "none", reason: "missing_url" } };
		const en = renderState(state);
		assert.ok(en.includes('data-testid="account-not-configured"'));
		assert.match(en, /Account service is not configured in this build\./);
		assert.match(en, /NEXT_PUBLIC_SUPABASE_URL/);
		assert.match(en, /never a service_role key/);
		assertNoChinese(en, "not configured en");
		const zh = renderState(state, "zh-CN");
		assert.match(zh, /此版本未配置账号服务/);
	});

	it("renders the sign-in form with clear errors and notices; English mode is Chinese-free", () => {
	const state = baseState({ user: null, boundUserId: null, local: { chats: 0, graphFiles: 0, hasSettings: false, hasSecrets: false, reviewItems: 0, hasReviewSettings: false }, vault: null, authError: "invalid_credentials" });
		const en = renderState(state);
		assert.ok(en.includes('data-testid="account-signed-out"'));
		assert.match(en, /Sign in to sync sessions/);
		assert.match(en, /data-testid="account-tab-signin"/);
		assert.match(en, /data-testid="account-tab-signup"/);
		assert.match(en, /data-testid="account-email"/);
		assert.match(en, /data-testid="account-password"/);
		assert.ok(!en.includes('data-testid="account-nickname"'), "nickname only appears in register mode");
		assert.ok(en.includes('data-testid="account-auth-error"'));
		assert.match(en, /Incorrect email or password\./);
		assert.match(en, /Supabase Auth/);
		assertNoChinese(en, "signed out en");

		const zh = renderState({ ...state, authError: null }, "zh-CN");
		assert.match(zh, /登录后可在电脑与手机之间同步/);
		assert.match(zh, /data-testid="account-email"/);
		assert.match(zh, /邮箱/);
		assert.match(zh, /密码/);
		assert.ok(CJK.test(zh));
	});

	it("shows confirmation-required and session-expired notices", () => {
	const base = baseState({ user: null, boundUserId: null, local: { chats: 0, graphFiles: 0, hasSettings: false, hasSecrets: false, reviewItems: 0, hasReviewSettings: false }, vault: null });
		const confirm = renderState({ ...base, authNotice: "confirmation_required" });
		assert.ok(confirm.includes('data-testid="account-confirmation-notice"'));
		assert.match(confirm, /Check your email to confirm your account/);
		assertNoChinese(confirm, "confirmation en");
		const expired = renderState({ ...base, authNotice: "session_expired" });
		assert.ok(expired.includes('data-testid="account-session-expired"'));
		assert.match(expired, /Your session has expired\. Please sign in again\./);
	});
});

describe("AccountSection — first login merge / account switch confirmation", () => {
	it("merge-local: shows the local inventory and recommends merging; clear and cancel are available", () => {
		const state = baseState({ user: USER, boundUserId: null, vault: null, pendingChoice: { kind: "merge-local", user: USER, local: LOCAL } });
		const en = renderState(state);
		assert.ok(en.includes('data-testid="account-pending-choice"'));
		assert.match(en, /Merge this device&#x27;s data into your account\?/);
		assert.match(en, /Sessions: 3/);
		assert.match(en, /Graph files: 2/);
		assert.match(en, /Saved settings/);
		assert.match(en, /API keys on this device/);
		assert.ok(en.includes('data-testid="account-choice-merge"'));
		assert.ok(en.includes('data-testid="account-choice-clear"'));
		assert.ok(en.includes('data-testid="account-choice-cancel"'));
		assert.match(en, /recommended choice/);
		assert.match(en, /Clearing deletes this device/);
		assertNoChinese(en, "merge choice en");

		const zh = renderState(state, "zh-CN");
		assert.match(zh, /要把这台设备上的数据合并到你的账号吗/);
		assert.match(zh, /合并本机数据/);
		assert.match(zh, /清除本机数据，仅使用云端副本/);
	});

	it("switch-account: names the old account, explains the wipe and promises the old data is never uploaded", () => {
		const state = baseState({ user: USER, boundUserId: "old-user", local: { ...LOCAL, boundUserId: "old-user", boundEmail: "old@example.com" }, vault: null, pendingChoice: { kind: "switch-account", user: USER, local: LOCAL, boundEmail: "old@example.com" } });
		const en = renderState(state);
		assert.match(en, /This device already holds another account&#x27;s local data/);
		assert.match(en, /belongs to old@example\.com/);
		assert.match(en, /never be uploaded to the new account/);
		assert.ok(en.includes('data-testid="account-choice-confirm"'));
		assert.ok(en.includes('data-testid="account-choice-clear"') === false, "switch has only the destructive confirm + cancel");
		assert.match(en, /Clear local data and continue/);
		assertNoChinese(en, "switch choice en");
		const zh = renderState(state, "zh-CN");
		assert.match(zh, /已经保存着另一个账号的本机数据|还保存着另一个账号的本机数据/);
		assert.match(zh, /绝不会被上传到新账号/);
	});
});

describe("AccountSection — signed in", () => {
	it("shows profile, sync status, vault status, cloud entry, privacy notes and sign out", () => {
		const state = signedIn({ sync: { ...initialSyncState(), status: "success", lastSyncedAt: "2026-12-27T10:05:00.000Z", lastResult: { chatsPulled: 2, chatsPushed: 1, graphPulled: 1, graphPushed: 0, conversationsPushed: 2, reviewItemsPushed: 0, reviewItemsPulled: 0, reviewSettingsPulled: false, conflicts: 0 } } });
		const en = renderState(state);
		assert.ok(en.includes('data-testid="account-profile"'));
		assert.match(en, /Lin/);
		assert.match(en, /learner@example\.com/);
		assert.ok(en.includes('data-testid="account-sync-now"'));
		assert.match(en, /data-testid="account-sync-status" data-status="success"/);
		assert.match(en, /Synced/);
		assert.match(en, /Last synced: 2026-12-27/);
		assert.match(en, /Last sync: 2 sessions pulled, 1 pushed, 1 graph files pulled, 2 conversations uploaded\./);
		assert.ok(en.includes('data-testid="account-vault-status" data-vault-status="unlocked"'));
		assert.match(en, /Unlocked/);
		assert.match(en, /2 API keys on this device/);
		assert.ok(en.includes('data-testid="account-open-conversations"'));
		assert.match(en, /Cloud conversations/);
		assert.ok(en.includes('data-testid="account-security-note"'));
		assert.ok(en.includes('data-testid="account-storage-note"'));
		assert.match(en, /safeStorage/);
		assert.ok(en.includes('data-testid="account-sign-out"'));
		assert.match(en, /Sign out/);
		assert.ok(en.includes('data-testid="account-save-nickname"'));
		assertNoChinese(en, "signed in en");

		const zh = renderState(state, "zh-CN");
		assert.match(zh, /已同步/);
		assert.match(zh, /立即同步/);
		assert.match(zh, /API Key 正以端到端加密方式同步/);
		assert.match(zh, /云端会话/);
		assert.match(zh, /退出登录/);
	});

	it("vault statuses: not set (set form), locked (unlock form), salt changed, unsupported and errors", () => {
		const notSet = renderState(signedIn({ vault: vault("not_configured", { configured: false, hasCloudVault: false }) }));
		assert.match(notSet, /API keys are not synced yet/);
		assert.ok(notSet.includes('data-testid="account-vault-set-form"'));
		assert.match(notSet, /Set sync passphrase/);
		assert.match(notSet, /New sync passphrase/);
		assert.ok(notSet.includes('data-testid="account-vault-confirm"'));
		assert.match(notSet, /cannot be recovered if forgotten/);
		assertNoChinese(notSet, "vault not set en");

		const locked = renderState(signedIn({ vault: vault("locked", { saltChanged: true }) }));
		assert.match(locked, /end-to-end encrypted and currently locked/);
		assert.ok(locked.includes('data-testid="account-vault-unlock-form"'));
		assert.match(locked, /Forgot passphrase\? Reset/);
		assert.ok(locked.includes('data-testid="account-vault-salt-changed"'));
		assert.match(locked, /The sync passphrase was changed on another device/);
		assert.match(locked, /Conversations, settings and the knowledge graph still sync normally/);
		assertNoChinese(locked, "vault locked en");

		const unsupported = renderState(signedIn({ vault: vault("unsupported", { problem: "unsupported" }) }));
		assert.ok(unsupported.includes('data-testid="account-vault-unsupported"'));
		assert.match(unsupported, /newer format this version cannot read/);
		assert.ok(!unsupported.includes('data-testid="account-vault-unlock-form"'));
		assert.ok(!unsupported.includes('data-testid="account-vault-set-form"'));
		assertNoChinese(unsupported, "vault unsupported en");

		const wrong = renderState(signedIn({ vault: vault("locked"), vaultError: "vault_wrong_passphrase" }));
		assert.ok(wrong.includes('data-testid="account-vault-error"'));
		assert.match(wrong, /Incorrect sync passphrase\. Your local keys and other data were not changed\./);
	});

	it("sync failure/offline and applied-settings/reload notices are surfaced clearly", () => {
		const offline = renderState(signedIn({ sync: { ...initialSyncState(), status: "offline", errorCode: "network" } }));
		assert.ok(offline.includes('data-testid="account-sync-error"'));
		assert.match(offline, /Cannot reach the account service/);
		assert.match(offline, /data-testid="account-sync-status" data-status="offline"/);
		assertNoChinese(offline, "offline en");

		const failed = renderState(signedIn({ sync: { ...initialSyncState(), status: "error", errorCode: "isolated_account" } }));
		assert.match(failed, /This device holds local data from another account/);
		assert.ok(failed.includes('data-testid="account-sync-retry"'));

		const applied = renderState(signedIn({ sync: { ...initialSyncState(), status: "success", appliedSettings: true }, reloadRecommended: true }));
		assert.ok(applied.includes('data-testid="account-settings-applied"'));
		assert.match(applied, /Cloud settings were applied\. Reload the app/);
		assert.ok(applied.includes('data-testid="account-reload"'));
		assert.ok(applied.includes('data-testid="account-reload-recommended"'));
		assert.ok(applied.includes('data-testid="account-reload-after-switch"'));
		assertNoChinese(applied, "notices en");

		const pending = renderState(signedIn({ sync: { ...initialSyncState(), status: "syncing", pending: true } }));
		assert.match(pending, /Another sync is queued/);
		assert.match(pending, /data-testid="account-sync-status" data-status="syncing"/);

		const conflicted = renderState(signedIn({ sync: { ...initialSyncState(), status: "success", lastResult: { chatsPulled: 0, chatsPushed: 0, graphPulled: 0, graphPushed: 0, conversationsPushed: 0, reviewItemsPushed: 0, reviewItemsPulled: 0, reviewSettingsPulled: false, conflicts: 2 } } }));
		assert.ok(conflicted.includes('data-testid="account-sync-conflicts"'));
		assert.match(conflicted, /Some records could not be applied in this pass/);
		assertNoChinese(conflicted, "conflicts en");
		const conflictedZh = renderState(signedIn({ sync: { ...initialSyncState(), status: "success", lastResult: { chatsPulled: 0, chatsPushed: 0, graphPulled: 0, graphPushed: 0, conversationsPushed: 0, reviewItemsPushed: 0, reviewItemsPulled: 0, reviewSettingsPulled: false, conflicts: 1 } } }), "zh-CN");
		assert.match(conflictedZh, /本次同步有部分记录未能应用/);
	});

	it("profile status, localStorage/memory storage notes and persist warning", () => {
		const saved = renderState(signedIn({ profileSaved: true }));
		assert.ok(saved.includes('data-testid="account-profile-saved"'));
		assert.match(saved, /Nickname saved\./);

		const error = signedIn({ profileError: "profile_update_failed" });
		assert.match(renderState(error), /Could not update the nickname/);

		const browser = renderState(signedIn({ storageKind: "localStorage", persistFailed: true }));
		assert.match(browser, /Browser mode: the sign-in session is kept in this browser&#x27;s localStorage/);
		assert.match(browser, /that server could observe the sync passphrase and API keys/);
		assert.ok(browser.includes('data-testid="account-persist-warning"'));
		assertNoChinese(browser, "localStorage note en");

		const memory = renderState(signedIn({ storageKind: "memory" }));
		assert.match(memory, /Session tokens are kept in memory only for this tab\./);
	});
});

describe("Cloud conversations", () => {
	function renderReadOnly(node: React.ReactNode, state: AccountState, locale: "en" | "zh-CN" = "en"): string {
		return renderToStaticMarkup(
			<I18nProvider locale={locale}>
				<AccountContext.Provider value={{ state, actions: noopAccountActions() }}>{node}</AccountContext.Provider>
			</I18nProvider>,
		);
	}

	it("lists desktop and phone conversations with source badges and counts", () => {
		const state = signedIn({ cloudConversations: ENTRIES });
		const en = renderReadOnly(<CloudConversations onBack={() => {}} />, state);
		assert.ok(en.includes('data-testid="cloud-conversations"'));
		assert.ok(en.includes('data-testid="cloud-conversation-list"'));
		assert.match(en, /Derivatives lesson/);
		assert.match(en, /Phone practice/);
		assert.match(en, /Computer/);
		assert.match(en, /Phone/);
		assert.match(en, /Learning session/);
		assert.match(en, /Practice session/);
		assert.match(en, /2 messages/);
		assert.match(en, /Read-only copies of sessions/);
		assert.ok(en.includes('data-testid="cloud-conversation-0"'));
		assert.ok(en.includes('data-testid="cloud-conversation-1"'));
		assertNoChinese(en, "cloud list en");

		const zh = renderReadOnly(<CloudConversations onBack={() => {}} />, state, "zh-CN");
		assert.match(zh, /云端会话/);
		assert.match(zh, /电脑/);
		assert.match(zh, /手机/);
		assert.match(zh, /只读副本/);
	});

	it("empty, not-loaded, loading and error states are distinct", () => {
		const empty = renderReadOnly(<CloudConversations onBack={() => {}} />, signedIn({ cloudConversations: [] }));
		assert.ok(empty.includes('data-testid="cloud-conversations-empty"'));
		assert.match(empty, /No conversations in the cloud yet/);
		assertNoChinese(empty, "cloud empty en");

		const notLoaded = renderReadOnly(<CloudConversations onBack={() => {}} />, signedIn({ cloudConversations: null }));
		assert.match(notLoaded, /Cloud conversations have not been loaded yet\./);

		const loading = renderReadOnly(<CloudConversations onBack={() => {}} />, signedIn({ cloudConversations: null, cloudBusy: true }));
		assert.ok(loading.includes('data-testid="cloud-conversations-loading"'));
		assert.match(loading, /Loading cloud conversations/);

		const failed = renderReadOnly(<CloudConversations onBack={() => {}} />, signedIn({ cloudConversations: [], cloudError: "network" }));
		assert.ok(failed.includes('data-testid="cloud-conversations-error"'));
		assert.match(failed, /Cannot reach the account service/);
		assert.match(failed, /Retry/);
	});

	it("reader shows title, source, mode, read-only note, role labels and Markdown bodies (no raw HTML)", () => {
		const entry = ENTRIES[1]!;
		const stub = (markdown: string) => React.createElement("div", { "data-md": markdown }, markdown);
		const en = renderReadOnly(<CloudConversationReader entry={entry} onBack={() => {}} renderMarkdown={stub} />, signedIn());
		assert.ok(en.includes('data-testid="cloud-conversation-reader"'));
		assert.match(en, /Phone practice/);
		assert.match(en, /Phone/);
		assert.match(en, /Practice session/);
		assert.match(en, /Read-only cloud copy · 2 messages/);
		assert.match(en, /You/);
		assert.match(en, /Tutor/);
		assert.match(en, /What is a derivative\?/);
		assert.match(en, /A rate of change\./);
		assert.match(en, /Back to list/);
		assertNoChinese(en, "reader en");

		const zh = renderReadOnly(<CloudConversationReader entry={entry} onBack={() => {}} renderMarkdown={stub} />, signedIn(), "zh-CN");
		assert.match(zh, /只读云端副本 · 2 条消息/);
		assert.match(zh, /导师/);
		assert.match(zh, /返回列表/);

		const emptyEntry: CloudConversationEntry = { ...entry, conversation: { ...entry.conversation, messages: [] } };
		const empty = renderReadOnly(<CloudConversationReader entry={emptyEntry} onBack={() => {}} renderMarkdown={stub} />, signedIn());
		assert.match(empty, /This conversation has no readable messages yet\./);
	});
});

describe("validation + error copy (English/Chinese)", () => {
	it("validates credentials, nicknames and sync passphrases", () => {
		assert.equal(validateSignIn("bad", "123456"), "invalid_email");
		assert.equal(validateSignIn("a@example.com", "12345"), "password_too_short");
		assert.equal(validateSignIn(" a@example.com ", "123456"), null);
		assert.equal(validateSignUp("a@example.com", "123456", "   "), "nickname_required");
		assert.equal(validateSignUp("a@example.com", "123456", "x".repeat(61)), "nickname_too_long");
		assert.equal(validateSignUp("a@example.com", "123456", "Lin"), null);
		assert.equal(validateUnlockPassphrase(""), "passphrase_required");
		assert.equal(validateUnlockPassphrase("x"), null, "unlock accepts legacy short passphrases");
		assert.equal(validateNewPassphrase("short", "short", { reset: false, acknowledged: false }), "passphrase_too_short");
		assert.equal(validateNewPassphrase("long enough", "different", { reset: false, acknowledged: false }), "passphrase_mismatch");
		assert.equal(validateNewPassphrase("long enough", "long enough", { reset: true, acknowledged: false }), "reset_ack_required");
		assert.equal(validateNewPassphrase("long enough", "long enough", { reset: true, acknowledged: true }), null);
		assert.equal(validateNewPassphrase("long enough", "long enough", { reset: false, acknowledged: false }), null);
	});

	it("form error copy is bilingual", () => {
		const en = createTranslate("en");
		const zh = createTranslate("zh-CN");
		for (const code of ["invalid_email", "password_too_short", "nickname_required", "nickname_too_long", "passphrase_required", "passphrase_too_short", "passphrase_mismatch", "reset_ack_required"] as const) {
			const english = accountFormErrorText(en, code);
			const chinese = accountFormErrorText(zh, code);
			assert.ok(english.length > 0);
			assert.ok(!CJK.test(english), `${code} English copy must be Chinese-free`);
			assert.ok(CJK.test(chinese), `${code} zh copy must be Chinese`);
		}
	});

	it("every account error code has clear bilingual copy", () => {
		const en = createTranslate("en");
		const zh = createTranslate("zh-CN");
		const codes = ["not_configured", "network", "rate_limited", "server_error", "request_failed", "sync_failed", "local_io", "local_conflict", "isolated_account", "not_bound", "invalid_credentials", "email_not_confirmed", "email_already_registered", "weak_password", "invalid_email", "signup_disabled", "email_rate_limited", "session_expired", "not_authenticated", "auth_failed", "profile_update_failed", "vault_missing", "vault_wrong_passphrase", "vault_unsupported", "vault_corrupt", "vault_no_local_keys", "vault_cloud_rejected", "vault_already_exists", "vault_salt_changed", "vault_not_configured", "vault_weak_passphrase", "unknown"];
		for (const code of codes) {
			const english = accountErrorText(en, code);
			const chinese = accountErrorText(zh, code);
			assert.ok(english.length > 0 && chinese.length > 0, code);
			assert.ok(!CJK.test(english), `${code}: English error copy must not contain Chinese`);
			assert.ok(CJK.test(chinese), `${code}: zh-CN error copy must be Chinese`);
		}
		const fallback = accountErrorText(en, "some_future_code");
		assert.match(fallback, /Something went wrong/);
	});
});

describe("client interaction (linkedom)", () => {
	let restore: (() => void) | undefined;
	let root: Root | undefined;
	afterEach(() => {
		try { act(() => root?.unmount()); } catch { /* ignore */ }
		root = undefined;
		restore?.();
		restore = undefined;
	});

	function mount(state: AccountState, actions: Partial<AccountActions>): { document: Document; click: (testid: string) => Promise<void>; submitForm: () => Promise<void> } {
		const dom = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
		const globals = { React, window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true };
		const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
		Object.assign(globalThis, globals);
		restore = () => {
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		};
		root = createRoot(dom.document.querySelector("#root")!);
		act(() => {
			root!.render(
				<I18nProvider locale="en">
					<AccountContext.Provider value={{ state, actions: noopAccountActions(actions) }}>
						<AccountSection />
					</AccountContext.Provider>
				</I18nProvider>,
			);
		});
		const find = (testid: string): HTMLElement => {
			const element = dom.document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
			assert.ok(element, `missing ${testid}`);
			return element;
		};
		return {
			document: dom.document as unknown as Document,
			async click(testid) {
				await act(async () => { find(testid).click(); });
			},
			async submitForm() {
				// linkedom does not implement implicit form submission from a
				// submit-button click; dispatch the submit event React listens for.
				const form = find("account-form");
				await act(async () => {
					form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
				});
			},
		};
	}

	it("switches to the register form, validates the empty form and clears the error on tab switch", async () => {
		let signUpCalls = 0;
		let signInCalls = 0;
	const state = baseState({ user: null, boundUserId: null, local: { chats: 0, graphFiles: 0, hasSettings: false, hasSecrets: false, reviewItems: 0, hasReviewSettings: false }, vault: null });
		const ui = mount(state, {
			signIn: async () => { signInCalls++; },
			signUp: async () => { signUpCalls++; },
		});
		// Default: sign-in form.
		assert.equal(ui.document.querySelector('[data-testid="account-nickname"]'), null);
		await ui.click("account-tab-signup");
		assert.ok(ui.document.querySelector('[data-testid="account-nickname"]'), "register shows the nickname field");
		assert.match(ui.document.body.textContent ?? "", /If “Confirm email” is enabled/);
		// Submitting the empty form surfaces the client-side validation error
		// and never calls the network action.
		await ui.submitForm();
		assert.equal(signUpCalls, 0);
		assert.match(ui.document.querySelector('[data-testid="account-auth-error"]')?.textContent ?? "", /Please enter a valid email address\./);
		assert.equal(signUpCalls, 0);
		// Switching tabs clears the form error and the mode-specific fields.
		await ui.click("account-tab-signin");
		assert.equal(ui.document.querySelector('[data-testid="account-nickname"]'), null);
		assert.equal(ui.document.querySelector('[data-testid="account-auth-error"]'), null);
		assert.equal(signInCalls, 0);
	});

	it("confirmation buttons dispatch the merge / clear / cancel actions", async () => {
		const log: string[] = [];
		const state = baseState({ user: USER, boundUserId: null, vault: null, pendingChoice: { kind: "merge-local", user: USER, local: LOCAL } });
		const ui = mount(state, {
			confirmPendingChoice: async (mode) => { log.push(`confirm:${mode}`); },
			cancelPendingChoice: async () => { log.push("cancel"); },
		});
		await ui.click("account-choice-merge");
		await ui.click("account-choice-clear");
		await ui.click("account-choice-cancel");
		assert.deepEqual(log, ["confirm:merge", "confirm:clear", "cancel"]);
	});
});
