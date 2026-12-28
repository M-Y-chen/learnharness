/**
 * Qingxue account cloud — Supabase REST client (browser-safe, fetch-injectable).
 *
 * The contract is documented in docs/account-sync-architecture.md:
 *  - Auth: /auth/v1/signup, /auth/v1/token?grant_type=password|refresh_token,
 *    /auth/v1/logout, /auth/v1/user.
 *  - Profiles: /rest/v1/profiles?id=eq.<uid> (GET / PATCH only own row).
 *  - Sync: POST /rest/v1/rpc/push_sync_records; GET /rest/v1/sync_records with
 *    limit=500 + offset paging.
 *
 * Headers: `apikey` always; `Authorization: Bearer <user access token>` when
 * signed in, otherwise `Authorization: Bearer <anon/publishable key>` (BRIEF
 * §2.1). Only the anon/publishable key is ever used; no service_role.
 *
 * Every failure surfaces as an AccountError with a stable code so callers can
 * retry (network / rate_limited / server_error) or ask the user to sign in
 * again (not_authenticated / session_expired).
 */
import { AccountError, type AccountErrorCode } from "./errors.ts";
import { SYNC_MAX_PULL_PAGES, SYNC_PULL_PAGE_SIZE, type AccountUser, type AuthSession, type ProfileRow, type PushRecord, type SyncRecordRow } from "./types.ts";
import type { SupabasePublicConfig } from "./config.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface SupabaseTransportOptions {
	config: Pick<SupabasePublicConfig, "url" | "anonKey" | "configured" | "reason">;
	fetch?: FetchLike;
	/** Per-request timeout (ms). Default 25s. */
	timeoutMs?: number;
	now?: () => number;
}

type RequestContext = "auth" | "rest" | "token";

interface RawResponse {
	status: number;
	data: unknown;
	headers: Headers;
}

function record(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function retryAfterMs(headers: Headers, fallback = 2000): number {
	const raw = headers.get("retry-after");
	if (!raw) return fallback;
	const seconds = Number(raw);
	if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 120_000);
	const date = Date.parse(raw);
	if (Number.isFinite(date)) return Math.max(0, Math.min(date - Date.now(), 120_000));
	return fallback;
}

function messageOf(data: unknown): string {
	const body = record(data);
	for (const key of ["msg", "error_description", "message", "error", "error_code", "code"]) {
		const value = body[key];
		if (typeof value === "string" && value) return value;
	}
	return "";
}

function codeOf(data: unknown): string {
	const body = record(data);
	for (const key of ["error_code", "code", "error"]) {
		const value = body[key];
		if (typeof value === "string" && value) return value;
	}
	return "";
}

function authErrorFor(status: number, data: unknown, context: RequestContext): AccountError {
	const message = messageOf(data);
	const code = codeOf(data);
	const lower = `${code} ${message}`.toLowerCase();
	const options = { status };
	if (context === "token" || context === "auth") {
		if (code === "invalid_credentials" || /invalid (login )?credentials|invalid_grant|invalid password/.test(lower)) return new AccountError("invalid_credentials", message, options);
		if (code === "email_not_confirmed" || /email.*not.*confirmed|confirm.*email/.test(lower)) return new AccountError("email_not_confirmed", message, options);
		if (code === "user_already_exists" || code === "email_exists" || /already (been )?registered|already exists/.test(lower)) return new AccountError("email_already_registered", message, options);
		if (code === "weak_password" || /password.*(short|weak|least)/.test(lower)) return new AccountError("weak_password", message, options);
		if (code === "email_address_invalid" || /invalid email|unable to validate email|email address.*invalid/.test(lower)) return new AccountError("invalid_email", message, options);
		if (code === "signup_disabled" || /signups? not allowed|signup.*disabled/.test(lower)) return new AccountError("signup_disabled", message, options);
		if (code === "over_email_send_rate_limit" || /email.*rate limit|security purposes/.test(lower)) return new AccountError("email_rate_limited", message, options);
		if (code === "over_request_rate_limit" || status === 429) return new AccountError("rate_limited", message, options);
		if (status === 401 || status === 403) {
			return new AccountError(context === "token" ? "invalid_credentials" : "not_authenticated", message, options);
		}
	}
	if (status === 401 || status === 403) return new AccountError("not_authenticated", message, options);
	if (status === 429) return new AccountError("rate_limited", message, options);
	if (status >= 500) return new AccountError("server_error", message, options);
	return new AccountError("request_failed", message || `HTTP ${status}`, options);
}

function parseAccountUser(raw: unknown, fallbackEmail?: string): AccountUser | null {
	const user = record(raw);
	const id = typeof user.id === "string" && user.id ? user.id : null;
	if (!id) return null;
	const email = typeof user.email === "string" && user.email ? user.email : fallbackEmail ?? "";
	const metadata = record(user.user_metadata);
	const displayName = typeof metadata.display_name === "string" && metadata.display_name.trim()
		? metadata.display_name.trim()
		: email ? email.split("@")[0]! : "";
	return { id, email, displayName };
}

function parseSession(data: unknown): AuthSession | null {
	const body = record(data);
	if (typeof body.access_token !== "string" || !body.access_token) return null;
	const user = parseAccountUser(body.user);
	if (!user) return null;
	const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
	const expiresIn = typeof body.expires_in === "number" && Number.isFinite(body.expires_in) ? body.expires_in : 3600;
	const expiresAt = typeof body.expires_at === "number" && Number.isFinite(body.expires_at)
		? body.expires_at * 1000
		: Date.now() + expiresIn * 1000;
	return { accessToken: body.access_token, refreshToken, expiresAt, user };
}

function normalizeTimestamp(value: unknown): string {
	if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
	if (typeof value === "string") {
		const ms = Date.parse(value);
		if (Number.isFinite(ms)) return new Date(ms).toISOString();
	}
	return typeof value === "string" ? value : new Date(0).toISOString();
}

function parseSyncRow(raw: unknown): SyncRecordRow | null {
	const row = record(raw);
	if (typeof row.collection !== "string" || typeof row.record_id !== "string") return null;
	if (typeof row.client_updated_at !== "string") return null;
	const deleted = row.deleted === true;
	return {
		collection: row.collection,
		record_id: row.record_id,
		payload: deleted ? null : row.payload ?? null,
		deleted,
		client_updated_at: normalizeTimestamp(row.client_updated_at),
		server_updated_at: typeof row.server_updated_at === "string" ? normalizeTimestamp(row.server_updated_at) : undefined,
		user_id: typeof row.user_id === "string" ? row.user_id : undefined,
	};
}

export class SupabaseTransport {
	readonly config: SupabaseTransportOptions["config"];
	private readonly fetchImpl: FetchLike;
	private readonly timeoutMs: number;
	private readonly now: () => number;

	constructor(options: SupabaseTransportOptions) {
		this.config = options.config;
		this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
		this.timeoutMs = options.timeoutMs ?? 25_000;
		this.now = options.now ?? (() => Date.now());
	}

	private async raw(path: string, options: { method?: string; body?: unknown; accessToken?: string | null; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<RawResponse> {
		if (!this.config.configured || !this.config.url || !this.config.anonKey) {
			throw new AccountError("not_configured", this.config.reason);
		}
		const url = `${this.config.url}${path}`;
		const headers: Record<string, string> = {
			apikey: this.config.anonKey,
			Authorization: `Bearer ${options.accessToken ?? this.config.anonKey}`,
			Accept: "application/json",
			...options.headers,
		};
		let body: string | undefined;
		if (options.body !== undefined) {
			headers["Content-Type"] = "application/json";
			body = JSON.stringify(options.body);
		}
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? this.timeoutMs);
		let response: Response;
		try {
			response = await this.fetchImpl(url, { method: options.method ?? "GET", headers, body, signal: controller.signal, cache: "no-store" });
		} catch (error) {
			throw new AccountError("network", error instanceof Error ? error.message : String(error), { cause: error });
		} finally {
			clearTimeout(timer);
		}
		const text = await response.text().catch(() => "");
		let data: unknown = null;
		if (text) {
			try { data = JSON.parse(text); } catch { data = { message: text.slice(0, 200) }; }
		}
		return { status: response.status, data, headers: response.headers };
	}

	private fail(context: RequestContext, response: RawResponse, data: unknown = response.data): never {
		const code = context === "rest" ? restErrorCode(response.status, response.headers, data) : null;
		if (code) throw code;
		throw authErrorFor(response.status, data, context);
	}

	// ── Auth ──────────────────────────────────────────────────────────────

	async signUp(input: { email: string; password: string; displayName: string }): Promise<{ session: AuthSession | null; user: AccountUser | null }> {
		const res = await this.raw("/auth/v1/signup", {
			method: "POST",
			body: { email: input.email, password: input.password, data: { display_name: input.displayName } },
		});
		if (res.status >= 400) {
			if (res.status === 422) {
				const lower = messageOf(res.data).toLowerCase();
				if (/already (been )?registered|already exists/.test(lower)) throw new AccountError("email_already_registered", messageOf(res.data), { status: res.status });
			}
			this.fail("auth", res);
		}
		const body = record(res.data);
		const session = parseSession(body);
		if (session) return { session, user: session.user };
		// Confirm-email projects return the user without a session.
		const rawUser = body.user ?? body;
		return { session: null, user: parseAccountUser(rawUser, input.email) };
	}

	async signInWithPassword(email: string, password: string): Promise<AuthSession> {
		const res = await this.raw("/auth/v1/token?grant_type=password", {
			method: "POST",
			body: { email, password },
			timeoutMs: 40_000,
		});
		if (res.status >= 400) this.fail("token", res);
		const session = parseSession(res.data);
		if (!session) throw new AccountError("auth_failed", "token response carried no session", { status: res.status });
		return session;
	}

	async refresh(refreshToken: string): Promise<AuthSession> {
		if (!refreshToken) throw new AccountError("session_expired");
		const res = await this.raw("/auth/v1/token?grant_type=refresh_token", {
			method: "POST",
			body: { refresh_token: refreshToken },
		});
		if (res.status >= 400) {
			if (res.status === 401 || res.status === 400) throw new AccountError("session_expired", messageOf(res.data), { status: res.status });
			this.fail("token", res);
		}
		const session = parseSession(res.data);
		if (!session) throw new AccountError("session_expired", "refresh response carried no session", { status: res.status });
		return session;
	}

	async signOut(accessToken: string): Promise<void> {
		const res = await this.raw("/auth/v1/logout", { method: "POST", accessToken });
		// An already-invalid token means the server session is gone: success.
		if (res.status >= 400 && res.status !== 401 && res.status !== 403 && res.status !== 404) this.fail("auth", res);
	}

	async getUser(accessToken: string): Promise<AccountUser> {
		let res: RawResponse;
		try {
			res = await this.raw("/auth/v1/user", { accessToken });
		} catch (error) {
			// getUser is called after auth; a network failure is not "session expired".
			if (error instanceof AccountError && error.code === "network") throw error;
			throw error;
		}
		if (res.status === 401 || res.status === 403) throw new AccountError("not_authenticated", messageOf(res.data), { status: res.status });
		if (res.status >= 400) this.fail("auth", res);
		const user = parseAccountUser(res.data);
		if (!user) throw new AccountError("auth_failed", "user response was malformed");
		return user;
	}

	// ── Profiles ──────────────────────────────────────────────────────────

	async getProfile(accessToken: string, userId: string): Promise<ProfileRow | null> {
		const res = await this.raw(`/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=id,email,display_name,created_at,updated_at`, { accessToken });
		if (res.status >= 400) this.fail("rest", res);
		const rows = Array.isArray(res.data) ? res.data : [];
		const row = record(rows[0]);
		if (typeof row.id !== "string") return null;
		return {
			id: row.id,
			email: typeof row.email === "string" ? row.email : null,
			display_name: typeof row.display_name === "string" ? row.display_name : null,
			created_at: typeof row.created_at === "string" ? row.created_at : undefined,
			updated_at: typeof row.updated_at === "string" ? row.updated_at : undefined,
		};
	}

	async updateDisplayName(accessToken: string, userId: string, displayName: string, email?: string): Promise<ProfileRow | null> {
		const body = { display_name: displayName, updated_at: new Date(this.now()).toISOString() };
		let res = await this.raw(`/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`, {
			method: "PATCH",
			accessToken,
			body,
			headers: { Prefer: "return=representation" },
		});
		if (res.status >= 400) this.fail("rest", res);
		let rows = Array.isArray(res.data) ? res.data : [];
		if (rows.length === 0) {
			// The signup trigger should have created the row; repair it if it is
			// missing (RLS allows inserting only the caller's own row).
			res = await this.raw("/rest/v1/profiles", {
				method: "POST",
				accessToken,
				body: { id: userId, email: email ?? null, ...body },
				headers: { Prefer: "resolution=merge-duplicates,return=representation" },
			});
			if (res.status >= 400) this.fail("rest", res);
			rows = Array.isArray(res.data) ? res.data : [];
		}
		const row = record(rows[0]);
		if (typeof row.id !== "string") return null;
		return { id: row.id, email: typeof row.email === "string" ? row.email : null, display_name: typeof row.display_name === "string" ? row.display_name : null };
	}

	// ── Sync records ──────────────────────────────────────────────────────

	async pushSyncRecords(accessToken: string, records: PushRecord[]): Promise<SyncRecordRow[]> {
		if (records.length === 0) return [];
		const res = await this.raw("/rest/v1/rpc/push_sync_records", {
			method: "POST",
			accessToken,
			body: { p_records: records },
			timeoutMs: 60_000,
		});
		if (res.status >= 400) this.fail("rest", res);
		if (!Array.isArray(res.data)) throw new AccountError("request_failed", "push_sync_records returned a non-array");
		const rows: SyncRecordRow[] = [];
		for (const raw of res.data) {
			const row = parseSyncRow(raw);
			if (row) rows.push(row);
		}
		return rows;
	}

	async pullSyncPage(accessToken: string, offset: number, limit: number = SYNC_PULL_PAGE_SIZE): Promise<SyncRecordRow[]> {
		const query = `select=collection,record_id,payload,deleted,client_updated_at,server_updated_at&order=collection.asc,record_id.asc&limit=${limit}&offset=${offset}`;
		const res = await this.raw(`/rest/v1/sync_records?${query}`, { accessToken, timeoutMs: 45_000 });
		if (res.status >= 400) this.fail("rest", res);
		if (!Array.isArray(res.data)) throw new AccountError("request_failed", "sync_records pull returned a non-array");
		const rows: SyncRecordRow[] = [];
		for (const raw of res.data) {
			const row = parseSyncRow(raw);
			if (row) rows.push(row);
		}
		return rows;
	}

	/** Pull every page (limit 500, offset paging) until a short page arrives. */
	async pullAllSyncRecords(accessToken: string): Promise<SyncRecordRow[]> {
		const rows: SyncRecordRow[] = [];
		const seen = new Set<string>();
		for (let page = 0; page < SYNC_MAX_PULL_PAGES; page++) {
			const offset = page * SYNC_PULL_PAGE_SIZE;
			const batch = await this.pullSyncPage(accessToken, offset, SYNC_PULL_PAGE_SIZE);
			for (const row of batch) {
				const key = `${row.collection}\u0000${row.record_id}`;
				if (seen.has(key)) continue;
				seen.add(key);
				rows.push(row);
			}
			if (batch.length < SYNC_PULL_PAGE_SIZE) return rows;
		}
		throw new AccountError("request_failed", "sync_records pull exceeded the page safety limit");
	}

	/** Pull the single `account.secrets/api_keys` row (the vault envelope). */
	async pullVaultRecord(accessToken: string): Promise<SyncRecordRow | null> {
		const query = "select=collection,record_id,payload,deleted,client_updated_at,server_updated_at&collection=eq.account.secrets&record_id=eq.api_keys&limit=1";
		const res = await this.raw(`/rest/v1/sync_records?${query}`, { accessToken });
		if (res.status >= 400) this.fail("rest", res);
		if (!Array.isArray(res.data)) throw new AccountError("request_failed", "vault row pull returned a non-array");
		const row = parseSyncRow(res.data[0]);
		return row ?? null;
	}
}

function restErrorCode(status: number, headers: Headers, data: unknown): AccountError | null {
	if (status === 401) return new AccountError("not_authenticated", messageOf(data), { status });
	if (status === 403) return new AccountError("not_authenticated", messageOf(data), { status });
	if (status === 429) return new AccountError("rate_limited", messageOf(data), { status, retryAfterMs: retryAfterMs(headers) });
	if (status >= 500) return new AccountError("server_error", messageOf(data), { status });
	return null;
}

export { authErrorFor as classifySupabaseError };
export type { AccountErrorCode };
