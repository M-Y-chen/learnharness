/**
 * /api/account/* route handlers over the REAL local adapters with a temp
 * LH_DATA_DIR / LH_AUTH_FILE (framework-free Request/Response, the existing
 * route-test precedent). The Electron proxy/desktop-access gate covers these
 * routes automatically; handlers additionally validate every body.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "qingxue-account-routes-"));
const DATA = path.join(ROOT, "data");
const AUTH = path.join(ROOT, "auth.json");
process.env.LH_DATA_DIR = DATA;
process.env.LH_AUTH_FILE = AUTH;
delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

const { PATHS, SETTINGS_FILE } = await import("../config.ts");
const configRoute = await import("../app/api/account/config/route.ts");
const syncStateRoute = await import("../app/api/account/sync-state/route.ts");
const clearRoute = await import("../app/api/account/clear-local/route.ts");
const chatsRoute = await import("../app/api/account/local/chats/route.ts");
const chatsApplyRoute = await import("../app/api/account/local/chats/apply/route.ts");
const settingsRoute = await import("../app/api/account/local/settings/route.ts");
const graphRoute = await import("../app/api/account/local/graph/route.ts");
const secretsRoute = await import("../app/api/account/local/secrets/route.ts");
const { buildMockAnonJwt } = await import("./account-test-helpers.ts");

function post(body: unknown): Request {
	return new Request("http://localhost/api/account/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
function put(body: unknown): Request {
	return new Request("http://localhost/api/account/test", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
const makeChat = (id: string, updatedAt: string, extra: Record<string, unknown> = {}) => ({ id, title: `Chat ${id}`, createdAt: updatedAt, updatedAt, messages: [], version: 2, ...extra });

before(() => {
	fs.mkdirSync(path.join(DATA, "chats"), { recursive: true });
	fs.mkdirSync(path.join(DATA, "graph"), { recursive: true });
});
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

describe("/api/account/config", () => {
	it("reports an unconfigured build and then the env-provided public config; refuses service_role", async () => {
		// The repository may ship either the empty template or the public config
		// of the official release build (URL + publishable key, public by
		// design). Assert against whichever is embedded, then prove env override.
		const embedded = JSON.parse(
			fs.readFileSync(path.resolve(import.meta.dirname, "..", "lib", "account", "public-config.json"), "utf8"),
		) as { url?: string; anonKey?: string };
		const embeddedPublishable = String(embedded.anonKey ?? "").startsWith("sb_publishable_");
		const embeddedAnon = String(embedded.anonKey ?? "").startsWith("eyJ");
		const embeddedConfigured = Boolean(embedded.url) && (embeddedPublishable || embeddedAnon);

		let res = await configRoute.GET();
		let body = await res.json() as { configured: boolean; reason: string; url: string; anonKey: string; keyKind: string };
		assert.equal(body.configured, embeddedConfigured);
		if (embeddedConfigured) {
			assert.equal(body.url, embedded.url);
			assert.equal(body.keyKind, embeddedPublishable ? "publishable" : "anon");
			assert.equal(body.anonKey, embedded.anonKey);
		} else {
			assert.equal(body.anonKey, "");
		}
		assert.equal(res.headers.get("cache-control"), "no-store");

		process.env.NEXT_PUBLIC_SUPABASE_URL = "https://demo-project.supabase.co/";
		process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = buildMockAnonJwt();
		res = await configRoute.GET();
		body = await res.json() as typeof body;
		assert.equal(body.configured, true);
		assert.equal(body.keyKind, "anon");
		assert.equal(body.url, "https://demo-project.supabase.co");
		assert.ok(body.anonKey.startsWith("eyJ"));

		process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = buildMockAnonJwt("service_role");
		res = await configRoute.GET();
		body = await res.json() as typeof body;
		assert.equal(body.configured, false);
		assert.equal(body.reason, "secret_key_refused");
		assert.equal(body.anonKey, "", "a refused key is not echoed back");
		delete process.env.NEXT_PUBLIC_SUPABASE_URL;
		delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
	});
});

describe("/api/account/sync-state + clear-local", () => {
	it("reads an absent binding, writes metadata, rejects corrupt metadata and surfaces local errors", async () => {
		let res = await syncStateRoute.GET();
		let body = await res.json() as { meta: unknown; summary: { chats: number; boundUserId?: string } };
		assert.equal(body.meta, null);
		assert.equal(body.summary.chats, 0);

		const meta = { version: 1, userId: "user-1", email: "a@example.com", boundAt: "2026-12-27T10:00:00.000Z", records: {} };
		res = await syncStateRoute.PUT(put(meta));
		assert.equal(res.status, 200);
		assert.equal((await res.json() as { meta: { userId: string } }).meta.userId, "user-1");
		res = await syncStateRoute.GET();
		body = await res.json() as typeof body;
		assert.equal(body.summary.boundUserId, "user-1");

		// Bad shapes are 500 with a stable error code (never a silent reset of the binding).
		res = await syncStateRoute.PUT(put({ version: 5, records: {} }));
		assert.equal(res.status, 500);
		assert.equal((await res.json() as { error: string }).error, "local_io");
		fs.writeFileSync(path.join(DATA, ".account-sync.json"), "{corrupt");
		res = await syncStateRoute.GET();
		assert.equal(res.status, 500);
		assert.equal((await res.json() as { error: string }).error, "local_io");
		fs.rmSync(path.join(DATA, ".account-sync.json"));
	});

	it("clear-local wipes account-bound data and auth.json", async () => {
		fs.writeFileSync(path.join(DATA, "chats", "c1.json"), JSON.stringify(makeChat("c1", "2026-12-27T10:00:00.000Z")));
		fs.writeFileSync(path.join(DATA, "graph", "nodes.jsonl"), "{}\n");
		fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, general: { language: "zh-CN" } }));
		fs.writeFileSync(AUTH, JSON.stringify({ DEEPSEEK_API_KEY: "sk-old" }));
		fs.writeFileSync(path.join(DATA, ".account-sync.json"), JSON.stringify({ version: 1, userId: "old", records: {} }));
		const res = await clearRoute.POST(post({}));
		assert.equal(res.status, 200);
		const body = await res.json() as { cleared: string[] };
		assert.ok(body.cleared.includes("chats"));
		assert.equal(fs.existsSync(AUTH), false);
		assert.equal(fs.existsSync(path.join(DATA, ".account-sync.json")), false);
		assert.equal(fs.existsSync(SETTINGS_FILE), false);
		assert.equal(fs.existsSync(path.join(DATA, "graph", "nodes.jsonl")), false);
	});
});

describe("/api/account/local/*", () => {
	it("chats: list, read one, apply a write and reject malformed bodies", async () => {
		fs.writeFileSync(path.join(DATA, "chats", "c1.json"), JSON.stringify(makeChat("c1", "2026-12-27T10:00:00.000Z")));
		let res = await chatsRoute.GET(new Request("http://localhost/api/account/local/chats"));
		let body = await res.json() as { records: Array<{ id: string; updatedAt: string; hash: string }> };
		assert.deepEqual(body.records.map(record => record.id), ["c1"]);
		res = await chatsRoute.GET(new Request("http://localhost/api/account/local/chats?id=c1"));
		assert.equal((await res.json() as { record: { title: string } }).record.title, "Chat c1");
		res = await chatsRoute.GET(new Request("http://localhost/api/account/local/chats?id=missing"));
		assert.equal((await res.json() as { record: unknown }).record, null);

		const newer = makeChat("c1", "2026-12-27T11:00:00.000Z", { title: "Updated remotely" });
		res = await chatsApplyRoute.POST(post({ writes: [{ id: "c1", payload: newer, deleted: false, clientUpdatedAt: "2026-12-27T11:00:00.000Z", baseUpdatedAt: "2026-12-27T10:00:00.000Z" }, { id: "bad id", deleted: true, baseUpdatedAt: null }] }));
		assert.equal(res.status, 200);
		const results = (await res.json() as { results: Array<{ key: string; applied: boolean }> }).results;
		assert.deepEqual(results.map(result => result.key), ["c1"], "invalid writes are dropped before apply");
		assert.equal(results[0]!.applied, true);
		assert.equal(JSON.parse(fs.readFileSync(path.join(DATA, "chats", "c1.json"), "utf8")).title, "Updated remotely");

		res = await chatsApplyRoute.POST(new Request("http://localhost/api/account/local/chats/apply", { method: "POST", headers: { "content-type": "application/json" }, body: "{bad" }));
		assert.equal(res.status, 400);
		assert.equal((await res.json() as { error: string }).error, "request_failed");
	});

	it("settings: GET snapshot, POST apply with base hash, malformed body rejected", async () => {
		fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, general: { language: "zh-CN" }, agent: { prompts: { "a.md": true } }, customProvider: { credentialBindingId: "abcdefabcdefabcdefabcdefabcdefab" } }));
		let res = await settingsRoute.GET();
		const snapshot = await res.json() as { exists: boolean; payload: Record<string, unknown>; hash: string };
		assert.equal(snapshot.exists, true);
		assert.equal(JSON.stringify(snapshot.payload).includes("abcdefabcdefabcdefabcdefabcdefab"), false);
		assert.equal(JSON.stringify(snapshot.payload).includes("prompts"), false);

		res = await settingsRoute.POST(post({ payload: { version: 1, general: { language: "en" } }, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseHash: snapshot.hash }));
		assert.equal(res.status, 200);
		assert.equal((await res.json() as { result: { applied: boolean } }).result.applied, true);
		const stored = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
		assert.equal(stored.general.language, "en");
		assert.equal(stored.customProvider.credentialBindingId, "abcdefabcdefabcdefabcdefabcdefab", "local device field preserved");

		res = await settingsRoute.POST(post({ payload: "nope", clientUpdatedAt: "x" }));
		assert.equal(res.status, 400);
	});

	it("graph: list excludes sources.json; read one; apply writes and refuses excluded paths", async () => {
		fs.writeFileSync(path.join(DATA, "graph", "nodes.jsonl"), '{"id":"n1"}\n');
		fs.writeFileSync(path.join(DATA, "graph", "sources.json"), '{"local":"/private"}');
		let res = await graphRoute.GET(new Request("http://localhost/api/account/local/graph"));
		let body = await res.json() as { files: Array<{ path: string; hash: string }> };
		assert.deepEqual(body.files.map(file => file.path), ["nodes.jsonl"]);
		res = await graphRoute.GET(new Request("http://localhost/api/account/local/graph?path=nodes.jsonl"));
		assert.equal((await res.json() as { content: string }).content, '{"id":"n1"}\n');
		res = await graphRoute.GET(new Request("http://localhost/api/account/local/graph?path=sources.json"));
		assert.equal((await res.json() as { content: null }).content, null);

		res = await graphRoute.POST(post({ writes: [
			{ path: "chains.jsonl", content: '{"id":"c1"}\n', deleted: false, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseHash: null },
			{ path: "sources.json", content: "{}", deleted: false, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseHash: null },
			{ path: "../escape", content: "x", deleted: false, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseHash: null },
		] }));
		const results = (await res.json() as { results: Array<{ key: string; applied: boolean }> }).results;
		assert.deepEqual(results.map(result => [result.key, result.applied]), [["chains.jsonl", true], ["sources.json", false], ["../escape", false]]);
		assert.equal(fs.readFileSync(path.join(DATA, "graph", "chains.jsonl"), "utf8"), '{"id":"c1"}\n');
		assert.equal(fs.readFileSync(path.join(DATA, "graph", "sources.json"), "utf8"), '{"local":"/private"}', "excluded file untouched");
	});

	it("secrets: GET API-key map; POST merges/removes vault keys, preserving reserved records; malformed body rejected", async () => {
		fs.writeFileSync(AUTH, JSON.stringify({ DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-openai", LH_CUSTOM_AUTH_BINDING: '{"kind":"x"}' }));
		let res = await secretsRoute.GET();
		let snapshot = await res.json() as { keys: Record<string, string>; hash: string; exists: boolean };
		assert.deepEqual(snapshot.keys, { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-openai" });
		assert.equal(snapshot.exists, true);

		res = await secretsRoute.POST(post({ keys: { DEEPSEEK_API_KEY: "sk-rotated", ZHIPU_API_KEY: "sk-zhipu" }, baseHash: snapshot.hash, removeMissing: true }));
		assert.equal(res.status, 200);
		assert.equal((await res.json() as { result: { applied: boolean } }).result.applied, true);
		const stored = JSON.parse(fs.readFileSync(AUTH, "utf8"));
		assert.deepEqual(stored, { DEEPSEEK_API_KEY: "sk-rotated", ZHIPU_API_KEY: "sk-zhipu", LH_CUSTOM_AUTH_BINDING: '{"kind":"x"}' });

		// Stale base → conflict (no overwrite).
		res = await secretsRoute.POST(post({ keys: { DEEPSEEK_API_KEY: "sk-stale" }, baseHash: snapshot.hash }));
		assert.equal((await res.json() as { result: { applied: boolean; conflict: boolean } }).result.conflict, true);
		assert.equal(JSON.parse(fs.readFileSync(AUTH, "utf8")).DEEPSEEK_API_KEY, "sk-rotated");

		res = await secretsRoute.POST(post({ keys: "nope", baseHash: 5 }));
		assert.equal(res.status, 400);
	});
});
