/**
 * Account cloud — shared data shapes (browser-safe, no IO).
 *
 * The wire contract lives in docs/account-sync-architecture.md and
 * supabase/schema.sql; these types mirror it for the desktop client.
 */

// ── Canonical read-only conversation (BRIEF §2.5) ─────────────────────────

export type ConversationSourcePlatform = "desktop" | "android";
export type ConversationMode = "learn" | "practice" | "unknown";
export type ConversationRole = "user" | "assistant";

export interface CanonicalMessage {
	id: string;
	role: ConversationRole;
	/** ISO-8601 UTC. */
	createdAt: string;
	markdown: string;
}

export interface CanonicalConversation {
	schemaVersion: 1;
	/** `desktop:<chatId>` or `android:<sessionId>`. */
	id: string;
	sourcePlatform: ConversationSourcePlatform;
	sourceSessionId: string;
	title: string;
	mode: ConversationMode;
	/** ISO-8601 UTC. */
	createdAt: string;
	/** ISO-8601 UTC. */
	updatedAt: string;
	messages: CanonicalMessage[];
}

// ── Cloud sync records ─────────────────────────────────────────────────────

export const SYNC_COLLECTION = {
	chat: "desktop.chat",
	settings: "desktop.settings",
	graph: "desktop.graph",
	conversation: "shared.conversation",
	secrets: "account.secrets",
	reviewItem: "shared.review_item",
	reviewSettings: "shared.review_settings",
} as const;

/** Collections this desktop client reads and/or writes. Unknown collections in
 * a pull are ignored (forward compatibility with other platforms). */
export const DESKTOP_COLLECTIONS: readonly string[] = [
	SYNC_COLLECTION.chat,
	SYNC_COLLECTION.settings,
	SYNC_COLLECTION.graph,
	SYNC_COLLECTION.conversation,
	SYNC_COLLECTION.secrets,
	SYNC_COLLECTION.reviewItem,
	SYNC_COLLECTION.reviewSettings,
];

export const SYNC_BATCH_LIMIT = 200;
export const SYNC_PULL_PAGE_SIZE = 500;
export const SYNC_MAX_PULL_PAGES = 500;

export interface PushRecord {
	collection: string;
	record_id: string;
	payload: unknown;
	deleted: boolean;
	/** ISO-8601 UTC. */
	client_updated_at: string;
}

/** One row returned by push_sync_records / the sync_records REST pull. */
export interface SyncRecordRow {
	user_id?: string;
	collection: string;
	record_id: string;
	payload: unknown;
	deleted: boolean;
	/** ISO-8601 with timezone (normalized to UTC on receipt). */
	client_updated_at: string;
	server_updated_at?: string;
}

export interface SyncRecordMeta {
	/** Normalized ISO-8601 UTC. */
	clientUpdatedAt: string;
	/** sha256 hex of the stable payload, or DELETED_HASH for a tombstone. */
	hash: string;
	deleted: boolean;
}

export interface VaultMeta {
	/** True once a sync passphrase was set on this device for the bound account. */
	configured: boolean;
	/** Hash of the local API-key map after the last vault merge/push. */
	lastKeysHash?: string;
	/** Key NAMES only (never values) present in the last merged vault. */
	lastVaultNames?: string[];
	/** Envelope identity of the last cloud vault this device synced with. */
	lastEnvelopeHash?: string;
	lastEnvelopeClientUpdatedAt?: string;
	/** KDF parameters of the cached derived key, keyed by salt + iterations. */
	salt?: string;
	iterations?: number;
}

export interface SyncMeta {
	version: 1;
	/** Local data binding: the account that owns the data on this device. */
	userId?: string;
	email?: string;
	boundAt?: string;
	lastSyncedAt?: string;
	records: Record<string, Record<string, SyncRecordMeta>>;
	vault?: VaultMeta;
}

export function emptySyncMeta(): SyncMeta {
	return { version: 1, records: {} };
}

// ── Auth ───────────────────────────────────────────────────────────────────

export interface AccountUser {
	id: string;
	email: string;
	displayName: string;
}

export interface AuthSession {
	accessToken: string;
	refreshToken: string;
	/** Epoch milliseconds. */
	expiresAt: number;
	user: AccountUser;
}

export interface ProfileRow {
	id: string;
	email?: string | null;
	display_name?: string | null;
	created_at?: string;
	updated_at?: string;
}

// ── Local data bridge shapes (served by /api/account/local/*) ──────────────

export interface LocalChatSummary {
	id: string;
	/** The record's own `updatedAt` (also the chat LWW timestamp). */
	updatedAt: string;
	hash: string;
}

export interface LocalDataSummary {
	chats: number;
	graphFiles: number;
	hasSettings: boolean;
	hasSecrets: boolean;
	/** Review queue items in data/review/state.json. */
	reviewItems: number;
	/** True when the review settings were explicitly saved (settingsSavedAt > 0). */
	hasReviewSettings: boolean;
	boundUserId?: string;
	boundEmail?: string;
	/** data/.account-sync.json exists but is unreadable/corrupt. Treated as a
	 *  sync error, never as "unbound" (which could upload the wrong data). */
	metadataUnreadable?: boolean;
	/** data/review/state.json exists but is unreadable/corrupt. Treated as
	 *  local data (so a merge/clear prompt appears), never as "empty". */
	reviewUnreadable?: boolean;
}

export interface LocalSettingsSnapshot {
	exists: boolean;
	payload: Record<string, unknown> | null;
	hash: string | null;
	/** File mtime as ISO-8601 UTC (the settings LWW timestamp). */
	updatedAt: string | null;
}

export interface LocalGraphSummary {
	/** POSIX path relative to data/graph. */
	path: string;
	hash: string;
	/** File mtime as ISO-8601 UTC (the graph LWW timestamp). */
	mtime: string;
}

export interface LocalSecretsSnapshot {
	exists: boolean;
	/** Only API-key-shaped string entries; reserved/non-key entries excluded. */
	keys: Record<string, string>;
	hash: string;
	updatedAt: string;
}

export interface LocalReviewItemSummary {
	id: string;
	/** The item's own `updatedAt` (also the review-item LWW timestamp). */
	updatedAt: string;
	hash: string;
}

export interface LocalReviewSettingsSnapshot {
	/** True only when the settings were explicitly saved locally
	 *  (settingsSavedAt > 0): unsaved local settings are pull-only. */
	exists: boolean;
	payload: Record<string, unknown> | null;
	hash: string | null;
	/** settingsSavedAt as ISO-8601 UTC (the settings LWW timestamp). */
	updatedAt: string | null;
}

export interface ReviewItemApplyWrite {
	id: string;
	payload: unknown | null;
	deleted: boolean;
	clientUpdatedAt: string;
	/** The local item `updatedAt` observed before the merge (null = no item). */
	baseUpdatedAt: string | null;
}

export interface ReviewSettingsApplyWrite {
	payload: Record<string, unknown>;
	clientUpdatedAt: string;
	/** Local settingsSavedAt observed before the merge (0 = never saved). */
	baseSavedAt: number;
}

export interface ChatApplyWrite {
	id: string;
	payload: unknown | null;
	deleted: boolean;
	clientUpdatedAt: string;
	/** The local `updatedAt` observed before the merge decision (null = no local file). */
	baseUpdatedAt: string | null;
}

export interface SettingsApplyWrite {
	payload: Record<string, unknown>;
	clientUpdatedAt: string;
	/** Hash of the local sync payload observed before the merge decision (null = no local file). */
	baseHash: string | null;
}

export interface GraphApplyWrite {
	path: string;
	content: string | null;
	deleted: boolean;
	clientUpdatedAt: string;
	/** Hash of the local content observed before the merge decision (null = no local file). */
	baseHash: string | null;
}

export interface ApplyResult {
	key: string;
	applied: boolean;
	/** Present when the local data changed while the sync was in flight. */
	conflict?: boolean;
}

/** One field of a `desktop.settings` payload that must never leave this device. */
export const DEVICE_LOCAL_SETTINGS = {
	customProvider: ["credentialBindingId"],
	agent: ["fileAccess", "prompts"],
} as const;

/** Cloud conversation list entry used by the read-only reader. */
export interface CloudConversationEntry {
	conversation: CanonicalConversation;
	/** Raw record id (`desktop:<id>` / `android:<id>`). */
	recordId: string;
	clientUpdatedAt: string;
}
