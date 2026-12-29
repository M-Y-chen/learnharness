/**
 * Account cloud — local bridge client (renderer).
 *
 * Talks to the same-origin /api/account/* routes (protected by the existing
 * desktop access / browser-origin gate; Electron injects the desktop header
 * automatically). Implements the SyncLocalStore / VaultLocal / meta-store
 * interfaces consumed by the engine and vault controller.
 */
import { AccountError, isAccountErrorCode } from "./errors.ts";
import type { SyncLocalStore } from "./sync-engine.ts";
import type { VaultLocal } from "./vault-controller.ts";
import type {
	ApplyResult,
	ChatApplyWrite,
	GraphApplyWrite,
	LocalChatSummary,
	LocalDataSummary,
	LocalGraphSummary,
	LocalReviewItemSummary,
	LocalReviewSettingsSnapshot,
	LocalSecretsSnapshot,
	LocalSettingsSnapshot,
	ReviewItemApplyWrite,
	ReviewSettingsApplyWrite,
	SettingsApplyWrite,
	SyncMeta,
	SyncRecordRow,
} from "./types.ts";

export type LocalFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface LocalApi extends SyncLocalStore, VaultLocal {
	getState(): Promise<{ meta: SyncMeta | null; summary: LocalDataSummary }>;
	writeMeta(meta: SyncMeta): Promise<SyncMeta>;
	clearLocal(): Promise<{ cleared: string[] }>;
	applySecrets(keys: Record<string, string>, baseHash: string | null, options?: { removeMissing?: boolean }): Promise<ApplyResult>;
}

export interface LocalApiOptions {
	fetch?: LocalFetch;
	baseUrl?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function parseBody(response: Response): Promise<unknown> {
	const text = await response.text().catch(() => "");
	if (!text) return null;
	try { return JSON.parse(text); } catch { return null; }
}

export function createLocalApi(options: LocalApiOptions = {}): LocalApi {
	const fetchImpl: LocalFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
	const base = options.baseUrl ?? "";

	async function request<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
		let response: Response;
		try {
			response = await fetchImpl(`${base}${path}`, {
				method: init.method ?? "GET",
				headers: init.body !== undefined ? { "content-type": "application/json" } : undefined,
				body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
				cache: "no-store",
			});
		} catch (error) {
			throw new AccountError("local_io", "local data bridge unreachable", { cause: error });
		}
		const body = await parseBody(response);
		if (!response.ok) {
			const code = isObject(body) && typeof body.error === "string" ? body.error : "";
			throw new AccountError(isAccountErrorCode(code) ? code : "local_io", `local bridge request failed (${response.status})`, { status: response.status });
		}
		return body as T;
	}

	return {
		async getState() {
			const body = await request<{ meta?: SyncMeta | null; summary?: LocalDataSummary }>("/api/account/sync-state");
			return { meta: body?.meta ?? null, summary: body?.summary ?? { chats: 0, graphFiles: 0, hasSettings: false, hasSecrets: false, reviewItems: 0, hasReviewSettings: false } };
		},
		async writeMeta(meta) {
			const body = await request<{ meta?: SyncMeta }>("/api/account/sync-state", { method: "PUT", body: meta });
			if (!body?.meta) throw new AccountError("local_io", "sync metadata write was not acknowledged");
			return body.meta;
		},
		async listChats() {
			const body = await request<{ records?: LocalChatSummary[] }>("/api/account/local/chats");
			return Array.isArray(body?.records) ? body.records : [];
		},
		async readChat(id) {
			const body = await request<{ record?: Record<string, unknown> | null }>(`/api/account/local/chats?id=${encodeURIComponent(id)}`);
			return body?.record ?? null;
		},
		async applyChats(writes: ChatApplyWrite[]) {
			const body = await request<{ results?: ApplyResult[] }>("/api/account/local/chats/apply", { method: "POST", body: { writes } });
			return Array.isArray(body?.results) ? body.results : [];
		},
		async readSettings() {
			return request<LocalSettingsSnapshot>("/api/account/local/settings");
		},
		async applySettings(write: SettingsApplyWrite) {
			const body = await request<{ result?: ApplyResult }>("/api/account/local/settings", { method: "POST", body: write });
			return body?.result ?? { key: "settings", applied: false, conflict: true };
		},
		async listGraph() {
			const body = await request<{ files?: LocalGraphSummary[] }>("/api/account/local/graph");
			return Array.isArray(body?.files) ? body.files : [];
		},
		async readGraphFile(path) {
			const body = await request<{ content?: string | null }>(`/api/account/local/graph?path=${encodeURIComponent(path)}`);
			return typeof body?.content === "string" ? body.content : null;
		},
		async applyGraph(writes: GraphApplyWrite[]) {
			const body = await request<{ results?: ApplyResult[] }>("/api/account/local/graph", { method: "POST", body: { writes } });
			return Array.isArray(body?.results) ? body.results : [];
		},
		async listReviewItems() {
			const body = await request<{ records?: LocalReviewItemSummary[] }>("/api/account/local/review-items");
			return Array.isArray(body?.records) ? body.records : [];
		},
		async readReviewItem(id) {
			const body = await request<{ record?: Record<string, unknown> | null }>(`/api/account/local/review-items?id=${encodeURIComponent(id)}`);
			return body?.record ?? null;
		},
		async applyReviewItems(writes: ReviewItemApplyWrite[]) {
			const body = await request<{ results?: ApplyResult[] }>("/api/account/local/review-items/apply", { method: "POST", body: { writes } });
			return Array.isArray(body?.results) ? body.results : [];
		},
		async readReviewSettings() {
			return request<LocalReviewSettingsSnapshot>("/api/account/local/review-settings");
		},
		async applyReviewSettings(write: ReviewSettingsApplyWrite) {
			const body = await request<{ result?: ApplyResult }>("/api/account/local/review-settings", { method: "POST", body: write });
			return body?.result ?? { key: "settings", applied: false, conflict: true };
		},
		async reviewResetPending() {
			const body = await request<{ pending?: boolean }>("/api/account/local/review-reset");
			return body?.pending === true;
		},
		async ackReviewReset() {
			await request<{ pending?: boolean }>("/api/account/local/review-reset", { method: "POST", body: {} });
		},
		async readSecrets() {
			return request<LocalSecretsSnapshot>("/api/account/local/secrets");
		},
		async applySecrets(keys, baseHash, options = {}) {
			const body = await request<{ result?: ApplyResult }>("/api/account/local/secrets", { method: "POST", body: { keys, baseHash, removeMissing: options.removeMissing === true } });
			return body?.result ?? { key: "api_keys", applied: false, conflict: true };
		},
		async clearLocal() {
			const body = await request<{ cleared?: string[] }>("/api/account/clear-local", { method: "POST", body: {} });
			return { cleared: Array.isArray(body?.cleared) ? body.cleared : [] };
		},
	};
}

/** Small helper used by tests to build a cloud-shaped fake row. */
export function fakeVaultRow(payload: unknown, clientUpdatedAt: string): SyncRecordRow {
	return { collection: "account.secrets", record_id: "api_keys", payload, deleted: false, client_updated_at: clientUpdatedAt };
}
