"use client";

/**
 * Account cloud — shared UI state + context (client).
 *
 * AccountProvider owns the runtime (auth manager, sync engine, vault
 * controller) and publishes this serializable state plus actions. Components
 * read it through `useAccount()`; tests can wrap UI in
 * `<AccountContext.Provider value={...}>` with `initialAccountState()` and
 * `noopAccountActions()` to render every state without a network or Electron.
 */
import { createContext, useContext } from "react";
import type { AccountErrorCode } from "@/lib/account/errors.ts";
import type { VaultStatusInfo } from "@/lib/account/vault-controller.ts";
import type { AccountUser, CloudConversationEntry, LocalDataSummary } from "@/lib/account/types.ts";

export type SyncStatus = "idle" | "syncing" | "success" | "error" | "offline" | "disabled";
export type AccountNotice = "confirmation_required" | "session_expired" | null;
export type StorageKind = "safeStorage" | "localStorage" | "memory" | null;

export interface PendingChoice {
	kind: "merge-local" | "switch-account";
	user: AccountUser;
	local: LocalDataSummary;
	boundEmail?: string;
}

export interface AccountSyncState {
	status: SyncStatus;
	lastSyncedAt: string | null;
	errorCode: AccountErrorCode | null;
	/** Another sync was requested while one was in flight. */
	pending: boolean;
	/** The last sync applied remote settings; reload to make them effective. */
	appliedSettings: boolean;
	lastResult: {
		chatsPushed: number;
		chatsPulled: number;
		graphPushed: number;
		graphPulled: number;
		conversationsPushed: number;
		reviewItemsPushed: number;
		reviewItemsPulled: number;
		/** The last sync applied remote review settings (or review items). */
		reviewSettingsPulled: boolean;
		/** Records that could not be applied/pushed in that pass (retried next sync). */
		conflicts: number;
	} | null;
}

export interface AccountState {
	ready: boolean;
	config: { configured: boolean; keyKind: "publishable" | "anon" | "none"; reason: string };
	user: AccountUser | null;
	storageKind: StorageKind;
	/** A token was obtained but could not be persisted to the secure store. */
	persistFailed: boolean;
	/** The account that owns local data on this device (data/.account-sync.json). */
	boundUserId: string | null;
	local: LocalDataSummary | null;
	sync: AccountSyncState;
	authBusy: boolean;
	authError: AccountErrorCode | null;
	authNotice: AccountNotice;
	pendingChoice: PendingChoice | null;
	choiceBusy: boolean;
	vault: VaultStatusInfo | null;
	vaultBusy: boolean;
	vaultError: AccountErrorCode | null;
	profileBusy: boolean;
	profileError: AccountErrorCode | null;
	profileSaved: boolean;
	cloudConversations: CloudConversationEntry[] | null;
	cloudBusy: boolean;
	cloudError: AccountErrorCode | null;
	/** Local data was cleared for an account switch; reloading is recommended. */
	reloadRecommended: boolean;
}

export interface AccountActions {
	signIn(email: string, password: string): Promise<void>;
	signUp(input: { email: string; password: string; displayName: string }): Promise<void>;
	signOut(): Promise<void>;
	updateDisplayName(name: string): Promise<void>;
	syncNow(): Promise<void>;
	confirmPendingChoice(mode: "merge" | "clear"): Promise<void>;
	cancelPendingChoice(): Promise<void>;
	/** Resolve true on success; failures surface through state.vaultError. */
	setVaultPassphrase(passphrase: string): Promise<boolean>;
	resetVaultPassphrase(passphrase: string): Promise<boolean>;
	unlockVault(passphrase: string): Promise<boolean>;
	lockVault(): Promise<void>;
	refreshVault(): Promise<void>;
	loadCloudConversations(): Promise<void>;
	reloadApp(): void;
	clearAuthError(): void;
	clearVaultError(): void;
	clearProfileStatus(): void;
}

export interface AccountContextValue {
	state: AccountState;
	actions: AccountActions;
}

export function initialSyncState(): AccountSyncState {
	return { status: "idle", lastSyncedAt: null, errorCode: null, pending: false, appliedSettings: false, lastResult: null };
}

export function initialAccountState(): AccountState {
	return {
		ready: false,
		config: { configured: false, keyKind: "none", reason: "missing_url" },
		user: null,
		storageKind: null,
		persistFailed: false,
		boundUserId: null,
		local: null,
		sync: initialSyncState(),
		authBusy: false,
		authError: null,
		authNotice: null,
		pendingChoice: null,
		choiceBusy: false,
		vault: null,
		vaultBusy: false,
		vaultError: null,
		profileBusy: false,
		profileError: null,
		profileSaved: false,
		cloudConversations: null,
		cloudBusy: false,
		cloudError: null,
		reloadRecommended: false,
	};
}

/** No-op actions for SSR/tests; override the ones under test. */
export function noopAccountActions(overrides: Partial<AccountActions> = {}): AccountActions {
	const noop = async () => {};
	return {
		signIn: noop,
		signUp: noop,
		signOut: noop,
		updateDisplayName: noop,
		syncNow: noop,
		confirmPendingChoice: noop,
		cancelPendingChoice: noop,
		setVaultPassphrase: async () => true,
		resetVaultPassphrase: async () => true,
		unlockVault: async () => true,
		lockVault: noop,
		refreshVault: noop,
		loadCloudConversations: noop,
		reloadApp: () => {},
		clearAuthError: () => {},
		clearVaultError: () => {},
		clearProfileStatus: () => {},
		...overrides,
	};
}

export const AccountContext = createContext<AccountContextValue | null>(null);

export function useAccount(): AccountContextValue {
	const value = useContext(AccountContext);
	if (!value) throw new Error("useAccount requires <AccountProvider>");
	return value;
}
