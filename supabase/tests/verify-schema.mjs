// ============================================================================
// Local contract + RLS tests for supabase/schema.sql — runs on PGlite
// (real PostgreSQL compiled to WASM), no Supabase project or keys required.
//
// Run:  cd supabase/tests && npm install && npm test
//
// What is simulated from Supabase:
//   - roles anon / authenticated
//   - schema auth, table auth.users (id, email, raw_user_meta_data)
//   - auth.uid() reading the request.jwt.claims GUC (sub claim)
// Everything else — tables, constraints, triggers, RLS, grants, RPC — comes
// from the real supabase/schema.sql executed below.
// ============================================================================
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

const here = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.resolve(here, "..", "schema.sql");
const schemaSql = readFileSync(schemaPath, "utf8");

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const E = "55555555-5555-4555-8555-555555555555";

const T = (s) => `2026-12-27T10:00:${String(s).padStart(2, "0")}.000Z`;

const results = [];
let passed = 0;
let failed = 0;

function check(name, condition, detail = "") {
	if (condition) {
		passed += 1;
		results.push({ ok: true, name });
	} else {
		failed += 1;
		results.push({ ok: false, name, detail });
		console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
	}
}

function checkEq(name, actual, expected) {
	check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function expectReject(name, promise, { code, match } = {}) {
	try {
		const res = await promise;
		check(name, false, `expected rejection, resolved: ${JSON.stringify(res?.rows ?? res)}`);
	} catch (err) {
		const okCode = !code || err.code === code;
		const okMatch = !match || match.test(String(err.message ?? ""));
		check(name, okCode && okMatch, `code=${err.code} message=${String(err.message ?? err)}`);
	}
}

const db = new PGlite();

async function resetRole() {
	await db.exec("reset role;");
	await db.query("select set_config('request.jwt.claims', '{}', false)");
}

async function asUser(uid) {
	await resetRole();
	await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ sub: uid, role: "authenticated" })]);
	await db.exec("set role authenticated;");
}

async function asAnon() {
	await resetRole();
	await db.exec("set role anon;");
}

async function asPostgres() {
	await resetRole();
}

async function push(records) {
	const res = await db.query("select * from public.push_sync_records($1::jsonb)", [JSON.stringify(records)]);
	return res.rows;
}

async function pushRaw(sql, params = []) {
	const res = await db.query(sql, params);
	return res.rows;
}

const rec = (collection, record_id, payload, ts, extra = {}) => ({
	collection,
	record_id,
	payload,
	client_updated_at: ts,
	...extra,
});

// ── Simulated Supabase auth layer ───────────────────────────────────────────
await db.exec(`
	create role anon nologin;
	create role authenticated nologin;

	create schema auth;

	create table auth.users (
		id uuid primary key,
		email text,
		raw_user_meta_data jsonb not null default '{}'::jsonb
	);

	create or replace function auth.uid()
	returns uuid
	language sql
	stable
	as $$
		select nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid
	$$;

	grant usage on schema auth to anon, authenticated;
	grant usage on schema public to anon, authenticated;
`);

// ── Execute the real schema twice: must be idempotent ───────────────────────
console.log("\n[1] schema.sql executes and is idempotent");
await db.exec(schemaSql);
await db.exec(schemaSql);
check("schema.sql executed twice without error", true);

// ── Static/content checks (no privileged credentials in schema) ─────────────
console.log("\n[2] static safety checks on schema.sql");
check("schema.sql has no privileged role reference", !/service_role/i.test(schemaSql));
check("schema.sql has no obvious JWT / secret literals", !/eyJ[a-zA-Z0-9_-]{20,}/.test(schemaSql) && !/sb_secret_/.test(schemaSql));
check("schema.sql defines push_sync_records as SECURITY INVOKER", /create or replace function public\.push_sync_records[\s\S]*?security invoker/.test(schemaSql));
check("schema.sql revokes execute from public and anon", /revoke all on function public\.push_sync_records\(jsonb\) from public, anon, authenticated/.test(schemaSql));
check("schema.sql grants execute to authenticated", /grant execute on function public\.push_sync_records\(jsonb\) to authenticated/.test(schemaSql));
check("schema.sql sets a fixed search_path on every function", (schemaSql.match(/create or replace function/g) ?? []).length === (schemaSql.match(/set search_path = ''/g) ?? []).length);

// ── Signup trigger + profiles ──────────────────────────────────────────────
console.log("\n[3] profiles: signup trigger, defaults, RLS");
await db.query(
	"insert into auth.users (id, email, raw_user_meta_data) values ($1,$2,$3::jsonb), ($4,$5,$6::jsonb), ($7,$8,$9::jsonb), ($10,$11,$12::jsonb)",
	[
		A, "alice@example.com", JSON.stringify({ display_name: "Alice" }),
		B, "bob@example.com", JSON.stringify({}),
		C, "carol@example.com", JSON.stringify({ display_name: "   " }),
		E, "eve@example.com", JSON.stringify({}),
	],
);

await asPostgres();
const allProfiles = (await db.query("select id, email, display_name from public.profiles order by email")).rows;
checkEq("trigger creates one profile per auth user", allProfiles.length, 4);
checkEq("display_name comes from raw_user_meta_data.display_name", allProfiles.find((p) => p.id === A)?.display_name, "Alice");
check("display_name falls back to email local part when absent", allProfiles.find((p) => p.id === B)?.display_name === "bob@example.com".split("@")[0]);
check("blank display_name metadata falls back to email local part", allProfiles.find((p) => p.id === C)?.display_name === "carol");

await asUser(A);
const aProfiles = (await db.query("select id, display_name from public.profiles")).rows;
checkEq("RLS: A sees only own profile", aProfiles.map((p) => p.id), [A]);

const beforeA = (await db.query("select created_at, updated_at from public.profiles where id=$1", [A])).rows[0];
await new Promise((r) => setTimeout(r, 15));
const upd = await db.query("update public.profiles set display_name=$1, created_at='2000-01-01T00:00:00Z' where id=$2 returning display_name, updated_at, created_at", ["Alice Renamed", A]);
checkEq("A can update own display_name (PATCH not blocked by trigger)", upd.rows[0]?.display_name, "Alice Renamed");
check("updated_at is forced to now() by trigger", upd.rows[0]?.updated_at.getTime() >= beforeA.updated_at.getTime());
check("created_at is frozen by trigger", new Date(upd.rows[0]?.created_at).getUTCFullYear() === new Date(beforeA.created_at).getUTCFullYear() && upd.rows[0]?.created_at.getTime() === beforeA.created_at.getTime());
await new Promise((r) => setTimeout(r, 5));
await db.query("update public.profiles set display_name=$1 where id=$2", ["Alice", A]);

const updB = await db.query("update public.profiles set display_name=$1 where id=$2 returning id", ["Hacked", B]);
checkEq("RLS: A cannot update B's profile (0 rows)", updB.rows.length, 0);

await expectReject(
	"RLS: A cannot insert a profile for B",
	db.query("insert into public.profiles (id, email, display_name) values ($1,$2,$3)", [B, "bob@example.com", "x"]),
	{ code: "42501" },
);

await expectReject(
	"profiles: authenticated has no DELETE privilege",
	db.query("delete from public.profiles where id=$1", [A]),
	{ code: "42501" },
);

// ── Privileges ─────────────────────────────────────────────────────────────
console.log("\n[4] grants: least privilege");
await asPostgres();
const priv = (await db.query(`
		select
			has_table_privilege('authenticated','public.sync_records','SELECT') as auth_select,
			has_table_privilege('authenticated','public.sync_records','INSERT') as auth_insert,
			has_table_privilege('authenticated','public.sync_records','UPDATE') as auth_update,
			has_table_privilege('authenticated','public.sync_records','DELETE') as auth_delete,
			has_table_privilege('authenticated','public.sync_records','TRUNCATE') as auth_truncate,
			has_table_privilege('authenticated','public.profiles','SELECT') as auth_profiles_select,
			has_table_privilege('authenticated','public.profiles','DELETE') as auth_profiles_delete,
			has_table_privilege('anon','public.sync_records','SELECT') as anon_select,
			has_table_privilege('anon','public.profiles','SELECT') as anon_profiles_select,
			has_function_privilege('authenticated','public.push_sync_records(jsonb)','EXECUTE') as auth_push,
			has_function_privilege('anon','public.push_sync_records(jsonb)','EXECUTE') as anon_push,
			has_function_privilege('authenticated','public.handle_new_user()','EXECUTE') as auth_handle_new_user
	`)).rows[0];
checkEq("authenticated sync_records privileges", [priv.auth_select, priv.auth_insert, priv.auth_update, priv.auth_delete, priv.auth_truncate], [true, true, true, false, false]);
checkEq("authenticated profiles privileges", [priv.auth_profiles_select, priv.auth_profiles_delete], [true, false]);
checkEq("anon has no table SELECT", [priv.anon_select, priv.anon_profiles_select], [false, false]);
checkEq("RPC execute: authenticated only", [priv.auth_push, priv.anon_push], [true, false]);
check("trigger functions not executable by authenticated", priv.auth_handle_new_user === false);

await asAnon();
await expectReject("anon cannot SELECT sync_records", db.query("select * from public.sync_records"), { code: "42501" });
await expectReject("anon cannot SELECT profiles", db.query("select * from public.profiles"), { code: "42501" });
await expectReject("anon cannot call push_sync_records", db.query("select * from public.push_sync_records('[]'::jsonb)"), { code: "42501" });

// ── RPC: auth + validation ──────────────────────────────────────────────────
console.log("\n[5] push_sync_records: authentication + input validation");
await asPostgres();
await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ role: "authenticated" })]);
await db.exec("set role authenticated;");
await expectReject("authenticated without sub claim is rejected (28000)", db.query("select * from public.push_sync_records('[]'::jsonb)"), { code: "28000", match: /not_authenticated/ });

await asUser(A);
checkEq("empty array returns no rows", (await push([])).length, 0);
await expectReject("p_records must be an array", db.query("select * from public.push_sync_records('{\"a\":1}'::jsonb)"), { code: "22023", match: /must be a JSON array/ });
await expectReject("p_records must not be null", db.query("select * from public.push_sync_records(null)"), { code: "22023" });
await expectReject("element must be an object", push([["desktop.chat", "x"]]), { code: "22023", match: /JSON object/ });
await expectReject("collection required", push([{ record_id: "x", payload: {}, client_updated_at: T(1) }]), { code: "22023", match: /collection/ });
await expectReject("collection must not be blank", push([rec("   ", "x", {}, T(1))]), { code: "22023", match: /collection/ });
await expectReject("collection max 100 chars", push([rec("c".repeat(101), "x", {}, T(1))]), { code: "22023", match: /collection is too long/ });
check("collection of exactly 100 chars accepted", (await push([rec("c".repeat(100), "boundary-collection", {}, T(1))]))[0]?.record_id === "boundary-collection");
await expectReject("record_id required", push([{ collection: "desktop.chat", payload: {}, client_updated_at: T(1) }]), { code: "22023", match: /record_id/ });
await expectReject("record_id must not be blank", push([rec("desktop.chat", "  ", {}, T(1))]), { code: "22023", match: /record_id/ });
await expectReject("record_id max 512 chars", push([rec("desktop.chat", "r".repeat(513), {}, T(1))]), { code: "22023", match: /record_id is too long/ });
check("record_id of exactly 512 chars accepted", (await push([rec("desktop.chat", "r".repeat(512), {}, T(1))]))[0]?.record_id?.length === 512);
await expectReject("non-deleted record requires payload", push([{ collection: "desktop.chat", record_id: "nopayload", deleted: false, client_updated_at: T(1) }]), { code: "22023", match: /payload is required/ });
await expectReject("non-deleted record rejects JSON null payload", push([rec("desktop.chat", "nullpayload", null, T(1))]), { code: "22023", match: /payload is required/ });
await expectReject("deleted must be boolean", push([rec("desktop.chat", "bad-deleted", {}, T(1), { deleted: "yes" })]), { code: "22023", match: /deleted must be a boolean/ });
await expectReject("client_updated_at required", push([{ collection: "desktop.chat", record_id: "t", payload: {} }]), { code: "22023", match: /client_updated_at/ });
await expectReject("client_updated_at must be a string", push([{ collection: "desktop.chat", record_id: "t", payload: {}, client_updated_at: 1766839200000 }]), { code: "22023", match: /client_updated_at/ });
await expectReject("client_updated_at without timezone rejected", push([rec("desktop.chat", "t", {}, "2026-12-27T10:00:00")]), { code: "22023", match: /ISO-8601/ });
await expectReject("client_updated_at must be ISO-8601", push([rec("desktop.chat", "t", {}, "27/12/2026 10:00")]), { code: "22023", match: /ISO-8601/ });
await expectReject("client_updated_at invalid calendar value rejected cleanly", push([rec("desktop.chat", "t", {}, "2026-13-40T99:99:99Z")]), { code: "22023", match: /ISO-8601|not a valid timestamp/ });
await expectReject("client_updated_at infinity rejected", push([rec("desktop.chat", "t", {}, "infinity")]), { code: "22023" });
check("offset timestamp (+08:00) accepted", (await push([rec("desktop.chat", "offset-ts", { ok: true }, "2026-12-27T18:00:05.123+08:00")]))[0]?.record_id === "offset-ts");
await resetRole(); // remove boundary rows before LWW tests
await db.query("delete from public.sync_records"); // as postgres (table owner) — test cleanup only
check("test cleanup as postgres", true);
await asUser(A);

// ── RPC: LWW, tombstone, return rows ────────────────────────────────────────
console.log("\n[6] push_sync_records: LWW, tombstones, returned rows");
let rows = await push([rec("desktop.chat", "c1", { v: 1 }, T(1)), rec("desktop.settings", "settings", { language: "zh-CN" }, T(1))]);
checkEq("push returns rows sorted by collection, record_id", rows.map((r) => `${r.collection}/${r.record_id}`), ["desktop.chat/c1", "desktop.settings/settings"]);
checkEq("new record stores payload", rows[0].payload, { v: 1 });
checkEq("new record user_id is the caller", rows[0].user_id, A);
check("server_updated_at is populated", !!rows[0].server_updated_at);
check("client_updated_at stored as given instant", new Date(rows[0].client_updated_at).toISOString() === T(1));

await new Promise((r) => setTimeout(r, 10));
const beforeServer = rows[0].server_updated_at.getTime();
const stale = await push([rec("desktop.chat", "c1", { v: "old" }, T(0))]);
checkEq("older push is rejected: remote newer payload returned", stale[0].payload, { v: 1 });
checkEq("older push does not change client_updated_at", new Date(stale[0].client_updated_at).toISOString(), T(1));
check("rejected push does not bump server_updated_at", stale[0].server_updated_at.getTime() === beforeServer);

const tie = await push([rec("desktop.chat", "c1", { v: "tie" }, T(1))]);
checkEq("equal client_updated_at: incoming wins (>=)", tie[0].payload, { v: "tie" });
const newer = await push([rec("desktop.chat", "c1", { v: 2 }, T(2))]);
checkEq("newer push wins", newer[0].payload, { v: 2 });
check("accepted push bumps client_updated_at", new Date(newer[0].client_updated_at).toISOString() === T(2));
check("accepted push bumps server_updated_at", newer[0].server_updated_at.getTime() > beforeServer);

// tombstone: payload omitted / null, deleted=true
const tomb = await push([{ collection: "desktop.chat", record_id: "c1", deleted: true, client_updated_at: T(3) }]);
checkEq("tombstone sets deleted=true", tomb[0].deleted, true);
checkEq("tombstone forces payload to null", tomb[0].payload, null);
const tombWithPayload = await push([{ collection: "desktop.settings", record_id: "settings", deleted: true, payload: { leak: true }, client_updated_at: T(3) }]);
checkEq("tombstone with payload present still stores payload=null", tombWithPayload[0].payload, null);

const resurrectStale = await push([rec("desktop.chat", "c1", { v: "zombie" }, T(2))]);
checkEq("stale write cannot resurrect a newer tombstone", [resurrectStale[0].deleted, resurrectStale[0].payload], [true, null]);

const resurrect = await push([rec("desktop.chat", "c1", { v: "reborn" }, T(4))]);
checkEq("newer non-deleted write resurrects the record", [resurrect[0].deleted, resurrect[0].payload], [false, { v: "reborn" }]);

// batch duplicate keys: sequential LWW; equal timestamps later wins
const dups = await push([
	rec("shared.conversation", "dup-older-later-newer", { v: "newer-first" }, T(6)),
	rec("shared.conversation", "dup-older-later-newer", { v: "older-second" }, T(5)),
	rec("shared.conversation", "dup-newer-later", { v: "first" }, T(5)),
	rec("shared.conversation", "dup-newer-later", { v: "second-newer" }, T(6)),
	rec("shared.conversation", "dup-equal", { v: "a" }, T(6)),
	rec("shared.conversation", "dup-equal", { v: "b" }, T(6)),
]);
const byId = Object.fromEntries(dups.map((r) => [r.record_id, r.payload.v]));
checkEq("batch duplicate: newer first beats older second", byId["dup-older-later-newer"], "newer-first");
checkEq("batch duplicate: newer second beats older first", byId["dup-newer-later"], "second-newer");
checkEq("batch duplicate: equal timestamps later wins", byId["dup-equal"], "b");

// return order across collections
rows = await push([
	rec("desktop.settings", "settings", { language: "en" }, T(7)),
	rec("desktop.chat", "c2", { v: 2 }, T(7)),
	rec("account.secrets", "api_keys", { v: 1, alg: "AES-256-GCM" }, T(7)),
	rec("desktop.chat", "c1", { v: 3 }, T(7)),
]);
checkEq("returned rows sorted by collection then record_id", rows.map((r) => `${r.collection}/${r.record_id}`), [
	"account.secrets/api_keys",
	"desktop.chat/c1",
	"desktop.chat/c2",
	"desktop.settings/settings",
]);
checkEq("return includes only the input keys", rows.length, 4);

// ── Cross-user isolation ────────────────────────────────────────────────────
console.log("\n[7] RLS + RPC isolation between accounts A and B");
await asUser(A);
const aBefore = (await db.query("select payload from public.sync_records where collection=$1 and record_id=$2", ["desktop.chat", "c1"])).rows[0];
await asUser(B);
const bVisibleBefore = (await db.query("select * from public.sync_records")).rows;
checkEq("B cannot see any of A's rows", bVisibleBefore.length, 0);
const bPush = await push([rec("desktop.chat", "c1", { owner: "B" }, T(1))]);
checkEq("B can store the same (collection, record_id) under its own user", [bPush.length, bPush[0].user_id, bPush[0].payload], [1, B, { owner: "B" }]);
const bStale = await push([rec("desktop.chat", "c1", { owner: "B-old" }, T(0))]);
checkEq("B's LWW is independent of A's rows", bStale[0].payload, { owner: "B" });
await asUser(A);
const aAfter = (await db.query("select payload, user_id from public.sync_records where collection=$1 and record_id=$2", ["desktop.chat", "c1"])).rows[0];
checkEq("A's row is untouched by B's push", aAfter.payload, aBefore.payload);
checkEq("A's row still belongs to A", aAfter.user_id, A);
const aAll = (await db.query("select distinct user_id from public.sync_records")).rows;
checkEq("RLS: A's SELECT returns only A's rows", aAll.map((r) => r.user_id), [A]);

// direct-write RLS attempts
await expectReject(
	"RLS: A cannot insert a row owned by B",
	db.query("insert into public.sync_records (user_id, collection, record_id, payload, client_updated_at) values ($1,$2,$3,$4::jsonb,$5)", [B, "desktop.chat", "spoof", JSON.stringify({ x: 1 }), T(1)]),
	{ code: "42501" },
);
const spoofUpdate = await db.query("update public.sync_records set payload=$1::jsonb where user_id=$2", [JSON.stringify({ hacked: true }), B]);
checkEq("RLS: A's UPDATE of B's rows affects 0 rows", spoofUpdate.affectedRows ?? 0, 0);
const moveOwn = await db.query("update public.sync_records set user_id=$1 where collection=$2 and record_id=$3 returning user_id", [B, "desktop.chat", "c1"]).catch((e) => e);
check("RLS: A cannot move own row to B", moveOwn instanceof Error ? moveOwn.code === "42501" : moveOwn.rows.length === 0);
await expectReject(
	"authenticated has no DELETE on sync_records",
	db.query("delete from public.sync_records where collection=$1", ["desktop.chat"]),
	{ code: "42501" },
);

// ── Direct-write normalization (server_updated_at, tombstones, user_id default) ──
console.log("\n[8] direct table writes are normalized and constrained");
const direct = await db.query(
	"insert into public.sync_records (collection, record_id, payload, deleted, client_updated_at, server_updated_at) values ($1,$2,$3::jsonb,true,$4,'2000-01-01T00:00:00Z') returning user_id, payload, deleted, server_updated_at",
	["desktop.graph", "direct.jsonl", JSON.stringify({ content: "x" }), T(8)],
);
checkEq("direct insert: user_id defaults to auth.uid()", direct.rows[0].user_id, A);
checkEq("direct insert: deleted=true normalizes payload to null", [direct.rows[0].deleted, direct.rows[0].payload], [true, null]);
check("direct insert: server_updated_at forced to now() by trigger", direct.rows[0].server_updated_at.getUTCFullYear() !== 2000);

const directUpd = await db.query(
	"update public.sync_records set deleted=true, payload=$1::jsonb where collection=$2 and record_id=$3 returning payload",
	[JSON.stringify({ content: "y" }), "desktop.graph", "direct.jsonl"],
);
checkEq("direct update: deleted=true normalizes payload to null", directUpd.rows[0].payload, null);

await expectReject(
	"direct insert with user_id=B is blocked by RLS even when id is explicit",
	db.query("insert into public.sync_records (user_id, collection, record_id, payload, client_updated_at) values ($1,$2,$3,$4::jsonb,$5)", [B, "desktop.chat", "explicit-spoof", JSON.stringify({}), T(1)]),
	{ code: "42501" },
);
await expectReject(
	"tombstone payload check holds for direct writes that try deleted=false with null payload",
	db.query("update public.sync_records set deleted=false where collection=$1 and record_id=$2", ["desktop.graph", "direct.jsonl"]),
	{ code: "23514" },
);

// ── Batch limit: 500 accepted, 501 rejected ─────────────────────────────────
console.log("\n[9] batch size limit (500 accepted / 501 rejected)");
await asUser(E);
const batch500 = Array.from({ length: 500 }, (_, i) => rec("android.note", `note-${String(i).padStart(3, "0")}`, { idx: i }, T(9 + (i % 50))));
const out500 = await push(batch500);
checkEq("500 records in one push accepted and returned", [out500.length, out500[0].record_id, out500[499].record_id], [500, "note-000", "note-499"]);
const batch501 = [...batch500, rec("android.note", "note-500", { idx: 500 }, T(10))];
await expectReject("501 records in one push rejected", push(batch501), { code: "22023", match: /too many records/ });
const countE = (await db.query("select count(*)::int as n from public.sync_records")).rows[0].n;
checkEq("rejected 501 batch rolled back atomically (still 500 rows)", countE, 500);

// ── Atomicity: one bad record rolls back the whole batch ───────────────────
console.log("\n[10] atomicity of a failed batch");
await asUser(B);
const beforeB = (await db.query("select count(*)::int as n from public.sync_records")).rows[0].n;
await expectReject(
	"batch containing one invalid record fails",
	push([rec("android.session", "atomic-ok", { ok: true }, T(11)), { collection: "android.session", record_id: "atomic-bad", payload: null, deleted: false, client_updated_at: T(11) }]),
	{ code: "22023" },
);
const afterB = (await db.query("select count(*)::int as n from public.sync_records")).rows[0].n;
checkEq("no partial writes from a failed batch", [beforeB, afterB], [1, 1]);

// ── Idempotent re-run with data present ─────────────────────────────────────
console.log("\n[11] schema.sql re-run with existing data");
await asPostgres();
const countsBefore = (await db.query("select (select count(*)::int from public.sync_records) as sr, (select count(*)::int from public.profiles) as p")).rows[0];
await db.exec(schemaSql);
const countsAfter = (await db.query("select (select count(*)::int from public.sync_records) as sr, (select count(*)::int from public.profiles) as p")).rows[0];
checkEq("re-running schema.sql preserves data", [countsAfter.sr, countsAfter.p], [countsBefore.sr, countsBefore.p]);

await asUser(A);
const postRerun = await push([rec("desktop.chat", "post-rerun", { ok: true }, T(12))]);
checkEq("RPC still works after re-running schema.sql", postRerun[0]?.payload, { ok: true });
const policyCount = (await db.query("select count(*)::int as n from pg_catalog.pg_policies where schemaname='public' and tablename in ('profiles','sync_records')")).rows[0].n;
checkEq("re-running does not duplicate policies (3 + 3)", policyCount, 6);
const triggerCount = (await db.query("select count(*)::int as n from pg_catalog.pg_trigger where tgname in ('on_auth_user_created','profiles_before_write','sync_records_before_write') and not tgisinternal")).rows[0].n;
checkEq("re-running does not duplicate triggers (3)", triggerCount, 3);

// ── Summary ────────────────────────────────────────────────────────────────
await db.close();
console.log(`\n${"─".repeat(70)}`);
console.log(`PGlite schema contract tests: ${passed} passed, ${failed} failed`);
if (failed > 0) {
	console.log("\nFailures:");
	for (const r of results.filter((r) => !r.ok)) console.log(`  ✗ ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
	process.exitCode = 1;
} else {
	console.log("All checks passed: RLS isolation, LWW, tombstones, validation, privileges, idempotency.");
}
