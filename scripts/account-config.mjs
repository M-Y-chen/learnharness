#!/usr/bin/env node
/**
 * Qingxue account cloud — embed the PUBLIC Supabase config for a build.
 *
 *   node scripts/account-config.mjs --from-env   # write lib/account/public-config.json from env
 *   node scripts/account-config.mjs --check      # report env + embedded config status (never prints keys)
 *   node scripts/account-config.mjs --clear      # reset the embedded config to an empty template
 *
 * Reads NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY (or
 * NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY). Only the anon / publishable key is
 * accepted — `service_role` JWTs and `sb_secret_…` keys are refused. Values
 * are public by design (they ship inside the client). The generated JSON is
 * bundled by Next for both the renderer and the standalone server, so the
 * packaged Windows app keeps working without any terminal environment.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const file = path.join(root, "lib", "account", "public-config.json");
const args = new Set(process.argv.slice(2));

function classifyKey(key) {
	const value = String(key ?? "").trim();
	if (!value) return { kind: "none", ok: false, reason: "missing" };
	if (value.startsWith("sb_secret_")) return { kind: "secret", ok: false, reason: "secret key refused" };
	if (value.startsWith("sb_publishable_")) return { kind: "publishable", ok: true };
	if (value.startsWith("eyJ")) {
		try {
			const payload = value.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
			const decoded = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
			if (decoded.role === "service_role") return { kind: "service_role", ok: false, reason: "service_role key refused" };
			if (decoded.role === "anon") return { kind: "anon", ok: true };
		} catch { /* fall through */ }
		return { kind: "invalid", ok: false, reason: "unrecognised JWT" };
	}
	return { kind: "invalid", ok: false, reason: "unrecognised key format" };
}

function normalizeUrl(raw) {
	let url;
	try { url = new URL(String(raw ?? "").trim()); } catch { return ""; }
	if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname))) return "";
	if (url.username || url.password || url.search || url.hash) return "";
	if (url.pathname !== "/" && url.pathname !== "") return "";
	return url.origin;
}

function readEmbedded() {
	try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { url: "", anonKey: "" }; }
}

const envUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const envKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

if (args.has("--clear")) {
	fs.writeFileSync(file, JSON.stringify({ url: "", anonKey: "" }, null, "\t") + "\n");
	console.log(`Cleared ${path.relative(root, file)}.`);
	process.exit(0);
}

if (args.has("--check")) {
	const embedded = readEmbedded();
	const embeddedKey = classifyKey(embedded.anonKey);
	const display = (label, url, key) => {
		const normalized = normalizeUrl(url);
		const keyInfo = classifyKey(key);
		const ready = Boolean(normalized) && keyInfo.ok;
		console.log(`${label}: ${ready ? "configured" : "NOT configured"}${normalized ? ` · ${normalized}` : ""}${key ? ` · key: ${keyInfo.kind}` : " · key: missing"}${keyInfo.ok ? "" : ` (${keyInfo.reason})`}`);
		return ready;
	};
	const envReady = display("environment", envUrl, envKey);
	const embeddedReady = display("embedded public-config.json", embedded.url, embedded.anonKey);
	process.exit(envReady || embeddedReady ? 0 : 1);
}

if (!args.has("--from-env")) {
	console.error("Usage: node scripts/account-config.mjs --from-env | --check | --clear");
	process.exit(2);
}

const url = normalizeUrl(envUrl);
const key = String(envKey ?? "").trim();
const keyInfo = classifyKey(key);
if (!url) { console.error("NEXT_PUBLIC_SUPABASE_URL is missing or invalid (https://<project>.supabase.co; http is allowed only for localhost)."); process.exit(1); }
if (!keyInfo.ok) { console.error(`NEXT_PUBLIC_SUPABASE_ANON_KEY / NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY is missing or refused (${keyInfo.reason}). Only anon / publishable keys may be embedded.`); process.exit(1); }
fs.writeFileSync(file, JSON.stringify({ url, anonKey: key }, null, "\t") + "\n");
console.log(`Wrote ${path.relative(root, file)}: ${url} · ${keyInfo.kind} key (${key.length} chars).`);
console.log("Commit or keep this file for the build; it contains public client config only. Never put a service_role key or database password here.");
