// ============================================================================
// Real Supabase E2E for the LearnHarness 非官方二创版 account-sync contract.
//
// Requirements:
//   - A real Supabase project where supabase/schema.sql has been executed.
//   - Authentication -> Sign In / Providers -> Email -> "Confirm email" is OFF
//     (so signup returns a session immediately).
//   - Environment: SUPABASE_URL and one of SUPABASE_ANON_KEY /
//     SUPABASE_PUBLISHABLE_KEY. NEVER service_role / secret key / DB password.
//
// What it does:
//   - Signs up two throwaway accounts (A and B) with random emails/passwords.
//   - Verifies the signup trigger + profiles RLS, anonymous denial, RPC grants,
//     LWW (stale rejected / equal incoming wins / newer accepted), tombstones,
//     batch-local duplicates, return ordering, A/B isolation, direct-write
//     privilege checks and the 500/501 batch limit through the REAL PostgREST.
//   - Tombstones the test records it created; cannot delete auth users without
//     a privileged key, so it prints the two test emails for cleanup in
//     Dashboard -> Authentication -> Users.
//   - Never prints tokens, keys, passwords, or request headers.
//
// Run (PowerShell):
//   $env:SUPABASE_URL = "https://<ref>.supabase.co"
//   $env:SUPABASE_ANON_KEY = "<publishable or legacy anon key>"
//   node supabase/tests/e2e-real.mjs
// Optional: QX_E2E_EMAIL_DOMAIN (default "example.com")
// ============================================================================
import { randomUUID } from "node:crypto";

const URL_BASE = (process.env.SUPABASE_URL ?? "").trim().replace(/\/+$/, "");
const API_KEY = (process.env.SUPABASE_ANON_KEY ?? process.env.SUPABASE_PUBLISHABLE_KEY ?? "").trim();
const EMAIL_DOMAIN = (process.env.QX_E2E_EMAIL_DOMAIN ?? "example.com").trim();

if (!URL_BASE || !/^https?:\/\//.test(URL_BASE)) {
	console.error("Missing SUPABASE_URL (e.g. https://<ref>.supabase.co).");
	process.exit(1);
}
if (!API_KEY) {
	console.error("Missing SUPABASE_ANON_KEY (or SUPABASE_PUBLISHABLE_KEY).");
	process.exit(1);
}
if (API_KEY.startsWith("sb_secret_") || /service_role/.test(decodeJwtPayload(API_KEY)?.role ?? "")) {
	console.error("Refusing to run: a privileged/secret key was provided. Use only the publishable or legacy anon key.");
	process.exit(1);
}

function decodeJwtPayload(token) {
	try {
		const part = token.split(".")[1];
		if (!part) return null;
		return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
	} catch {
		return null;
	}
}

const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PASSWORD = `Qx-${randomUUID()}-9a!`;
const EMAIL_A = `qx-e2e-${RUN}-a@${EMAIL_DOMAIN}`;
const EMAIL_B = `qx-e2e-${RUN}-b@${EMAIL_DOMAIN}`;
const DISPLAY_A = `LearnHarness 非官方二创版 测试甲 ${RUN}`;

const T = (ms) => new Date(ms).toISOString();
const NOW = Date.now();
const BASE = NOW - 120_000;
const ts = (n) => T(BASE + n * 1000);
const tsNow = () => new Date().toISOString();

let passed = 0;
const failures = [];
function check(name, condition, detail = "") {
	if (condition) {
		passed += 1;
	} else {
		failures.push({ name, detail });
		console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
	}
}
function checkEq(name, actual, expected) {
	check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function request(path, { method = "GET", token, body, headers = {} } = {}) {
	const h = { apikey: API_KEY, ...headers };
	if (token) h.Authorization = `Bearer ${token}`;
	if (body !== undefined) h["Content-Type"] = "application/json";
	let res;
	try {
		res = await fetch(`${URL_BASE}${path}`, {
			method,
			headers: h,
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(30_000),
		});
	} catch (err) {
		throw new Error(`network error on ${method} ${path}: ${err.name}`);
	}
	const text = await res.text();
	let data = null;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		data = null;
	}
	return { status: res.status, data, text };
}

function errBrief(r) {
	const d = r.data ?? {};
	return `status=${r.status} code=${d.code ?? "?"} message=${String(d.message ?? d.error_description ?? d.msg ?? "").slice(0, 200)}`;
}

async function signup(email, displayName) {
	const r = await request("/auth/v1/signup", {
		method: "POST",
		body: { email, password: PASSWORD, data: { display_name: displayName } },
	});
	if (r.status >= 400) throw new Error(`signup failed: ${errBrief(r)}`);
	const session = r.data?.session ?? r.data;
	const token = session?.access_token ?? r.data?.access_token;
	const user = r.data?.user ?? session?.user;
	if (!token || !user?.id) {
		throw new Error(
			`signup returned no session (${errBrief(r)}). Is "Confirm email" still ON in Authentication -> Sign In / Providers -> Email?`,
		);
	}
	return { email, token, uid: user.id, refresh: session?.refresh_token };
}

async function pullAll(token) {
	const rows = [];
	const pageSize = 500;
	for (let offset = 0, page = 0; page < 100; page += 1) {
		const r = await request(
			`/rest/v1/sync_records?select=collection,record_id,payload,deleted,client_updated_at,server_updated_at&order=collection.asc,record_id.asc&limit=${pageSize}&offset=${offset}`,
			{ token },
		);
		if (r.status !== 200) throw new Error(`pull failed: ${errBrief(r)}`);
		const batch = Array.isArray(r.data) ? r.data : [];
		rows.push(...batch);
		if (batch.length < pageSize) break;
		offset += pageSize;
	}
	return rows;
}

async function push(token, records) {
	const r = await request("/rest/v1/rpc/push_sync_records", { method: "POST", token, body: { p_records: records } });
	return r;
}

async function pushOk(token, records, label = "") {
	const r = await push(token, records);
	if (r.status !== 200) throw new Error(`push failed${label ? ` (${label})` : ""}: ${errBrief(r)}`);
	return Array.isArray(r.data) ? r.data : [];
}

async function getProfile(token, uid) {
	return request(`/rest/v1/profiles?id=eq.${encodeURIComponent(uid)}&select=id,email,display_name,created_at,updated_at`, { token });
}

const rec = (collection, record_id, payload, client_updated_at, extra = {}) => ({
	collection,
	record_id,
	payload,
	client_updated_at,
	...extra,
});

const createdKeys = { A: [], B: [] };
function track(who, collection, record_id) {
	createdKeys[who].push([collection, record_id]);
}

// ────────────────────────────────────────────────────────────────────────────
async function main() {
	console.log(`\nLearnHarness 非官方二创版 real Supabase E2E — run ${RUN}`);
	console.log(`Project: ${URL_BASE} (key type: ${API_KEY.startsWith("sb_publishable_") ? "publishable" : "legacy anon/other"})`);

	// [1] Signup + trigger + auth user
	console.log("\n[1] signup, auto profile trigger, auth user");
	const A = await signup(EMAIL_A, DISPLAY_A);
	const B = await signup(EMAIL_B, "");
	check("A signup returned a session (Confirm email is OFF)", !!A.token && !!A.uid);
	check("B signup returned a session (Confirm email is OFF)", !!B.token && !!B.uid);

	const me = await request("/auth/v1/user", { token: A.token });
	checkEq("GET /auth/v1/user returns A", [me.status, me.data?.id], [200, A.uid]);

	let profA = null;
	for (let i = 0; i < 10; i += 1) {
		const r = await getProfile(A.token, A.uid);
		if (r.status === 200 && Array.isArray(r.data) && r.data.length === 1) { profA = r.data[0]; break; }
		await new Promise((res) => setTimeout(res, 300));
	}
	check("signup trigger created A's profile", !!profA, "profile row not found");
	checkEq("A display_name comes from signup metadata", profA?.display_name, DISPLAY_A);

	const profB = (await getProfile(B.token, B.uid)).data?.[0];
	checkEq("B display_name falls back to email local part", profB?.display_name, EMAIL_B.split("@")[0]);

	// [2] profiles RLS
	console.log("\n[2] profiles RLS");
	const aSeesB = await getProfile(A.token, B.uid);
	checkEq("A cannot see B's profile", [aSeesB.status, Array.isArray(aSeesB.data) ? aSeesB.data.length : -1], [200, 0]);
	const aList = await request("/rest/v1/profiles?select=id", { token: A.token });
	checkEq("A's profile SELECT returns only A", (aList.data ?? []).map((p) => p.id), [A.uid]);

	const patchA = await request(`/rest/v1/profiles?id=eq.${A.uid}`, {
		method: "PATCH",
		token: A.token,
		headers: { Prefer: "return=representation" },
		body: { display_name: `${DISPLAY_A} 改`, created_at: "2000-01-01T00:00:00Z" },
	});
	const patched = Array.isArray(patchA.data) ? patchA.data[0] : null;
	checkEq("A can PATCH own display_name", [patchA.status, patched?.display_name], [200, `${DISPLAY_A} 改`]);
	check("created_at is frozen by trigger", !!patched && new Date(patched.created_at).getUTCFullYear() !== 2000 && patched.created_at === profA?.created_at);
	const patchB = await request(`/rest/v1/profiles?id=eq.${B.uid}`, {
		method: "PATCH",
		token: A.token,
		headers: { Prefer: "return=representation" },
		body: { display_name: "Hacked" },
	});
	check("A cannot PATCH B's profile (0 rows)", [200, 204].includes(patchB.status) && (!Array.isArray(patchB.data) || patchB.data.length === 0), errBrief(patchB));
	const insertB = await request("/rest/v1/profiles", { method: "POST", token: A.token, body: { id: B.uid, email: B.email, display_name: "x" } });
	check("A cannot INSERT B's profile", [401, 403].includes(insertB.status), errBrief(insertB));
	const delProfile = await request(`/rest/v1/profiles?id=eq.${A.uid}`, { method: "DELETE", token: A.token });
	check("authenticated has no DELETE on profiles", [401, 403].includes(delProfile.status), errBrief(delProfile));

	// [3] anonymous / unauthenticated denial
	console.log("\n[3] anonymous denial");
	const anonPull = await request("/rest/v1/sync_records?select=collection&limit=1");
	check("anon GET sync_records denied", [401, 403].includes(anonPull.status), errBrief(anonPull));
	const anonProfiles = await request("/rest/v1/profiles?select=id");
	check("anon GET profiles denied", [401, 403].includes(anonProfiles.status), errBrief(anonProfiles));
	const anonPush = await request("/rest/v1/rpc/push_sync_records", { method: "POST", body: { p_records: [] } });
	check("anon RPC push denied", [401, 403].includes(anonPush.status), errBrief(anonPush));

	// [4] RPC validation
	console.log("\n[4] RPC input validation");
	const badArr = await push(A.token, { not: "an array" });
	check("p_records non-array rejected with 400", badArr.status === 400, errBrief(badArr));
	const badElem = await push(A.token, [rec("desktop.chat", `e2e-${RUN}-bad`, {}, ts(0)), { collection: "desktop.chat", record_id: "x", deleted: false, client_updated_at: ts(0) }]);
	check("non-deleted record without payload rejected with 400", badElem.status === 400, errBrief(badElem));
	const emptyPush = await push(A.token, []);
	checkEq("empty p_records returns []", [emptyPush.status, emptyPush.data], [200, []]);
	const badTs = await push(A.token, [rec("desktop.chat", `e2e-${RUN}-bad-ts`, {}, "2026-12-27T10:00:00")]);
	check("client_updated_at without timezone rejected with 400", badTs.status === 400, errBrief(badTs));
	const tooMany = await push(A.token, Array.from({ length: 501 }, (_, i) => rec("android.note", `e2e-${RUN}-pre-limit-${i}`, { i }, ts(0))));
	check("501 records rejected with 400", tooMany.status === 400, errBrief(tooMany));

	// [5] LWW + tombstone + returned rows
	console.log("\n[5] LWW, tombstones, returned rows, ordering");
	const c1 = `e2e-${RUN}-chat-1`;
	const s1 = `e2e-${RUN}-settings`;
	const conv = `e2e-${RUN}-conv`;
	track("A", "desktop.chat", c1); track("A", "desktop.settings", "settings"); track("A", "shared.conversation", conv);

	let rows = await pushOk(A.token, [
		rec("shared.conversation", conv, { schemaVersion: 1, id: conv, title: "t" }, ts(1)),
		rec("desktop.settings", "settings", { language: "zh-CN" }, ts(1)),
		rec("desktop.chat", c1, { v: 1, title: "c1" }, ts(1)),
	], "new records");
	checkEq("returned rows sorted by collection, record_id", rows.map((r) => `${r.collection}/${r.record_id}`), [
		`desktop.chat/${c1}`,
		"desktop.settings/settings",
		`shared.conversation/${conv}`,
	]);
	checkEq("new record payload stored", rows.find((r) => r.record_id === c1)?.payload, { v: 1, title: "c1" });
	checkEq("new record owned by A (RLS)", rows[0]?.user_id, A.uid);
	check("server_updated_at present", !!rows[0]?.server_updated_at);

	const stale = await pushOk(A.token, [rec("desktop.chat", c1, { v: "old" }, ts(0))], "stale");
	checkEq("older push rejected; remote newer row returned", stale[0]?.payload, { v: 1, title: "c1" });
	checkEq("older push leaves client_updated_at unchanged", new Date(stale[0]?.client_updated_at).toISOString(), ts(1));

	const tie = await pushOk(A.token, [rec("desktop.chat", c1, { v: "tie" }, ts(1))], "tie");
	checkEq("equal client_updated_at: incoming wins", tie[0]?.payload, { v: "tie" });

	const newer = await pushOk(A.token, [rec("desktop.chat", c1, { v: 2 }, ts(2))], "newer");
	checkEq("newer push wins", newer[0]?.payload, { v: 2 });

	const tomb = await pushOk(A.token, [{ collection: "desktop.chat", record_id: c1, deleted: true, client_updated_at: ts(3) }], "tombstone");
	checkEq("tombstone stores deleted=true, payload=null", [tomb[0]?.deleted, tomb[0]?.payload], [true, null]);
	const tombPayload = await pushOk(A.token, [{ collection: "desktop.settings", record_id: "settings", deleted: true, payload: { leak: true }, client_updated_at: ts(3) }], "tombstone with payload");
	checkEq("tombstone with payload still stored as null", tombPayload[0]?.payload, null);
	const zombie = await pushOk(A.token, [rec("desktop.chat", c1, { v: "zombie" }, ts(2))], "stale resurrect");
	checkEq("stale write cannot resurrect newer tombstone", [zombie[0]?.deleted, zombie[0]?.payload], [true, null]);
	const reborn = await pushOk(A.token, [rec("desktop.chat", c1, { v: "reborn" }, ts(4))], "resurrect");
	checkEq("newer non-deleted write resurrects", [reborn[0]?.deleted, reborn[0]?.payload], [false, { v: "reborn" }]);

	const dupId1 = `e2e-${RUN}-dup1`;
	const dupId2 = `e2e-${RUN}-dup2`;
	const dupId3 = `e2e-${RUN}-dup3`;
	track("A", "android.note", dupId1); track("A", "android.note", dupId2); track("A", "android.note", dupId3);
	const dups = await pushOk(A.token, [
		rec("android.note", dupId1, { v: "newer-first" }, ts(6)),
		rec("android.note", dupId1, { v: "older-second" }, ts(5)),
		rec("android.note", dupId2, { v: "first" }, ts(5)),
		rec("android.note", dupId2, { v: "second-newer" }, ts(6)),
		rec("android.note", dupId3, { v: "a" }, ts(6)),
		rec("android.note", dupId3, { v: "b" }, ts(6)),
	], "batch duplicates");
	const byId = Object.fromEntries(dups.map((r) => [r.record_id, r.payload?.v]));
	checkEq("batch duplicate: newer first beats older second", byId[dupId1], "newer-first");
	checkEq("batch duplicate: newer second beats older first", byId[dupId2], "second-newer");
	checkEq("batch duplicate: equal timestamps later wins", byId[dupId3], "b");

	// [6] A/B isolation
	console.log("\n[6] account isolation (A vs B)");
	const bBefore = await pullAll(B.token);
	checkEq("B sees none of A's rows", bBefore.length, 0);
	const bSameKey = await pushOk(B.token, [rec("desktop.chat", c1, { owner: "B" }, ts(1))], "B same key");
	checkEq("B can store same (collection, record_id) under its own user", [bSameKey.length, bSameKey[0]?.user_id, bSameKey[0]?.payload], [1, B.uid, { owner: "B" }]);
	track("B", "desktop.chat", c1);
	const bStale = await pushOk(B.token, [rec("desktop.chat", c1, { owner: "B-old" }, ts(0))], "B LWW");
	checkEq("B's LWW is independent of A", bStale[0]?.payload, { owner: "B" });
	const aPull = await pullAll(A.token);
	const aC1 = aPull.find((r) => r.collection === "desktop.chat" && r.record_id === c1);
	checkEq("A's row untouched by B's push", aC1?.payload, { v: "reborn" });
	check("A's pull contains only A's rows", aPull.every((r) => r.collection !== "desktop.chat" || r.record_id !== c1 || r.payload?.owner !== "B"));

	const bSeesA = await request(`/rest/v1/sync_records?collection=eq.shared.conversation&select=record_id`, { token: B.token });
	checkEq("B cannot SELECT A's shared.conversation row", [bSeesA.status, bSeesA.data], [200, []]);

	// [7] direct-write privilege checks
	console.log("\n[7] direct table writes are constrained");
	const spoof = await request("/rest/v1/sync_records", {
		method: "POST",
		token: A.token,
		body: { user_id: B.uid, collection: "desktop.chat", record_id: `e2e-${RUN}-spoof`, payload: { x: 1 }, deleted: false, client_updated_at: ts(1) },
	});
	check("A cannot INSERT a row owned by B", [401, 403].includes(spoof.status), errBrief(spoof));
	const del = await request(`/rest/v1/sync_records?collection=eq.desktop.chat&record_id=eq.${encodeURIComponent(c1)}`, { method: "DELETE", token: A.token });
	check("authenticated has no DELETE on sync_records", [401, 403].includes(del.status), errBrief(del));
	const bRow = await request(`/rest/v1/sync_records?collection=eq.desktop.chat&record_id=eq.${encodeURIComponent(c1)}&select=record_id`, { token: B.token });
	checkEq("B's row still exists after A's failed delete", (bRow.data ?? []).length, 1);

	// [8] batch limit 500 accepted
	console.log("\n[8] 500-record batch accepted through PostgREST");
	const batch500 = Array.from({ length: 500 }, (_, i) => rec("android.session", `e2e-${RUN}-batch-${String(i).padStart(3, "0")}`, { i }, ts(10 + (i % 20))));
	const out500 = await pushOk(B.token, batch500, "500 batch");
	checkEq("500 records accepted and returned", [out500.length, out500[0]?.record_id, out500[499]?.record_id], [500, `e2e-${RUN}-batch-000`, `e2e-${RUN}-batch-499`]);
	for (const r of batch500) track("B", r.collection, r.record_id);

	// [9] cleanup: tombstone all test records
	console.log("\n[9] cleanup: tombstoning test records");
	let cleaned = 0;
	for (const [who, session] of [["A", A], ["B", B]]) {
		const seen = new Set();
		const keys = createdKeys[who].filter(([c, id]) => {
			const k = `${c}\u0000${id}`;
			if (seen.has(k)) return false;
			seen.add(k);
			return true;
		});
		for (let i = 0; i < keys.length; i += 200) {
			const chunk = keys.slice(i, i + 200).map(([collection, record_id]) => ({
				collection,
				record_id,
				payload: null,
				deleted: true,
				client_updated_at: tsNow(),
			}));
			const r = await push(session.token, chunk);
			if (r.status !== 200) {
				check(`cleanup ${who} chunk ${i / 200}`, false, errBrief(r));
				continue;
			}
			cleaned += chunk.length;
		}
	}
	check("cleanup tombstones pushed", cleaned > 0);
	const aAfter = await pullAll(A.token);
	check("A's test records are tombstones after cleanup", aAfter.filter((r) => r.record_id?.includes(`e2e-${RUN}`) && r.collection !== "account.secrets").every((r) => r.deleted === true));

	// summary
	console.log(`\n${"─".repeat(70)}`);
	console.log(`Real Supabase E2E: ${passed} passed, ${failures.length} failed`);
	if (failures.length) {
		console.log("\nFailures:");
		for (const f of failures) console.log(`  ✗ ${f.name}${f.detail ? ` — ${f.detail}` : ""}`);
		console.log("\nTroubleshooting: did you run supabase/schema.sql in this project? Is Confirm email OFF?");
	}
	console.log("\nTest accounts created (delete them in Dashboard -> Authentication -> Users when done):");
	console.log(`  A: ${EMAIL_A}`);
	console.log(`  B: ${EMAIL_B}`);
	console.log("No tokens/keys/passwords were printed or stored.");
	process.exitCode = failures.length ? 1 : 0;
}

try {
	await main();
} catch (err) {
	console.error(`\nE2E aborted: ${err.message}`);
	console.error("No tokens/keys/passwords were printed or stored.");
	process.exitCode = 1;
}
