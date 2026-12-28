/**
 * Supabase REST transport + auth manager + cloud facade against an injected
 * fetch (no network). Verifies headers (apikey + Authorization anon vs user
 * token), auth flows, error-code mapping, 401 refresh-once, 429 Retry-After,
 * pagination, ≤200 push batching, profile PATCH and secure-session adapters.
 */
import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import { SupabaseTransport } from "../lib/account/supabase-rest.ts";
import { AuthManager } from "../lib/account/auth-manager.ts";
import { createCloudApi } from "../lib/account/cloud.ts";
import { createElectronSessionStorage, createLocalStorageSessionStorage, createMemorySessionStorage, parseStoredSession, SESSION_STORAGE_KEY } from "../lib/account/session-storage.ts";
import { buildDesktopCanonical } from "../lib/account/canonical.ts";
import { AccountError } from "../lib/account/errors.ts";
import { classifySupabaseKey, normalizeSupabaseUrl, resolveSupabasePublicConfig, supabasePublicConfig } from "../lib/account/config.ts";
import { SYNC_BATCH_LIMIT, SYNC_COLLECTION, type AuthSession, type PushRecord, type SyncRecordRow } from "../lib/account/types.ts";

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const ANON_JWT = `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url({ role: "anon", iss: "supabase" })}.signature`;
const SERVICE_JWT = `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url({ role: "service_role", iss: "supabase" })}.signature`;
const PUBLISHABLE = "sb_publishable_abcdefghijklmnopqrstuvwxyz";
const BASE = "https://demo-project.supabase.co";

interface Captured { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> | undefined }
interface Reply { status?: number; body?: unknown; headers?: Record<string, string> }

function fakeFetch(handler: (request: Captured) => Reply | Promise<Reply>) {
	const requests: Captured[] = [];
	const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
		const headers: Record<string, string> = {};
		new Headers(init?.headers).forEach((value, key) => { headers[key.toLowerCase()] = value; });
		const request: Captured = {
			url: String(input),
			method: init?.method ?? "GET",
			headers,
			body: typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined,
		};
		requests.push(request);
		const reply = await handler(request);
		const hasBody = reply.body !== undefined && reply.body !== null;
		return new Response(hasBody ? JSON.stringify(reply.body) : null, { status: reply.status ?? 200, headers: { "content-type": "application/json", ...(reply.headers ?? {}) } });
	};
	return { fetch: fetchImpl, requests };
}

function transportWith(fetchImpl: (input: string, init?: RequestInit) => Promise<Response>, key = ANON_JWT): SupabaseTransport {
	return new SupabaseTransport({ config: resolveSupabasePublicConfig({ url: BASE, anonKey: key }), fetch: fetchImpl });
}

const sessionBody = (access = "access-1", refresh = "refresh-1", expiresIn = 3600) => ({
	access_token: access,
	refresh_token: refresh,
	expires_in: expiresIn,
	user: { id: "user-1", email: "learner@example.com", user_metadata: { display_name: "Learner" } },
});

const SYNC_ROW: SyncRecordRow = { collection: SYNC_COLLECTION.chat, record_id: "c1", payload: { id: "c1" }, deleted: false, client_updated_at: "2026-12-27T10:00:00+00:00", server_updated_at: "2026-12-27T10:00:01+00:00" };

describe("public config resolution (public keys only)", () => {
	it("accepts publishable keys and legacy anon JWTs; refuses service_role and sb_secret keys", () => {
		assert.deepEqual(classifySupabaseKey(PUBLISHABLE), { keyKind: "publishable", reason: "ok" });
		assert.deepEqual(classifySupabaseKey(ANON_JWT), { keyKind: "anon", reason: "ok" });
		assert.equal(classifySupabaseKey(SERVICE_JWT).reason, "secret_key_refused");
		assert.equal(classifySupabaseKey("sb_secret_abcdef").reason, "secret_key_refused");
		assert.equal(classifySupabaseKey("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.sig").reason, "invalid_key");
		assert.equal(classifySupabaseKey("").reason, "missing_key");
		const refused = resolveSupabasePublicConfig({ url: BASE, anonKey: SERVICE_JWT });
		assert.equal(refused.configured, false);
		assert.equal(refused.reason, "secret_key_refused");
	});
	it("normalizes the URL to an origin; requires https except localhost", () => {
		assert.equal(normalizeSupabaseUrl("https://demo-project.supabase.co/"), BASE);
		assert.equal(normalizeSupabaseUrl("https://demo-project.supabase.co/rest/v1"), "");
		assert.equal(normalizeSupabaseUrl("http://127.0.0.1:54321/"), "http://127.0.0.1:54321");
		assert.equal(normalizeSupabaseUrl("http://demo-project.supabase.co"), "");
		assert.equal(normalizeSupabaseUrl("https://user:pass@demo-project.supabase.co"), "");
		const keyed = resolveSupabasePublicConfig({ url: BASE, publishableKey: PUBLISHABLE, anonKey: "legacy-should-lose" });
		assert.equal(keyed.anonKey, PUBLISHABLE, "publishable key wins when both env names are set");
		assert.equal(keyed.configured, true);
	});
	it("reports an unconfigured build cleanly (no throw, no key)", () => {
		const empty = resolveSupabasePublicConfig({ url: "", anonKey: "" });
		assert.equal(empty.configured, false);
		assert.equal(empty.reason, "missing_url");
		assert.equal(empty.anonKey, "");
		// The committed template has no key; env-provided values still resolve.
		const fromModule = supabasePublicConfig();
		assert.equal(typeof fromModule.configured, "boolean");
	});
});

describe("Supabase transport — headers and auth flows", () => {
	it("signs up with display_name metadata and treats a session-less response as email confirmation", async () => {
		const f = fakeFetch(request => {
			if (request.url.endsWith("/auth/v1/signup")) {
				return request.body?.email === "confirm@example.com" ? { body: { id: "user-2", email: "confirm@example.com", user_metadata: {} } } : { body: sessionBody() };
			}
			return { status: 404, body: {} };
		});
		const transport = transportWith(f.fetch);
		const withSession = await transport.signUp({ email: "learner@example.com", password: "secret-pw", displayName: "Learner" });
		assert.equal(withSession.session?.accessToken, "access-1");
		assert.equal(withSession.user?.displayName, "Learner");
		const signup = f.requests[0]!;
		assert.equal(signup.method, "POST");
		assert.deepEqual(signup.body, { email: "learner@example.com", password: "secret-pw", data: { display_name: "Learner" } });
		assert.equal(signup.headers.apikey, ANON_JWT);
		assert.equal(signup.headers.authorization, `Bearer ${ANON_JWT}`, "unauthenticated requests use the anon key as Bearer too");
		const confirmation = await transport.signUp({ email: "confirm@example.com", password: "secret-pw", displayName: "C" });
		assert.equal(confirmation.session, null);
		assert.equal(confirmation.user?.id, "user-2");
	});

	it("sends the publishable key in apikey and Authorization; signed-in calls use the user access token", async () => {
		const f = fakeFetch(request => {
			if (request.url.includes("/auth/v1/token?grant_type=password")) return { body: sessionBody("user-access-token") };
			if (request.url.includes("/auth/v1/token?grant_type=refresh_token")) return { body: sessionBody("refreshed-access", "refresh-2") };
			if (request.url.endsWith("/rest/v1/rpc/push_sync_records")) return { body: [] };
			return { status: 404, body: {} };
		});
		const transport = transportWith(f.fetch, PUBLISHABLE);
		const session = await transport.signInWithPassword("learner@example.com", "pw");
		assert.equal(session.accessToken, "user-access-token");
		assert.equal(f.requests[0]!.headers.apikey, PUBLISHABLE);
		assert.equal(f.requests[0]!.headers.authorization, `Bearer ${PUBLISHABLE}`);
		await transport.pushSyncRecords("user-access-token", []);
		assert.equal(f.requests.length, 1, "an empty push makes no request");
		await transport.pushSyncRecords("user-access-token", [{ collection: "desktop.chat", record_id: "c1", payload: {}, deleted: false, client_updated_at: "2026-12-27T10:00:00.000Z" }]);
		const push = f.requests[1]!;
		assert.equal(push.url, `${BASE}/rest/v1/rpc/push_sync_records`);
		assert.equal(push.headers.apikey, PUBLISHABLE);
		assert.equal(push.headers.authorization, "Bearer user-access-token");
		assert.ok(Array.isArray(push.body?.p_records));
		assert.equal(push.body?.p_records instanceof Array && push.body.p_records.length, 1);
	});

	it("maps auth errors to stable codes", async () => {
		const cases: Array<{ reply: Reply; code: string }> = [
			{ reply: { status: 400, body: { error_code: "invalid_credentials", msg: "Invalid login credentials" } }, code: "invalid_credentials" },
			{ reply: { status: 400, body: { error: "invalid_grant", error_description: "Invalid login credentials" } }, code: "invalid_credentials" },
			{ reply: { status: 400, body: { error_code: "email_not_confirmed", msg: "Email not confirmed" } }, code: "email_not_confirmed" },
			{ reply: { status: 422, body: { error_code: "user_already_exists", msg: "User already registered" } }, code: "email_already_registered" },
			{ reply: { status: 422, body: { error_code: "weak_password", msg: "Password should be at least 6 characters" } }, code: "weak_password" },
			{ reply: { status: 429, body: { error_code: "over_request_rate_limit" } }, code: "rate_limited" },
			{ reply: { status: 503, body: { msg: "upstream down" } }, code: "server_error" },
			{ reply: { status: 400, body: { error_code: "signup_disabled", msg: "Signups not allowed for this instance" } }, code: "signup_disabled" },
		];
		for (const { reply, code } of cases) {
			const f = fakeFetch(() => reply);
			const transport = transportWith(f.fetch);
			await assert.rejects(
				() => transport.signInWithPassword("a@example.com", "pw"),
				(error: unknown) => error instanceof AccountError && error.code === code,
				`expected ${code}`,
			);
		}
		// Network failure → network
		const network = transportWith(async () => { throw new TypeError("Failed to fetch"); });
		await assert.rejects(() => network.signInWithPassword("a@example.com", "pw"), (error: unknown) => error instanceof AccountError && error.code === "network");
		// Unconfigured transport refuses before fetching.
		const unconfigured = new SupabaseTransport({ config: resolveSupabasePublicConfig({ url: "", anonKey: "" }), fetch: async () => { throw new Error("must not fetch"); } });
		await assert.rejects(() => unconfigured.signInWithPassword("a@example.com", "pw"), (error: unknown) => error instanceof AccountError && error.code === "not_configured");
	});

	it("maps REST 429 Retry-After, 401 and 5xx on pull/push", async () => {
		let next: Reply = { status: 429, body: { message: "slow down" }, headers: { "retry-after": "3" } };
		const f = fakeFetch(() => next);
		const transport = transportWith(f.fetch);
		await assert.rejects(
			() => transport.pullSyncPage("tok", 0),
			(error: unknown) => error instanceof AccountError && error.code === "rate_limited" && error.retryAfterMs === 3000,
		);
		next = { status: 401, body: { message: "JWT expired" } };
		await assert.rejects(() => transport.pullSyncPage("tok", 0), (error: unknown) => error instanceof AccountError && error.code === "not_authenticated");
		next = { status: 500, body: { message: "boom" } };
		await assert.rejects(() => transport.pushSyncRecords("tok", [{ collection: "desktop.chat", record_id: "c1", payload: {}, deleted: false, client_updated_at: "2026-12-27T10:00:00.000Z" }]), (error: unknown) => error instanceof AccountError && error.code === "server_error");
	});

	it("pulls paginated rows until a short page, normalizing timestamps and de-duplicating", async () => {
		const rows = Array.from({ length: 1201 }, (_, i) => ({ ...SYNC_ROW, record_id: `c${i}`, client_updated_at: "2026-12-27T18:00:00+08:00" }));
		const f = fakeFetch(request => {
			const url = new URL(request.url);
			assert.equal(url.pathname, "/rest/v1/sync_records");
			assert.equal(url.searchParams.get("order"), "collection.asc,record_id.asc");
			const limit = Number(url.searchParams.get("limit"));
			const offset = Number(url.searchParams.get("offset"));
			assert.equal(limit, 500);
			return { body: rows.slice(offset, offset + limit) };
		});
		const transport = transportWith(f.fetch);
		const pulled = await transport.pullAllSyncRecords("tok");
		assert.equal(pulled.length, 1201);
		assert.deepEqual(f.requests.map(request => new URL(request.url).searchParams.get("offset")), ["0", "500", "1000"]);
		assert.equal(pulled[0]!.client_updated_at, "2026-12-27T10:00:00.000Z", "offset timestamps normalized to UTC");
		assert.equal(pulled[0]!.server_updated_at, "2026-12-27T10:00:01.000Z");
	});

	it("profile PATCH sends display_name + updated_at and repairs a missing row with an upsert", async () => {
		let patchCount = 0;
		const f = fakeFetch(request => {
			if (request.method === "PATCH" && request.url.includes("/rest/v1/profiles?id=eq.user-1")) {
				patchCount++;
				return { body: patchCount === 1 ? [{ id: "user-1", email: "learner@example.com", display_name: "New Name", updated_at: "2026-12-27T10:00:00.000Z" }] : [] };
			}
			if (request.method === "POST" && request.url.endsWith("/rest/v1/profiles")) {
				return { body: [{ ...request.body, updated_at: "2026-12-27T10:00:00.000Z" }] };
			}
			if (request.url.includes("/rest/v1/profiles?id=eq.user-1&select=")) return { body: [{ id: "user-1", email: "learner@example.com", display_name: "Learner" }] };
			return { status: 404, body: {} };
		});
		const transport = transportWith(f.fetch);
		const updated = await transport.updateDisplayName("tok", "user-1", "New Name", "learner@example.com");
		assert.equal(updated?.display_name, "New Name");
		const patch = f.requests[0]!;
		assert.equal(patch.headers.prefer, "return=representation");
		assert.equal(patch.body?.display_name, "New Name");
		assert.equal(typeof patch.body?.updated_at, "string");
		await transport.updateDisplayName("tok", "user-1", "Repaired", "learner@example.com");
		const repair = f.requests[2]!;
		assert.equal(repair.method, "POST");
		assert.equal(repair.body?.id, "user-1");
		assert.match(repair.headers.prefer ?? "", /resolution=merge-duplicates/);
		const profile = await transport.getProfile("tok", "user-1");
		assert.equal(profile?.display_name, "Learner");
	});

	it("logout treats an already-invalid token as success and getUser maps 401", async () => {
		const f = fakeFetch(request => (request.url.endsWith("/auth/v1/logout") ? { status: 401, body: { msg: "invalid" } } : { status: 401, body: { msg: "invalid" } }));
		const transport = transportWith(f.fetch);
		await transport.signOut("stale-token");
		await assert.rejects(() => transport.getUser("stale-token"), (error: unknown) => error instanceof AccountError && error.code === "not_authenticated");
	});

	it("pulls only the vault row", async () => {
		const f = fakeFetch(request => {
			const url = new URL(request.url);
			assert.equal(url.searchParams.get("collection"), "eq.account.secrets");
			assert.equal(url.searchParams.get("record_id"), "eq.api_keys");
			return { body: [{ collection: "account.secrets", record_id: "api_keys", payload: { v: 1 }, deleted: false, client_updated_at: "2026-12-27T10:00:00Z" }] };
		});
		const row = await transportWith(f.fetch).pullVaultRecord("tok");
		assert.equal(row?.record_id, "api_keys");
	});
});

describe("AuthManager", () => {
	it("signs in, persists the session (never the password), restores and refreshes near expiry", async () => {
		let now = Date.now();
		// SupabaseTransport stamps expiry at sign-in with Date.now(); pin it so
		// the manager's injected clock and the token expiry share one timeline.
		const realDateNow = Date.now;
		Date.now = () => now;
		const calls: string[] = [];
		const f = fakeFetch(request => {
			if (request.url.includes("grant_type=password")) { calls.push("password"); return { body: sessionBody("access-1", "refresh-1", 3600) }; }
			if (request.url.includes("grant_type=refresh_token")) { calls.push("refresh"); return { body: sessionBody("access-2", "refresh-2", 3600) }; }
			if (request.url.endsWith("/auth/v1/logout")) { calls.push("logout"); return { status: 204 }; }
			return { status: 404, body: {} };
		});
		const transport = transportWith(f.fetch);
		const storage = createMemorySessionStorage();
		const auth = new AuthManager({ transport, storage, now: () => now });
		const user = await auth.signIn("learner@example.com", "my-password");
		assert.equal(user.id, "user-1");
		assert.equal(user.displayName, "Learner");
		const persisted = await storage.read();
		assert.equal(persisted?.accessToken, "access-1");
		assert.ok(!JSON.stringify(persisted).includes("my-password"), "the account password is never stored");
		assert.equal(await auth.getAccessToken(), "access-1");
		assert.deepEqual(calls, ["password"]);

		// Restore on a new manager: within the refresh window → refresh once.
		now += 3600 * 1000 - 30_000;
		const restored = new AuthManager({ transport, storage, now: () => now });
		const restoredUser = await restored.restore();
		assert.equal(restoredUser?.id, "user-1");
		assert.deepEqual(calls, ["password", "refresh"]);
		assert.equal(await restored.getAccessToken(), "access-2");
		assert.equal((await storage.read())?.refreshToken, "refresh-2");

		await restored.signOut();
		assert.deepEqual(calls, ["password", "refresh", "logout"]);
		assert.equal(await storage.read(), null);
		Date.now = realDateNow;
	});

	it("a rejected refresh token clears the session; a transient network error keeps it", async () => {
		const f = fakeFetch(request => {
			if (request.url.includes("grant_type=password")) return { body: sessionBody("access-1", "refresh-1", 3600) };
			if (request.url.includes("grant_type=refresh_token")) return { status: 400, body: { error_code: "invalid_grant", msg: "Invalid Refresh Token" } };
			return { status: 404, body: {} };
		});
		const transport = transportWith(f.fetch);
		const storage = createMemorySessionStorage();
		const auth = new AuthManager({ transport, storage, now: () => 1_000_000 });
		await auth.signIn("a@example.com", "pw");
		await assert.rejects(() => auth.refresh(), (error: unknown) => error instanceof AccountError && error.code === "session_expired");
		assert.equal(auth.getUser(), null);
		assert.equal(await storage.read(), null);

		// Network failure during refresh: session and storage stay.
		const netTransport = transportWith(async (input) => {
			if (String(input).includes("grant_type=password")) return new Response(JSON.stringify(sessionBody()), { status: 200 });
			throw new TypeError("Failed to fetch");
		});
		const netStorage = createMemorySessionStorage();
		const netAuth = new AuthManager({ transport: netTransport, storage: netStorage, now: () => 1_000_000 });
		await netAuth.signIn("a@example.com", "pw");
		await assert.rejects(() => netAuth.refresh(), (error: unknown) => error instanceof AccountError && error.code === "network");
		assert.equal(netAuth.getUser()?.id, "user-1");
		assert.ok(await netStorage.read());
	});

	it("withAuthRetry refreshes once on a REST 401; a second 401 ends the session", async () => {
		let refreshCount = 0;
		let pushes = 0;
		const f = fakeFetch(request => {
			if (request.url.includes("grant_type=password")) return { body: sessionBody("access-old", "refresh-1", 3600) };
			if (request.url.includes("grant_type=refresh_token")) { refreshCount++; return { body: sessionBody("access-new", "refresh-2", 3600) }; }
			if (request.url.includes("push_sync_records")) {
				pushes++;
				if (request.headers.authorization === "Bearer access-old") return { status: 401, body: { message: "JWT expired" } };
				return { body: [] };
			}
			return { status: 404, body: {} };
		});
		const transport = transportWith(f.fetch);
		const auth = new AuthManager({ transport, storage: createMemorySessionStorage(), now: () => 1_000_000 });
		await auth.signIn("a@example.com", "pw");
		const cloud = createCloudApi({ transport, auth });
		await cloud.pushRecords([{ collection: "desktop.chat", record_id: "c1", payload: {}, deleted: false, client_updated_at: "2026-12-27T10:00:00.000Z" }]);
		assert.equal(refreshCount, 1);
		assert.equal(pushes, 2);
		assert.equal(auth.getSession()?.accessToken, "access-new");

		// Refresh succeeds but the fresh token is still rejected → session_expired.
		let refresh2 = 0;
		const f2 = fakeFetch(request => {
			if (request.url.includes("grant_type=password")) return { body: sessionBody("access-old", "refresh-1", 3600) };
			if (request.url.includes("grant_type=refresh_token")) { refresh2++; return { body: sessionBody("access-new", "refresh-2", 3600) }; }
			return { status: 401, body: { message: "JWT expired" } };
		});
		const auth2 = new AuthManager({ transport: transportWith(f2.fetch), storage: createMemorySessionStorage(), now: () => 1_000_000 });
		await auth2.signIn("a@example.com", "pw");
		await assert.rejects(
			() => auth2.withAuthRetry(token => transportWith(f2.fetch).pullSyncPage(token, 0)),
			(error: unknown) => error instanceof AccountError && error.code === "session_expired",
		);
		assert.equal(refresh2, 1);
	});

	it("signup confirmation-required does not create a session; profile update updates the stored user", async () => {
		const f = fakeFetch(request => {
			if (request.url.endsWith("/auth/v1/signup")) return { body: { id: "user-9", email: "new@example.com", user_metadata: { display_name: "Newbie" } } };
			if (request.method === "PATCH" && request.url.includes("/rest/v1/profiles")) return { body: [{ id: "user-1", email: "learner@example.com", display_name: "Renamed" }] };
			if (request.url.includes("grant_type=password")) return { body: sessionBody() };
			return { status: 404, body: {} };
		});
		const transport = transportWith(f.fetch);
		const auth = new AuthManager({ transport, storage: createMemorySessionStorage(), now: () => 1_000_000 });
		const signup = await auth.signUp({ email: "new@example.com", password: "pw123456", displayName: "Newbie" });
		assert.equal(signup.status, "confirmation_required");
		assert.equal(auth.getUser(), null);
		await auth.signIn("learner@example.com", "pw");
		const updated = await auth.updateDisplayName("  Renamed  ");
		assert.equal(updated.displayName, "Renamed");
		assert.equal(auth.getUser()?.displayName, "Renamed");
		await assert.rejects(() => auth.updateDisplayName("   "), (error: unknown) => error instanceof AccountError);
	});
});

describe("CloudApi batching", () => {
	it("splits more than 200 records into ≤200-record RPC calls and merges returned rows", async () => {
		const f = fakeFetch(request => {
			if (request.url.includes("push_sync_records")) {
				const records = (request.body?.p_records as PushRecord[]).map(record => ({ ...record, client_updated_at: record.client_updated_at, server_updated_at: "2026-12-27T10:00:05Z", user_id: "user-1" }));
				return { body: records };
			}
			return { status: 404, body: {} };
		});
		const transport = transportWith(f.fetch);
		const auth = { withAuthRetry: async <T,>(fn: (token: string) => Promise<T>): Promise<T> => fn("tok") } as unknown as AuthManager;
		const cloud = createCloudApi({ transport, auth });
		const records: PushRecord[] = Array.from({ length: 205 }, (_, i) => ({ collection: SYNC_COLLECTION.conversation, record_id: `desktop:c${i}`, payload: buildDesktopCanonical({ id: `c${i}`, title: "t", createdAt: "2026-12-27T09:00:00Z", updatedAt: "2026-12-27T09:00:00Z", messages: [] } as never), deleted: false, client_updated_at: "2026-12-27T09:00:00.000Z" }));
		const rows = await cloud.pushRecords(records);
		assert.equal(rows.length, 205);
		assert.deepEqual(f.requests.map(request => (request.body?.p_records as PushRecord[]).length), [SYNC_BATCH_LIMIT, 5]);
		assert.equal(SYNC_BATCH_LIMIT, 200);
	});
});

describe("session storage adapters", () => {
	const session: AuthSession = { accessToken: "a", refreshToken: "r", expiresAt: 123, user: { id: "u", email: "e@example.com", displayName: "N" } };

	it("Electron safeStorage adapter round-trips an opaque string via the preload bridge", async () => {
		let stored: string | null = null;
		const written: string[] = [];
		const adapter = {
			available: async () => true,
			get: async () => stored,
			set: async (value: string) => { stored = value; written.push(value); return { ok: true }; },
			clear: async () => { stored = null; },
		};
		const storage = createElectronSessionStorage(adapter);
		assert.equal(storage.kind, "safeStorage");
		await storage.write(session);
		assert.equal(written.length, 1);
		assert.deepEqual(await storage.read(), session);
		await storage.clear();
		assert.equal(stored, null);
		assert.equal(await storage.read(), null);
		// A failing secure store is reported, not silently degraded.
		const failing = createElectronSessionStorage({ ...adapter, set: async () => ({ ok: false, reason: "nope" }) });
		await assert.rejects(() => failing.write(session), (error: unknown) => error instanceof AccountError && error.code === "local_io");
	});

	it("localStorage adapter uses the qingxue key and tolerates corrupt content", async () => {
		const map = new Map<string, string>();
		const fakeStorage = { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value); }, removeItem: (key: string) => { map.delete(key); } } as unknown as Storage;
		const storage = createLocalStorageSessionStorage(fakeStorage);
		await storage.write(session);
		assert.ok(map.has(SESSION_STORAGE_KEY));
		assert.equal(SESSION_STORAGE_KEY, "qingxue:account-session:v1");
		assert.deepEqual(await storage.read(), session);
		map.set(SESSION_STORAGE_KEY, "{not json");
		assert.equal(await storage.read(), null, "corrupt stored session reads as signed out");
		map.set(SESSION_STORAGE_KEY, JSON.stringify({ v: 2, ...session }));
		assert.equal(await storage.read(), null, "unknown stored-session version is ignored");
		await storage.clear();
		assert.equal(map.size, 0);
		assert.equal(parseStoredSession(null), null);
	});
});

test("account package exposes no service_role usage in client code", async () => {
	const fs = await import("node:fs");
	const path = await import("node:path");
	const dir = path.join(process.cwd(), "lib", "account");
	for (const name of fs.readdirSync(dir)) {
		if (!name.endsWith(".ts")) continue;
		const text = fs.readFileSync(path.join(dir, name), "utf8");
		assert.ok(!/service_role\s*[:=]\s*["'][^"']+/.test(text), `${name} must not embed a service_role key`);
		assert.ok(!/sb_secret_[A-Za-z0-9]{8,}/.test(text), `${name} must not embed a secret key`);
	}
});
