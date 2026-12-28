/**
 * Qingxue account cloud — deterministic hashing helpers (browser-safe).
 *
 * Supabase stores payloads as `jsonb`, which does NOT preserve object key
 * order. Every content hash used for change detection therefore runs over a
 * key-sorted serialization (`stableStringify`) so a value round-tripped
 * through Postgres hashes identically on every device. Hashes are local
 * bookkeeping only — they are never uploaded.
 */

/** Deterministic JSON with recursively sorted object keys. Arrays keep their
 * order; `undefined` object members are dropped exactly like JSON.stringify. */
export function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(item => stableStringify(item === undefined ? null : item)).join(",")}]`;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).filter(key => record[key] !== undefined).sort();
	return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
	let out = "";
	for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
	return out;
}

/** SHA-256 hex of UTF-8 text via WebCrypto (browser + Node >= 20). */
export async function sha256Hex(text: string): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest("SHA-256", encoder.encode(text));
	return toHex(new Uint8Array(digest));
}

/** Hash of a JSON payload (key-order independent). */
export async function hashPayload(value: unknown): Promise<string> {
	return sha256Hex(stableStringify(value));
}

/** Hash of raw text content (knowledge-graph files). */
export async function hashText(text: string): Promise<string> {
	return sha256Hex(text);
}

/** The hash recorded for a tombstone; never collides with a sha256 hex. */
export const DELETED_HASH = "deleted";
