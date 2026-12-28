/**
 * Qingxue account cloud — PUBLIC Supabase configuration (browser-safe).
 *
 * Only the project URL and the anon / publishable key ever live here. They are
 * public by design (they ship inside every client); the service_role key and
 * the database password are NEVER read, embedded or accepted.
 *
 * Resolution order:
 *  1. NEXT_PUBLIC_SUPABASE_URL + NEXT_PUBLIC_SUPABASE_ANON_KEY (or
 *     NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY). Next inlines these at BUILD time
 *     into client bundles; a packaged Electron app therefore keeps working
 *     without any terminal environment.
 *  2. lib/account/public-config.json — a build-time generated public module
 *     (`node scripts/account-config.mjs --from-env`). Because it is imported
 *     as JSON it is traced/bundled for BOTH the renderer and the standalone
 *     server, which makes the value survive `next build` even when the runtime
 *     environment is cleared.
 *
 * The helper `resolveSupabasePublicConfig` is pure so tests can exercise every
 * branch without touching process.env.
 */
import embeddedPublicConfig from "./public-config.json";

export type SupabaseKeyKind = "publishable" | "anon" | "none";

export interface SupabasePublicConfig {
	url: string;
	anonKey: string;
	keyKind: SupabaseKeyKind;
	configured: boolean;
	/** Machine-readable reason when `configured` is false. */
	reason: "ok" | "missing_url" | "missing_key" | "invalid_url" | "invalid_key" | "secret_key_refused";
}

export interface PublicConfigInput {
	url?: string;
	anonKey?: string;
	publishableKey?: string;
}

const EMBEDDED: PublicConfigInput = {
	url: typeof embeddedPublicConfig.url === "string" ? embeddedPublicConfig.url : "",
	anonKey: typeof embeddedPublicConfig.anonKey === "string" ? embeddedPublicConfig.anonKey : "",
};

function isLoopbackHost(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

/** Only absolute http(s) URLs without credentials/query/fragment. Plain http
 * is accepted for local Supabase development (localhost only). */
export function normalizeSupabaseUrl(raw: string | undefined): string {
	const value = (raw ?? "").trim();
	if (!value) return "";
	let parsed: URL;
	try { parsed = new URL(value); } catch { return ""; }
	if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) return "";
	if (parsed.username || parsed.password || parsed.search || parsed.hash) return "";
	if (parsed.pathname !== "/" && parsed.pathname !== "") return "";
	return parsed.origin;
}

function jwtRole(token: string): string | undefined {
	const parts = token.split(".");
	if (parts.length !== 3) return undefined;
	try {
		const payload = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
		const padded = payload + "=".repeat((4 - (payload.length % 4)) % 4);
		const decoded = atob(padded);
		const parsed = JSON.parse(decoded) as { role?: unknown };
		return typeof parsed.role === "string" ? parsed.role : undefined;
	} catch { return undefined; }
}

/** Accepts new publishable keys (`sb_publishable_…`) and legacy anon JWTs
 * (`role: "anon"`). Anything else — in particular `sb_secret_…` keys and
 * service_role JWTs — is refused so a server secret can never be embedded. */
export function classifySupabaseKey(raw: string | undefined): { keyKind: SupabaseKeyKind; reason: SupabasePublicConfig["reason"] } {
	const key = (raw ?? "").trim();
	if (!key) return { keyKind: "none", reason: "missing_key" };
	if (key.startsWith("sb_secret_")) return { keyKind: "none", reason: "secret_key_refused" };
	if (key.startsWith("sb_publishable_")) return { keyKind: "publishable", reason: "ok" };
	if (key.startsWith("eyJ")) {
		const role = jwtRole(key);
		if (role === "service_role") return { keyKind: "none", reason: "secret_key_refused" };
		if (role === "anon") return { keyKind: "anon", reason: "ok" };
		return { keyKind: "none", reason: "invalid_key" };
	}
	return { keyKind: "none", reason: "invalid_key" };
}

export function resolveSupabasePublicConfig(input: PublicConfigInput): SupabasePublicConfig {
	const url = normalizeSupabaseUrl(input.url);
	const key = (input.publishableKey ?? "").trim() || (input.anonKey ?? "").trim();
	const { keyKind, reason: keyReason } = classifySupabaseKey(key);
	const base = { url, anonKey: key, keyKind };
	if (!url) {
		return { ...base, configured: false, reason: (input.url ?? "").trim() ? "invalid_url" : "missing_url" };
	}
	if (keyReason !== "ok") return { ...base, configured: false, reason: keyReason };
	return { ...base, configured: true, reason: "ok" };
}

function envValue(name: string): string | undefined {
	// Literal property accesses keep Next's build-time NEXT_PUBLIC_ inlining.
	switch (name) {
		case "NEXT_PUBLIC_SUPABASE_URL": return typeof process !== "undefined" ? process.env.NEXT_PUBLIC_SUPABASE_URL : undefined;
		case "NEXT_PUBLIC_SUPABASE_ANON_KEY": return typeof process !== "undefined" ? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY : undefined;
		case "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY": return typeof process !== "undefined" ? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY : undefined;
		default: return undefined;
	}
}

/** Browser/renderer configuration: build-time env first, embedded public JSON second. */
export function supabasePublicConfig(): SupabasePublicConfig {
	return resolveSupabasePublicConfig({
		url: envValue("NEXT_PUBLIC_SUPABASE_URL") ?? EMBEDDED.url,
		anonKey: envValue("NEXT_PUBLIC_SUPABASE_ANON_KEY") ?? EMBEDDED.anonKey,
		publishableKey: envValue("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"),
	});
}

/** Server-side view for /api/account/config: runtime env first (a Web deploy
 * can still set env at runtime), embedded public JSON second. */
export function serverSupabasePublicConfig(): SupabasePublicConfig {
	return resolveSupabasePublicConfig({
		url: envValue("NEXT_PUBLIC_SUPABASE_URL") || EMBEDDED.url,
		anonKey: envValue("NEXT_PUBLIC_SUPABASE_ANON_KEY") || EMBEDDED.anonKey,
		publishableKey: envValue("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"),
	});
}

export const SUPABASE_CONFIG_KEYS = ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"] as const;
