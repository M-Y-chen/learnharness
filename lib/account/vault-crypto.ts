/**
 * Qingxue account cloud — end-to-end encrypted API-key vault (browser-safe).
 *
 * Wire-compatible with Android (BRIEF §2.6 / lead-confirmed contract):
 *
 *   envelope: { v:1, alg:"AES-256-GCM", kdf:"PBKDF2-HMAC-SHA256",
 *               iterations:600000, salt:<b64 16B>, iv:<b64 12B>,
 *               ciphertext:<b64 ciphertext||16B GCM tag> }
 *   plaintext: UTF-8 JSON {"v":1,"keys":{"DEEPSEEK_API_KEY":"...",...}}
 *   AAD: UTF-8 "learnharness-api-keys-v1"
 *   PBKDF2-HMAC-SHA256, 600000 iterations → 256-bit key; AES-256-GCM, 12B IV, 128-bit tag.
 *   Base64 is the standard alphabet with '=' padding.
 *
 * Key lifecycle (lead-confirmed): within one passphrase lifetime a vault write
 * keeps the existing salt/iterations/kdf/alg and only mints a fresh random
 * 12-byte IV (never reuse key+IV). Changing or resetting the passphrase mints
 * a new salt and re-derives the key. Derived keys stay in memory only.
 *
 * The passphrase, derived key and plaintext never leave this device: only the
 * envelope is ever sent to Supabase. Errors use stable AccountError codes.
 */
import { AccountError } from "./errors.ts";

export const VAULT_AAD_TEXT = "learnharness-api-keys-v1";
export const VAULT_VERSION = 1;
export const VAULT_ALG = "AES-256-GCM";
export const VAULT_KDF = "PBKDF2-HMAC-SHA256";
export const VAULT_ITERATIONS = 600_000;
export const VAULT_SALT_BYTES = 16;
export const VAULT_IV_BYTES = 12;
export const VAULT_TAG_BYTES = 16;
/** Minimum UI/API passphrase length. Not part of the wire format. */
export const VAULT_MIN_PASSPHRASE_LENGTH = 8;
export const VAULT_MAX_PASSPHRASE_LENGTH = 1024;

export interface VaultEnvelope {
	v: 1;
	alg: "AES-256-GCM";
	kdf: "PBKDF2-HMAC-SHA256";
	iterations: number;
	salt: string;
	iv: string;
	ciphertext: string;
}

export type VaultKeyMap = Record<string, string>;

const AAD = new TextEncoder().encode(VAULT_AAD_TEXT);
const encoder = new TextEncoder();

// ── Base64 (standard alphabet, '=' padding) ────────────────────────────────

export function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return btoa(binary);
}

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function base64ToBytes(text: string): Uint8Array {
	if (typeof text !== "string" || text.length % 4 !== 0 || !BASE64_PATTERN.test(text)) throw new AccountError("vault_corrupt", "Vault field is not canonical base64");
	const binary = atob(text);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

function randomBytes(length: number): Uint8Array {
	const bytes = new Uint8Array(length);
	globalThis.crypto.getRandomValues(bytes);
	return bytes;
}

// ── Key names eligible for the vault ───────────────────────────────────────

/**
 * Which auth.json entries are API keys. The desktop auth.json is the flat
 * BYOK map; reserved control records (`LH_CUSTOM_AUTH_BINDING`,
 * `LH_CUSTOM_STT_AUTH`, …) and OAuth material are NOT API keys and must never
 * enter the vault. Eligible: known model/search/STT API-key env vars
 * (`*_API_KEY`, `*_API_TOKEN`, `HF_TOKEN`), which covers the Android canonical
 * names (DEEPSEEK_API_KEY, OPENAI_API_KEY, MOONSHOT_API_KEY,
 * DASHSCOPE_API_KEY, ZHIPU_API_KEY, SILICONFLOW_API_KEY,
 * CUSTOM_OPENAI_API_KEY) and desktop additions. Unknown key names from other
 * platforms are preserved when merged.
 */
const VAULT_KEY_NAME = /^(?:[A-Z][A-Z0-9_]*(?:_API_KEY|_API_TOKEN)|HF_TOKEN)$/;

export function isVaultKeyName(name: string): boolean {
	if (name.startsWith("LH_") || name.startsWith("__")) return false;
	return VAULT_KEY_NAME.test(name);
}

/** Only API-key-shaped string entries of a raw auth.json map. */
export function extractVaultKeys(raw: Record<string, unknown> | null | undefined): VaultKeyMap {
	const keys: VaultKeyMap = {};
	if (!raw || typeof raw !== "object") return keys;
	for (const name of Object.keys(raw).sort()) {
		const value = raw[name];
		if (typeof value === "string" && isVaultKeyName(name)) keys[name] = value;
	}
	return keys;
}

// ── Envelope shape ─────────────────────────────────────────────────────────

export type EnvelopeCheck =
	| { ok: true; envelope: VaultEnvelope }
	| { ok: false; reason: "unsupported" | "corrupt"; detail?: string };

/** Validate an envelope from the cloud. An unknown version/algorithm/KDF is
 * reported as `unsupported` so callers keep it untouched and stay locked
 * instead of overwriting a newer format. */
export function checkVaultEnvelope(value: unknown): EnvelopeCheck {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "corrupt", detail: "not an object" };
	const raw = value as Record<string, unknown>;
	if (raw.v !== VAULT_VERSION || raw.alg !== VAULT_ALG || raw.kdf !== VAULT_KDF) {
		return { ok: false, reason: "unsupported", detail: `unsupported vault format v=${String(raw.v)} alg=${String(raw.alg)} kdf=${String(raw.kdf)}` };
	}
	const iterations = raw.iterations;
	if (typeof iterations !== "number" || !Number.isSafeInteger(iterations) || iterations < 1 || iterations > 5_000_000) {
		return { ok: false, reason: "corrupt", detail: "invalid iterations" };
	}
	if (typeof raw.salt !== "string" || typeof raw.iv !== "string" || typeof raw.ciphertext !== "string") {
		return { ok: false, reason: "corrupt", detail: "missing base64 fields" };
	}
	let salt: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array;
	try {
		salt = base64ToBytes(raw.salt);
		iv = base64ToBytes(raw.iv);
		ciphertext = base64ToBytes(raw.ciphertext);
	} catch {
		return { ok: false, reason: "corrupt", detail: "invalid base64" };
	}
	if (salt.length !== VAULT_SALT_BYTES) return { ok: false, reason: "corrupt", detail: "salt must be 16 bytes" };
	if (iv.length !== VAULT_IV_BYTES) return { ok: false, reason: "corrupt", detail: "iv must be 12 bytes" };
	if (ciphertext.length < VAULT_TAG_BYTES) return { ok: false, reason: "corrupt", detail: "ciphertext shorter than GCM tag" };
	return {
		ok: true,
		envelope: {
			v: 1,
			alg: VAULT_ALG,
			kdf: VAULT_KDF,
			iterations,
			salt: raw.salt,
			iv: raw.iv,
			ciphertext: raw.ciphertext,
		},
	};
}

function requireEnvelope(value: unknown): VaultEnvelope {
	const checked = checkVaultEnvelope(value);
	if (checked.ok) return checked.envelope;
	throw new AccountError(checked.reason === "unsupported" ? "vault_unsupported" : "vault_corrupt", checked.detail ?? "invalid vault envelope");
}

// ── Plaintext ──────────────────────────────────────────────────────────────

/** Deterministic plaintext: sorted keys, no whitespace. */
export function vaultPlaintext(keys: VaultKeyMap): Uint8Array {
	const sorted: VaultKeyMap = {};
	for (const name of Object.keys(keys).sort()) {
		if (name.startsWith("LH_") || name.startsWith("__")) throw new AccountError("vault_corrupt", "reserved auth record cannot enter the vault");
		if (typeof keys[name] !== "string") throw new AccountError("vault_corrupt", "vault values must be strings");
		sorted[name] = keys[name]!;
	}
	return encoder.encode(JSON.stringify({ v: 1, keys: sorted }));
}

export function parseVaultPlaintext(bytes: Uint8Array): VaultKeyMap {
	let parsed: unknown;
	try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
	catch { throw new AccountError("vault_corrupt", "vault plaintext is not valid JSON"); }
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new AccountError("vault_corrupt", "vault plaintext is not an object");
	const record = parsed as { v?: unknown; keys?: unknown };
	if (record.v !== 1 || record.keys === null || typeof record.keys !== "object" || Array.isArray(record.keys)) {
		throw new AccountError("vault_corrupt", "vault plaintext has an unexpected shape");
	}
	const keys: VaultKeyMap = {};
	for (const [name, value] of Object.entries(record.keys as Record<string, unknown>)) {
		if (typeof value !== "string") throw new AccountError("vault_corrupt", "vault values must be strings");
		if (name.startsWith("LH_") || name.startsWith("__")) throw new AccountError("vault_corrupt", "reserved auth record in vault");
		keys[name] = value;
	}
	return keys;
}

// ── KDF + AES-GCM ──────────────────────────────────────────────────────────

export function assertVaultPassphrase(passphrase: unknown): asserts passphrase is string {
	if (typeof passphrase !== "string" || passphrase.length < VAULT_MIN_PASSPHRASE_LENGTH) {
		throw new AccountError("vault_weak_passphrase");
	}
	if (passphrase.length > VAULT_MAX_PASSPHRASE_LENGTH) throw new AccountError("vault_weak_passphrase");
}

/** Derive the 256-bit AES-GCM key (non-extractable) from a passphrase + salt. */
export async function deriveVaultKey(passphrase: string, salt: Uint8Array | string, iterations: number = VAULT_ITERATIONS): Promise<CryptoKey> {
	// Unlock must accept any passphrase an existing vault was created with
	// (Android may not enforce the desktop's minimum length); the minimum is
	// enforced when SETTING a passphrase (assertVaultPassphrase in the controller).
	if (typeof passphrase !== "string" || passphrase.length === 0 || passphrase.length > VAULT_MAX_PASSPHRASE_LENGTH) throw new AccountError("vault_weak_passphrase");
	const saltBytes = typeof salt === "string" ? base64ToBytes(salt) : salt;
	if (saltBytes.length !== VAULT_SALT_BYTES) throw new AccountError("vault_corrupt", "salt must be 16 bytes");
	if (!Number.isSafeInteger(iterations) || iterations < 1) throw new AccountError("vault_corrupt", "invalid iterations");
	const baseKey = await globalThis.crypto.subtle.importKey("raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
	return globalThis.crypto.subtle.deriveKey(
		{ name: "PBKDF2", hash: "SHA-256", salt: saltBytes as BufferSource, iterations },
		baseKey,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt", "decrypt"],
	);
}

/**
 * Encrypt a key map with an already-derived key. Keeps the supplied salt (the
 * passphrase lifetime's salt) and mints a fresh random 12-byte IV unless a
 * test vector supplies one. `iterations` is recorded for other devices.
 */
export async function encryptVaultWithKey(
	key: CryptoKey,
	keys: VaultKeyMap,
	options: { salt: string; iterations?: number; iv?: Uint8Array } = { salt: "" },
): Promise<VaultEnvelope> {
	const saltBytes = base64ToBytes(options.salt);
	if (saltBytes.length !== VAULT_SALT_BYTES) throw new AccountError("vault_corrupt", "salt must be 16 bytes");
	const iterations = options.iterations ?? VAULT_ITERATIONS;
	const iv = options.iv ?? randomBytes(VAULT_IV_BYTES);
	if (iv.length !== VAULT_IV_BYTES) throw new AccountError("vault_corrupt", "iv must be 12 bytes");
	const ciphertext = await globalThis.crypto.subtle.encrypt(
		{ name: "AES-GCM", iv: iv as BufferSource, additionalData: AAD as BufferSource, tagLength: 128 },
		key,
		vaultPlaintext(keys) as BufferSource,
	);
	return {
		v: 1,
		alg: VAULT_ALG,
		kdf: VAULT_KDF,
		iterations,
		salt: options.salt,
		iv: bytesToBase64(iv),
		ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
	};
}

/** Decrypt with an already-derived key. Throws `vault_wrong_passphrase` when
 * the GCM tag fails (wrong key OR tampered envelope) — never returns partial
 * plaintext. */
export async function decryptVaultWithKey(key: CryptoKey, envelopeInput: unknown): Promise<VaultKeyMap> {
	const envelope = requireEnvelope(envelopeInput);
	const iv = base64ToBytes(envelope.iv);
	const ciphertext = base64ToBytes(envelope.ciphertext);
	let plaintext: ArrayBuffer;
	try {
		plaintext = await globalThis.crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: iv as BufferSource, additionalData: AAD as BufferSource, tagLength: 128 },
			key,
			ciphertext as BufferSource,
		);
	} catch (error) {
		throw new AccountError("vault_wrong_passphrase", "vault authentication failed", { cause: error });
	}
	return parseVaultPlaintext(new Uint8Array(plaintext));
}

/** One-shot encrypt (new random salt, new derived key, new IV). Use only when
 * setting/changing/resetting the passphrase; incremental writes reuse the
 * derived key + salt via encryptVaultWithKey. */
export async function encryptVault(keys: VaultKeyMap, passphrase: string, options: { salt?: Uint8Array; iterations?: number; iv?: Uint8Array } = {}): Promise<{ envelope: VaultEnvelope; key: CryptoKey; salt: string }> {
	if (typeof passphrase !== "string" || passphrase.length === 0 || passphrase.length > VAULT_MAX_PASSPHRASE_LENGTH) throw new AccountError("vault_weak_passphrase");
	const saltBytes = options.salt ?? randomBytes(VAULT_SALT_BYTES);
	const iterations = options.iterations ?? VAULT_ITERATIONS;
	const key = await deriveVaultKey(passphrase, saltBytes, iterations);
	const salt = bytesToBase64(saltBytes);
	const envelope = await encryptVaultWithKey(key, keys, { salt, iterations, iv: options.iv });
	return { envelope, key, salt };
}

/** One-shot decrypt (derives the key from the envelope's salt + iterations). */
export async function decryptVault(envelopeInput: unknown, passphrase: string): Promise<{ keys: VaultKeyMap; key: CryptoKey }> {
	const envelope = requireEnvelope(envelopeInput);
	const key = await deriveVaultKey(passphrase, envelope.salt, envelope.iterations);
	const keys = await decryptVaultWithKey(key, envelope);
	return { keys, key };
}

/** Identify a derived-key cache entry by KDF parameters (salt + iterations). */
export function vaultKdfId(envelope: Pick<VaultEnvelope, "salt" | "iterations">): string {
	return `${envelope.iterations}:${envelope.salt}`;
}
