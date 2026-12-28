/**
 * E2E vault crypto — interop vectors + envelope/AAD/KDF rules.
 *
 * tests/fixtures/account-vault-vectors.json was generated INDEPENDENTLY with
 * Node's crypto module (PBKDF2-HMAC-SHA256 600000 + AES-256-GCM, AAD
 * "learnharness-api-keys-v1", standard base64 with padding). The desktop
 * implementation below is WebCrypto (`crypto.subtle`), so decrypting the
 * fixture and reproducing the exact ciphertext proves the wire format. Android
 * must use the same envelope/AAD/base64 rules (lead-confirmed contract).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import {
	VAULT_AAD_TEXT,
	VAULT_ITERATIONS,
	base64ToBytes,
	bytesToBase64,
	checkVaultEnvelope,
	decryptVault,
	decryptVaultWithKey,
	deriveVaultKey,
	encryptVault,
	encryptVaultWithKey,
	extractVaultKeys,
	isVaultKeyName,
	parseVaultPlaintext,
	vaultPlaintext,
	type VaultEnvelope,
} from "../lib/account/vault-crypto.ts";
import { AccountError } from "../lib/account/errors.ts";

interface Vector {
	passphrase: string;
	saltHex: string;
	ivHex: string;
	plaintext: string;
	envelope: VaultEnvelope;
}
const vectors = JSON.parse(fs.readFileSync(new URL("./fixtures/account-vault-vectors.json", import.meta.url), "utf8")) as { vectors: Vector[] };

function hex(bytes: Uint8Array): string {
	return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

describe("vault crypto — independent Node-crypto interop vectors", () => {
	for (const vector of vectors.vectors) {
		it(`decrypts vector with passphrase "${vector.passphrase.slice(0, 12)}…" and parses the plaintext keys`, async () => {
			assert.equal(VAULT_AAD_TEXT, "learnharness-api-keys-v1");
			const checked = checkVaultEnvelope(vector.envelope);
			assert.equal(checked.ok, true);
			if (!checked.ok) return;
			assert.equal(checked.envelope.iterations, 600_000);
			assert.equal(hex(base64ToBytes(checked.envelope.salt)), vector.saltHex);
			assert.equal(hex(base64ToBytes(checked.envelope.iv)), vector.ivHex);
			const { keys } = await decryptVault(vector.envelope, vector.passphrase);
			const expected = (JSON.parse(vector.plaintext) as { keys: Record<string, string> }).keys;
			assert.deepEqual(keys, expected);
			assert.equal(JSON.stringify({ v: 1, keys: Object.fromEntries(Object.keys(keys).sort().map(name => [name, keys[name]])) }), vector.plaintext);
		});

		it("reproduces the exact ciphertext when given the same derived key/salt/IV (byte compatibility)", async () => {
			const envelope = vector.envelope;
			const key = await deriveVaultKey(vector.passphrase, envelope.salt, envelope.iterations);
			const parsed = JSON.parse(vector.plaintext) as { keys: Record<string, string> };
			const again = await encryptVaultWithKey(key, parsed.keys, {
				salt: envelope.salt,
				iterations: envelope.iterations,
				iv: base64ToBytes(envelope.iv),
			});
			assert.equal(again.ciphertext, envelope.ciphertext);
			assert.equal(again.salt, envelope.salt);
			assert.equal(again.iv, envelope.iv);
			assert.equal(again.alg, "AES-256-GCM");
			assert.equal(again.kdf, "PBKDF2-HMAC-SHA256");
			// Base64 is standard with '=' padding (no base64url characters).
			assert.match(again.ciphertext, /^[A-Za-z0-9+/]+={0,2}$/);
		});

		it("rejects a wrong passphrase with vault_wrong_passphrase and returns no plaintext", async () => {
			const envelope = vector.envelope;
			await assert.rejects(
				() => decryptVault(envelope, `${vector.passphrase}-wrong`),
				(error: unknown) => error instanceof AccountError && error.code === "vault_wrong_passphrase",
			);
		});
	}
});

describe("vault envelope validation", () => {
	const base = vectors.vectors[0]!.envelope;

	it("records the fixed KDF/AAD parameters", () => {
		assert.equal(VAULT_ITERATIONS, 600_000);
		assert.equal(base.v, 1);
		assert.equal(base.alg, "AES-256-GCM");
		assert.equal(base.kdf, "PBKDF2-HMAC-SHA256");
		assert.equal(base.iterations, 600_000);
		assert.equal(base64ToBytes(base.salt).length, 16);
		assert.equal(base64ToBytes(base.iv).length, 12);
		assert.ok(base64ToBytes(base.ciphertext).length >= 16);
	});

	it("marks unknown v/alg/kdf as unsupported (never corrupt, never overwritten)", () => {
		for (const patch of [{ v: 2 }, { alg: "AES-256-CBC" }, { kdf: "scrypt" }]) {
			const result = checkVaultEnvelope({ ...base, ...patch });
			assert.equal(result.ok, false);
			if (!result.ok) assert.equal(result.reason, "unsupported");
		}
	});

	it("marks malformed salt/iv/ciphertext/base64/iterations as corrupt", () => {
		const corrupt: unknown[] = [
			{ ...base, salt: bytesToBase64(new Uint8Array(8)) },
			{ ...base, iv: bytesToBase64(new Uint8Array(16)) },
			{ ...base, ciphertext: bytesToBase64(new Uint8Array(8)) },
			{ ...base, iv: "not base64!" },
			{ ...base, salt: base.salt.replace(/=+$/, "") },
			{ ...base, iterations: 0 },
			{ ...base, iterations: 600_000.5 },
			{ ...base, salt: undefined },
			null,
			[],
			"envelope",
		];
		for (const value of corrupt) {
			const result = checkVaultEnvelope(value);
			assert.equal(result.ok, false, JSON.stringify(value));
			if (!result.ok) assert.equal(result.reason, "corrupt");
		}
	});

	it("fails authentication when the ciphertext, IV, salt or AAD changes", async () => {
		const vector = vectors.vectors[0]!;
		const { key } = await decryptVault(vector.envelope, vector.passphrase);
		const tampered = [
			{ ...vector.envelope, ciphertext: bytesToBase64(Uint8Array.from(base64ToBytes(vector.envelope.ciphertext), (b, i) => i === 0 ? b ^ 0x01 : b)) },
			{ ...vector.envelope, iv: bytesToBase64(Uint8Array.from(base64ToBytes(vector.envelope.iv), (b, i) => i === 0 ? b ^ 0x01 : b)) },
		];
		for (const envelope of tampered) {
			await assert.rejects(
				() => decryptVaultWithKey(key, envelope),
				(error: unknown) => error instanceof AccountError && error.code === "vault_wrong_passphrase",
			);
		}
		// A tampered salt changes the derived key in the one-shot decrypt path.
		const offSalt = { ...vector.envelope, salt: bytesToBase64(Uint8Array.from(base64ToBytes(vector.envelope.salt), (b, i) => i === 0 ? b ^ 0x01 : b)) };
		await assert.rejects(
			() => decryptVault(offSalt, vector.passphrase),
			(error: unknown) => error instanceof AccountError && error.code === "vault_wrong_passphrase",
		);
		// The AAD is fixed: encrypting with different additionalData yields a
		// different tag that our decrypt (fixed AAD) rejects.
		const wrongAad = await globalThis.crypto.subtle.encrypt(
			{ name: "AES-GCM", iv: base64ToBytes(vector.envelope.iv) as BufferSource, additionalData: new TextEncoder().encode("learnharness-api-keys-v2") as BufferSource, tagLength: 128 },
			key,
			new TextEncoder().encode(vector.plaintext) as BufferSource,
		);
		await assert.rejects(
			() => decryptVaultWithKey(key, { ...vector.envelope, ciphertext: bytesToBase64(new Uint8Array(wrongAad)) }),
			(error: unknown) => error instanceof AccountError && error.code === "vault_wrong_passphrase",
		);
	});
});

describe("vault key lifecycle helpers", () => {
	it("encrypting twice with the same key/salt uses a fresh random IV and never the same ciphertext", async () => {
		const keys = { DEEPSEEK_API_KEY: "sk-a", OPENAI_API_KEY: "sk-b" };
		const passphrase = "qingxue-test-passphrase-9";
		const first = await encryptVault(keys, passphrase);
		// Reuse the same derived key + salt (the incremental-write path): only
		// the IV (and ciphertext) change.
		const second = await encryptVaultWithKey(first.key, keys, { salt: first.salt, iterations: first.envelope.iterations });
		assert.equal(second.salt, first.salt);
		assert.equal(second.iterations, 600_000);
		assert.notEqual(second.iv, first.envelope.iv);
		assert.notEqual(second.ciphertext, first.envelope.ciphertext);
		assert.deepEqual(await decryptVaultWithKey(first.key, second), keys);
		// A passphrase change mints a new salt and a new derived key.
		const changed = await encryptVault(keys, "qingxue-test-passphrase-10");
		assert.notEqual(changed.salt, first.salt);
		assert.deepEqual((await decryptVault(changed.envelope, "qingxue-test-passphrase-10")).keys, keys);
	});

	it("accepts short legacy passphrases on unlock but refuses weak passphrases when setting one", async () => {
		const keys = { DEEPSEEK_API_KEY: "sk-legacy" };
		const legacy = await encryptVault(keys, "short"); // e.g. created by another client
		assert.deepEqual((await decryptVault(legacy.envelope, "short")).keys, keys);
		// The minimum length is a controller/UI policy for SETTING a passphrase
		// (assertVaultPassphrase), not a wire-format restriction on unlocking.
		const { assertVaultPassphrase } = await import("../lib/account/vault-crypto.ts");
		assert.throws(() => assertVaultPassphrase("short"), (error: unknown) => error instanceof AccountError && error.code === "vault_weak_passphrase");
		assert.doesNotThrow(() => assertVaultPassphrase("long-enough-passphrase"));
	});

	it("plaintext is deterministic, sorted and only string→string", () => {
		const text = new TextDecoder().decode(vaultPlaintext({ OPENAI_API_KEY: "b", DEEPSEEK_API_KEY: "a" }));
		assert.equal(text, '{"v":1,"keys":{"DEEPSEEK_API_KEY":"a","OPENAI_API_KEY":"b"}}');
		assert.deepEqual(parseVaultPlaintext(new TextEncoder().encode(text)), { DEEPSEEK_API_KEY: "a", OPENAI_API_KEY: "b" });
		assert.throws(() => parseVaultPlaintext(new TextEncoder().encode('{"v":1,"keys":{"X":1}}')), (error: unknown) => error instanceof AccountError && error.code === "vault_corrupt");
		assert.throws(() => parseVaultPlaintext(new TextEncoder().encode('{"v":2,"keys":{}}')), (error: unknown) => error instanceof AccountError && error.code === "vault_corrupt");
		assert.throws(() => vaultPlaintext({ "LH_CUSTOM_AUTH_BINDING": "x" }), (error: unknown) => error instanceof AccountError && error.code === "vault_corrupt");
	});

	it("extracts only API-key-shaped auth.json entries (never OAuth bindings, custom STT objects or reserved records)", () => {
		const raw = {
			DEEPSEEK_API_KEY: "sk-deepseek",
			OPENAI_API_KEY: "sk-openai",
			MOONSHOT_API_KEY: "sk-moonshot",
			DASHSCOPE_API_KEY: "sk-dashscope",
			ZHIPU_API_KEY: "sk-zhipu",
			SILICONFLOW_API_KEY: "sk-siliconflow",
			CUSTOM_OPENAI_API_KEY: "sk-custom",
			HF_TOKEN: "hf-token",
			TAVILY_API_KEY: "tvly",
			__learnharness_custom_provider_binding: "binding-id",
			LH_CUSTOM_AUTH_BINDING: '{"x":1}',
			LH_CUSTOM_STT_AUTH: { baseUrl: "https://x", key: "secret" },
			SOME_OAUTH_REFRESH: "oauth-token",
			EMPTY_API_KEY: "",
		};
		assert.deepEqual(Object.keys(extractVaultKeys(raw)), [
			"CUSTOM_OPENAI_API_KEY", "DASHSCOPE_API_KEY", "DEEPSEEK_API_KEY", "EMPTY_API_KEY", "HF_TOKEN",
			"MOONSHOT_API_KEY", "OPENAI_API_KEY", "SILICONFLOW_API_KEY", "TAVILY_API_KEY", "ZHIPU_API_KEY",
		]);
		assert.equal(isVaultKeyName("LH_CUSTOM_STT_AUTH"), false);
		assert.equal(isVaultKeyName("__learnharness_custom_provider_binding"), false);
		assert.equal(isVaultKeyName("GITHUB_TOKEN"), false);
		assert.equal(isVaultKeyName("ANTHROPIC_API_KEY"), true);
	});
});
