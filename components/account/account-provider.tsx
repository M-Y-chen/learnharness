"use client";

/**
 * Account cloud — provider (runtime owner).
 *
 * Mounted once by SettingsDialogProvider (inside ServerEventsProvider), so the
 * account session, background sync and vault state exist for the whole app:
 * the settings "Account & sync" section, the sidebar account entry and the
 * read-only cloud-conversation reader all share this state.
 *
 * Runtime pieces (created after config resolves from build-time env/embedded
 * public JSON, with /api/account/config as a fallback):
 *   AuthManager (Supabase Auth + safeStorage/localStorage session)
 *   CloudApi (authenticated pull/push with refresh-on-401)
 *   SyncEngine (chats/settings/graph/canonical)
 *   VaultController (E2E API keys, passphrase separate from login)
 *
 * All mutating operations run through one promise queue, so sync metadata
 * writes from the engine and the vault can never interleave. A single-flight
 * guard coalesces automatic sync triggers (45s interval, focus/online, server
 * events, settings saves) while a manual "Sync now" awaits a fresh pass.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AccountContext, initialAccountState, initialSyncState, type AccountActions, type AccountNotice, type AccountState, type PendingChoice } from "./account-context.tsx";
import { supabasePublicConfig, resolveSupabasePublicConfig } from "@/lib/account/config.ts";
import { createLocalApi, type LocalApi } from "@/lib/account/local-client.ts";
import { createMemorySessionStorage, createRendererSessionStorage, type SessionStorage } from "@/lib/account/session-storage.ts";
import { AuthManager } from "@/lib/account/auth-manager.ts";
import { SupabaseTransport } from "@/lib/account/supabase-rest.ts";
import { createCloudApi, type CloudApi } from "@/lib/account/cloud.ts";
import { runSync, type SyncMetaStore } from "@/lib/account/sync-engine.ts";
import { VaultController } from "@/lib/account/vault-controller.ts";
import { AccountError, accountErrorCode, type AccountErrorCode } from "@/lib/account/errors.ts";
import { parseCanonicalConversation } from "@/lib/account/canonical.ts";
import { epochMs } from "@/lib/account/merge.ts";
import { SYNC_COLLECTION, type AccountUser, type CloudConversationEntry, type LocalDataSummary, type SyncMeta, type SyncRecordRow } from "@/lib/account/types.ts";
import { useOptionalServerEvent, useOptionalServerResync } from "@/components/server-events.tsx";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal.ts";

interface Runtime {
	local: LocalApi;
	storage: SessionStorage;
	auth: AuthManager | null;
	cloud: CloudApi | null;
	vault: VaultController | null;
	configured: boolean;
}

function hasLocalData(summary: LocalDataSummary): boolean {
	return summary.chats > 0 || summary.graphFiles > 0 || summary.hasSettings || summary.hasSecrets
		|| summary.reviewItems > 0 || summary.hasReviewSettings || summary.reviewUnreadable === true;
}

/** Browser event consumed by ReviewProvider: local review edits → debounced
 *  sync; remote review apply / account wipe → refetch. `lh:review-changed` is
 *  NEVER dispatched here from a sync, so refresh → sync → refresh loops cannot
 *  form. */
const REVIEW_SYNCED_EVENT = "lh:review-synced";

function announceReviewSynced(): void {
	if (typeof window === "undefined") return;
	try { window.dispatchEvent(new CustomEvent(REVIEW_SYNCED_EVENT)); } catch { /* non-fatal */ }
}

/** Build the read-only cloud conversation list from pulled rows (all
 *  platforms; malformed/unknown canonical records are skipped). */
export function buildCloudConversations(rows: SyncRecordRow[]): CloudConversationEntry[] {
	const entries: CloudConversationEntry[] = [];
	for (const row of rows) {
		if (row.collection !== SYNC_COLLECTION.conversation || row.deleted) continue;
		const conversation = parseCanonicalConversation(row.payload);
		if (!conversation || conversation.id !== row.record_id) continue;
		entries.push({
			conversation,
			recordId: row.record_id,
			clientUpdatedAt: new Date(epochMs(row.client_updated_at) ?? 0).toISOString(),
		});
	}
	entries.sort((a, b) => (epochMs(b.conversation.updatedAt) ?? 0) - (epochMs(a.conversation.updatedAt) ?? 0) || a.recordId.localeCompare(b.recordId));
	return entries;
}

export function AccountProvider({ children }: { children: ReactNode }) {
	const [state, setState] = useState<AccountState>(initialAccountState);
	const stateRef = useRef(state);
	stateRef.current = state;
	const runtimeRef = useRef<Runtime | null>(null);
	const userRef = useRef<AccountUser | null>(null);
	const boundRef = useRef<string | null>(null);
	const pendingRef = useRef<PendingChoice | null>(null);
	const syncingRef = useRef(false);
	const pendingSyncRef = useRef(false);
	const bootRef = useRef(false);
	const queueRef = useRef<Promise<unknown>>(Promise.resolve());
	const autoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	function patch(partial: Partial<AccountState>): void {
		setState(prev => ({ ...prev, ...partial }));
	}

	function enqueue<T>(task: () => Promise<T>): Promise<T> {
		const run = queueRef.current.then(task, task);
		queueRef.current = run.then(() => undefined, () => undefined);
		return run;
	}

	function metaStoreFor(local: LocalApi): SyncMetaStore {
		return {
			read: async () => (await local.getState()).meta,
			write: async (meta: SyncMeta) => { await local.writeMeta(meta); },
		};
	}

	async function writeBinding(user: AccountUser): Promise<void> {
		const runtime = runtimeRef.current;
		if (!runtime) return;
		const meta: SyncMeta = { version: 1, userId: user.id, email: user.email, boundAt: new Date().toISOString(), records: {} };
		await runtime.local.writeMeta(meta);
		boundRef.current = user.id;
		const previous = stateRef.current.local ?? { chats: 0, graphFiles: 0, hasSettings: false, hasSecrets: false, reviewItems: 0, hasReviewSettings: false };
		patch({ boundUserId: user.id, local: { ...previous, boundUserId: user.id, boundEmail: user.email } });
	}

	async function refreshVaultInternal(silent: boolean): Promise<void> {
		const runtime = runtimeRef.current;
		if (!runtime?.vault || !runtime.configured || !userRef.current || pendingRef.current) { patch({ vault: null }); return; }
		try {
			const status = await runtime.vault.inspect();
			patch({ vault: status });
		} catch (error) {
			if (!silent) {
				const code = accountErrorCode(error);
				if (code !== "network") patch({ vaultError: code });
			}
		}
	}

	async function handleAuthExpired(): Promise<void> {
		const runtime = runtimeRef.current;
		runtime?.vault?.lock();
		try { await runtime?.auth?.clearSession(); } catch { /* best effort */ }
		userRef.current = null;
		pendingRef.current = null;
		patch({ user: null, pendingChoice: null, authNotice: "session_expired", vault: null, cloudConversations: null, authError: null, authBusy: false, vaultBusy: false, choiceBusy: false });
	}

	async function doSync(_afterAuth: boolean): Promise<void> {
		const runtime = runtimeRef.current;
		const user = userRef.current;
		if (!runtime?.configured || !runtime.auth || !runtime.cloud) return;
		if (!user || pendingRef.current || boundRef.current !== user.id) return;
		if (syncingRef.current) {
			pendingSyncRef.current = true;
			patch({ sync: { ...stateRef.current.sync, pending: true } });
			return;
		}
		syncingRef.current = true;
		patch({ sync: { ...stateRef.current.sync, status: "syncing", errorCode: null, pending: false } });
		try {
			// Re-read the binding right before any upload: a previous account's
			// local data must never be pushed to the signed-in account.
			const pre = await runtime.local.getState();
			if (pre.summary.metadataUnreadable) throw new AccountError("local_io");
			if (pre.meta?.userId !== user.id) throw new AccountError(pre.meta?.userId ? "isolated_account" : "not_bound");
			boundRef.current = pre.meta.userId;
			const result = await runSync({ local: runtime.local, meta: metaStoreFor(runtime.local), cloud: runtime.cloud }, { userId: user.id, email: user.email });
			let vaultError: AccountErrorCode | null = null;
			if (runtime.vault) {
				try {
					const vaultResult = await runtime.vault.syncUnlocked();
					if (vaultResult.locked && vaultResult.saltChanged) vaultError = "vault_salt_changed";
				} catch (error) {
					vaultError = accountErrorCode(error);
				}
			}
			patch({
				sync: {
					status: "success",
					lastSyncedAt: result.lastSyncedAt,
					errorCode: null,
					pending: pendingSyncRef.current,
					appliedSettings: stateRef.current.sync.appliedSettings || result.applied.settings,
					lastResult: {
						chatsPushed: result.pushed[SYNC_COLLECTION.chat] ?? 0,
						chatsPulled: result.applied.chats,
						graphPushed: result.pushed[SYNC_COLLECTION.graph] ?? 0,
						graphPulled: result.applied.graph,
						conversationsPushed: result.pushed[SYNC_COLLECTION.conversation] ?? 0,
						reviewItemsPushed: result.pushed[SYNC_COLLECTION.reviewItem] ?? 0,
						reviewItemsPulled: result.applied.reviewItems,
						reviewSettingsPulled: result.applied.reviewSettings,
						conflicts: result.conflicts.length,
					},
				},
				cloudConversations: result.cloudConversations,
				cloudError: null,
				vaultError: vaultError ?? stateRef.current.vaultError,
			});
			if (result.applied.settings) {
				try { notifySettingsSaved("general"); } catch { /* non-fatal in tests/SSR */ }
			}
			// Sync applied remote review data (or adopted review settings):
			// tell the ReviewProvider to refetch (~lh:review-synced). Never
			// dispatch lh:review-changed here (that would reschedule a sync).
			if (result.applied.reviewItems > 0 || result.applied.reviewSettings) announceReviewSynced();
			await refreshVaultInternal(true);
		} catch (error) {
			const code = accountErrorCode(error);
			patch({ sync: { ...stateRef.current.sync, status: code === "network" ? "offline" : "error", errorCode: code, pending: false } });
			if (code === "session_expired" || code === "not_authenticated") await handleAuthExpired();
		} finally {
			syncingRef.current = false;
			if (pendingSyncRef.current) {
				pendingSyncRef.current = false;
				setTimeout(() => { void enqueue(() => doSync(false)); }, 0);
			}
		}
	}

	async function evaluateSession(user: AccountUser): Promise<void> {
		const runtime = runtimeRef.current;
		if (!runtime?.auth) return;
		const { meta, summary } = await runtime.local.getState();
		const bound = meta?.userId ?? null;
		boundRef.current = bound;
		userRef.current = user;
		patch({ user, boundUserId: bound, local: summary, storageKind: runtime.auth.storageKind, persistFailed: runtime.auth.persistFailed, authNotice: null, authError: null });
		if (summary.metadataUnreadable) {
			pendingRef.current = null;
			patch({ pendingChoice: null, sync: { ...stateRef.current.sync, status: "error", errorCode: "local_io", pending: false } });
			return;
		}
		if (bound && bound !== user.id) {
			const choice: PendingChoice = { kind: "switch-account", user, local: summary, ...(meta?.email ? { boundEmail: meta.email } : {}) };
			pendingRef.current = choice;
			patch({ pendingChoice: choice });
			return;
		}
		if (!bound && hasLocalData(summary)) {
			const choice: PendingChoice = { kind: "merge-local", user, local: summary };
			pendingRef.current = choice;
			patch({ pendingChoice: choice });
			return;
		}
		if (!bound) await writeBinding(user);
		pendingRef.current = null;
		patch({ pendingChoice: null });
		await doSync(true);
		await refreshVaultInternal(true);
	}

	// ── Auth actions ───────────────────────────────────────────────────────

	async function signIn(email: string, password: string): Promise<void> {
		const runtime = runtimeRef.current;
		if (!runtime?.auth || !runtime.configured) { patch({ authError: "not_configured", authBusy: false }); return; }
		patch({ authBusy: true, authError: null, authNotice: null });
		await enqueue(async () => {
			try {
				if (pendingRef.current) {
					try { await runtime.auth!.signOut(); } catch { /* discard the stale session */ }
					pendingRef.current = null;
					patch({ pendingChoice: null });
				}
				const user = await runtime.auth!.signIn(email, password);
				patch({ persistFailed: runtime.auth!.persistFailed });
				await evaluateSession(user);
			} catch (error) {
				patch({ authError: accountErrorCode(error) });
			} finally {
				patch({ authBusy: false });
			}
		});
	}

	async function signUp(input: { email: string; password: string; displayName: string }): Promise<void> {
		const runtime = runtimeRef.current;
		if (!runtime?.auth || !runtime.configured) { patch({ authError: "not_configured", authBusy: false }); return; }
		patch({ authBusy: true, authError: null, authNotice: null });
		await enqueue(async () => {
			try {
				if (pendingRef.current) {
					try { await runtime.auth!.signOut(); } catch { /* discard */ }
					pendingRef.current = null;
					patch({ pendingChoice: null });
				}
				const result = await runtime.auth!.signUp(input);
				if (result.status === "confirmation_required") {
					userRef.current = null;
					patch({ user: null, authNotice: "confirmation_required" });
					return;
				}
				patch({ persistFailed: runtime.auth!.persistFailed });
				await evaluateSession(result.user);
			} catch (error) {
				patch({ authError: accountErrorCode(error) });
			} finally {
				patch({ authBusy: false });
			}
		});
	}

	async function signOut(): Promise<void> {
		await enqueue(async () => {
			const runtime = runtimeRef.current;
			if (!runtime?.auth) return;
			try { await runtime.auth.signOut(); } catch { /* local sign-out still proceeds */ }
			runtime.vault?.lock();
			userRef.current = null;
			pendingRef.current = null;
			let summary = stateRef.current.local;
			let bound = stateRef.current.boundUserId;
			try {
				const next = await runtime.local.getState();
				summary = next.summary;
				bound = next.meta?.userId ?? null;
			} catch { /* keep last known summary */ }
			patch({
				user: null,
				pendingChoice: null,
				vault: null,
				vaultError: null,
				cloudConversations: null,
				cloudError: null,
				authError: null,
				authNotice: null,
				authBusy: false,
				choiceBusy: false,
				vaultBusy: false,
				profileBusy: false,
				profileError: null,
				profileSaved: false,
				sync: initialSyncState(),
				boundUserId: bound,
				local: summary,
			});
		});
	}

	async function updateDisplayName(name: string): Promise<void> {
		const runtime = runtimeRef.current;
		if (!runtime?.auth || !userRef.current) return;
		patch({ profileBusy: true, profileError: null, profileSaved: false });
		await enqueue(async () => {
			try {
				const updated = await runtime.auth!.updateDisplayName(name);
				userRef.current = updated;
				patch({ user: updated, profileSaved: true });
			} catch (error) {
				patch({ profileError: accountErrorCode(error) });
			} finally {
				patch({ profileBusy: false });
			}
		});
	}

	async function confirmPendingChoice(mode: "merge" | "clear"): Promise<void> {
		await enqueue(async () => {
			const runtime = runtimeRef.current;
			const choice = pendingRef.current;
			if (!runtime?.auth || !choice) { pendingRef.current = null; patch({ pendingChoice: null }); return; }
			patch({ choiceBusy: true, authError: null });
			try {
				if (choice.kind === "switch-account" || mode === "clear") {
					// Clear first, then bind: the old account's data can never be
					// uploaded to the new one. The user explicitly confirmed this.
					await runtime.local.clearLocal();
					await writeBinding(choice.user);
					patch({ reloadRecommended: true });
					// data/review/state.json is account-bound and was just wiped:
					// refresh the review UI (empty queue / no stale session bar).
					announceReviewSynced();
				} else {
					await writeBinding(choice.user);
				}
				pendingRef.current = null;
				const next = await runtime.local.getState();
				boundRef.current = next.meta?.userId ?? null;
				patch({ pendingChoice: null, boundUserId: boundRef.current, local: next.summary });
				await doSync(true);
				await refreshVaultInternal(true);
			} catch (error) {
				patch({ authError: accountErrorCode(error) });
			} finally {
				patch({ choiceBusy: false });
			}
		});
	}

	async function cancelPendingChoice(): Promise<void> {
		await enqueue(async () => {
			const runtime = runtimeRef.current;
			patch({ choiceBusy: true });
			try {
				if (runtime?.auth) { try { await runtime.auth.signOut(); } catch { /* best effort */ } }
				runtime?.vault?.lock();
				userRef.current = null;
				pendingRef.current = null;
				let summary = stateRef.current.local;
				let bound = stateRef.current.boundUserId;
				try {
					const next = await runtime?.local.getState();
					if (next) { summary = next.summary; bound = next.meta?.userId ?? null; }
				} catch { /* keep last known */ }
				patch({ pendingChoice: null, user: null, vault: null, cloudConversations: null, authNotice: null, authError: null, boundUserId: bound, local: summary });
			} finally {
				pendingRef.current = null;
				patch({ choiceBusy: false });
			}
		});
	}

	// ── Sync / vault / reader actions ──────────────────────────────────────

	async function syncNow(): Promise<void> {
		if (!runtimeRef.current?.configured) return;
		await enqueue(() => doSync(false));
	}

	async function setVaultPassphrase(passphrase: string): Promise<boolean> {
		const runtime = runtimeRef.current;
		if (!runtime?.vault) { patch({ vaultError: "not_configured" }); return false; }
		patch({ vaultBusy: true, vaultError: null });
		return enqueue(async () => {
			let ok = false;
			try {
				await runtime.vault!.setPassphrase(passphrase);
				await refreshVaultInternal(false);
				ok = true;
			} catch (error) {
				patch({ vaultError: accountErrorCode(error) });
				await refreshVaultInternal(true);
			} finally {
				patch({ vaultBusy: false });
			}
			return ok;
		});
	}

	async function resetVaultPassphrase(passphrase: string): Promise<boolean> {
		const runtime = runtimeRef.current;
		if (!runtime?.vault) { patch({ vaultError: "not_configured" }); return false; }
		patch({ vaultBusy: true, vaultError: null });
		return enqueue(async () => {
			let ok = false;
			try {
				await runtime.vault!.resetPassphrase(passphrase);
				await refreshVaultInternal(false);
				ok = true;
			} catch (error) {
				patch({ vaultError: accountErrorCode(error) });
				await refreshVaultInternal(true);
			} finally {
				patch({ vaultBusy: false });
			}
			return ok;
		});
	}

	async function unlockVault(passphrase: string): Promise<boolean> {
		const runtime = runtimeRef.current;
		if (!runtime?.vault) { patch({ vaultError: "not_configured" }); return false; }
		patch({ vaultBusy: true, vaultError: null });
		return enqueue(async () => {
			let ok = false;
			try {
				await runtime.vault!.unlock(passphrase);
				await refreshVaultInternal(false);
				ok = true;
			} catch (error) {
				patch({ vaultError: accountErrorCode(error) });
				await refreshVaultInternal(true);
			} finally {
				patch({ vaultBusy: false });
			}
			return ok;
		});
	}

	async function lockVault(): Promise<void> {
		runtimeRef.current?.vault?.lock();
		await enqueue(() => refreshVaultInternal(true));
	}

	async function refreshVault(): Promise<void> {
		await enqueue(() => refreshVaultInternal(false));
	}

	async function loadCloudConversations(): Promise<void> {
		const runtime = runtimeRef.current;
		if (!runtime?.cloud || !userRef.current || pendingRef.current) return;
		patch({ cloudBusy: true, cloudError: null });
		await enqueue(async () => {
			try {
				const rows = await runtime.cloud!.pullAllRecords();
				patch({ cloudConversations: buildCloudConversations(rows) });
			} catch (error) {
				patch({ cloudError: accountErrorCode(error) });
			} finally {
				patch({ cloudBusy: false });
			}
		});
	}

	function reloadApp(): void {
		if (typeof window !== "undefined") window.location.reload();
	}

	const actions: AccountActions = {
		signIn,
		signUp,
		signOut,
		updateDisplayName,
		syncNow,
		confirmPendingChoice,
		cancelPendingChoice,
		setVaultPassphrase,
		resetVaultPassphrase,
		unlockVault,
		lockVault,
		refreshVault,
		loadCloudConversations,
		reloadApp,
		clearAuthError: () => patch({ authError: null, authNotice: null }),
		clearVaultError: () => patch({ vaultError: null }),
		clearProfileStatus: () => patch({ profileError: null, profileSaved: false }),
	};

	// ── Auto sync triggers ────────────────────────────────────────────────

	function scheduleAutoSync(delay = 2500): void {
		if (!runtimeRef.current?.configured || !userRef.current || pendingRef.current) return;
		if (boundRef.current !== userRef.current.id) return;
		if (autoTimerRef.current) clearTimeout(autoTimerRef.current);
		autoTimerRef.current = setTimeout(() => {
			autoTimerRef.current = null;
			void enqueue(() => doSync(false));
		}, delay);
	}

	useOptionalServerEvent("chats-changed", () => scheduleAutoSync());
	useOptionalServerEvent("record-changed", () => scheduleAutoSync());
	useOptionalServerEvent("turn-settled", () => scheduleAutoSync());
	useOptionalServerEvent("sources-changed", () => scheduleAutoSync());
	useOptionalServerResync(() => scheduleAutoSync(800));
	useSettingsSaved(() => scheduleAutoSync());

	useEffect(() => {
		if (!state.ready || !state.user || !state.config.configured) return;
		const onFocus = () => {
			if (typeof document === "undefined" || document.visibilityState === "visible") scheduleAutoSync(1200);
		};
		const onOnline = () => scheduleAutoSync(300);
		// Local review edits (settings/items/rate/sessions) announce themselves
		// with lh:review-changed; sync applies remote data with lh:review-synced
		// (consumed by ReviewProvider, not here), so this listener cannot loop.
		const onReviewChanged = () => scheduleAutoSync(1500);
		window.addEventListener("focus", onFocus);
		window.addEventListener("online", onOnline);
		window.addEventListener("lh:review-changed", onReviewChanged);
		const interval = setInterval(() => {
			if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
			if (typeof navigator !== "undefined" && navigator.onLine === false) return;
			scheduleAutoSync(0);
		}, 45_000);
		return () => {
			window.removeEventListener("focus", onFocus);
			window.removeEventListener("online", onOnline);
			window.removeEventListener("lh:review-changed", onReviewChanged);
			clearInterval(interval);
			if (autoTimerRef.current) { clearTimeout(autoTimerRef.current); autoTimerRef.current = null; }
		};
		// The callbacks read runtime/user/binding through refs; only the
		// signed-in identity and binding determine whether the loop runs.
	}, [state.ready, state.user?.id, state.boundUserId, state.config.configured]);

	// ── Bootstrap: config → storage → session → binding/evaluate ──────────
	useEffect(() => {
		if (bootRef.current) return;
		bootRef.current = true;
		void (async () => {
			const local = createLocalApi();
			let config = supabasePublicConfig();
			if (!config.configured) {
				// Build-time config missing (e.g. an env-less runtime): ask the
				// local/self-hosted server which resolved env + embedded public JSON.
				try {
					const response = await fetch("/api/account/config", { cache: "no-store" });
					if (response.ok) {
						const body = (await response.json()) as { url?: unknown; anonKey?: unknown };
						const fallback = resolveSupabasePublicConfig({
							url: typeof body.url === "string" ? body.url : "",
							anonKey: typeof body.anonKey === "string" ? body.anonKey : "",
						});
						if (fallback.configured) config = fallback;
					}
				} catch { /* keep unconfigured */ }
			}
			let storage: SessionStorage;
			try { storage = await createRendererSessionStorage(); } catch { storage = createMemorySessionStorage(); }
			let auth: AuthManager | null = null;
			let cloud: CloudApi | null = null;
			if (config.configured) {
				const transport = new SupabaseTransport({ config, fetch: (input, init) => globalThis.fetch(input, init) });
				auth = new AuthManager({ transport, storage });
				cloud = createCloudApi({ transport, auth });
			}
			const vault = auth && cloud ? new VaultController({ local, cloud, meta: metaStoreFor(local) }) : null;
			runtimeRef.current = { local, storage, auth, cloud, vault, configured: config.configured };
			const storageKind: AccountState["storageKind"] = auth?.storageKind ?? storage.kind;
			let localState: { meta: SyncMeta | null; summary: LocalDataSummary } | null = null;
			try {
				localState = await local.getState();
				boundRef.current = localState.meta?.userId ?? null;
				patch({ boundUserId: localState.meta?.userId ?? null, local: localState.summary });
			} catch (error) {
				patch({ sync: { ...initialSyncState(), status: "error", errorCode: accountErrorCode(error) } });
			}
			patch({ config: { configured: config.configured, keyKind: config.keyKind, reason: config.reason }, storageKind, ready: true });
			if (!auth) return;
			let user: AccountUser | null = null;
			try { user = await auth.restore(); } catch { user = null; }
			patch({ storageKind: auth.storageKind, persistFailed: auth.persistFailed });
			if (user) {
				void enqueue(async () => {
					try {
						await evaluateSession(user);
					} catch (error) {
						patch({ sync: { ...stateRef.current.sync, status: "error", errorCode: accountErrorCode(error), pending: false } });
					}
					// Refresh the nickname/email from the profile row (best effort).
					try {
						const updated = await auth.refreshProfile();
						if (userRef.current?.id === updated.id) {
							userRef.current = updated;
							patch({ user: updated });
						}
					} catch { /* offline or transient: stored user stands */ }
				});
			} else {
				void refreshVaultInternal(true);
			}
		})();
		// Bootstrap runs once per provider mount.
	}, []);

	return <AccountContext.Provider value={{ state, actions }}>{children}</AccountContext.Provider>;
}

export type { AccountNotice };
