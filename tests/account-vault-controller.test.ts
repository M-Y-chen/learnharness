/**
 * E2E vault controller — passphrase lifecycle against an in-memory local
 * auth.json mirror and a cloud fake with real LWW + return-current-row
 * semantics. Covers the lead-confirmed salt/IV contract:
 *  - set/reset mints a new salt + key; incremental writes keep the salt and
 *    mint a fresh IV; the derived key is cached in memory by (salt, iterations);
 *  - a remote salt change clears the cache and NEVER overwrites the remote;
 *  - a rejected same-salt push decrypts the newer remote, merges local edits /
 *    removals (unknown keys preserved), re-encrypts with a new IV and retries;
 *  - unknown format is never overwritten; wrong passphrase changes nothing;
 *  - new-device recovery, local removals and local-conflict safety.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { VaultController, type VaultCloud, type VaultLocal } from "../lib/account/vault-controller.ts";
import { hashPayload } from "../lib/account/hash.ts";
import { AccountError } from "../lib/account/errors.ts";
import { bytesToBase64, checkVaultEnvelope, decryptVault, deriveVaultKey, encryptVault, encryptVaultWithKey, isVaultKeyName, VAULT_ITERATIONS, type VaultEnvelope, type VaultKeyMap } from "../lib/account/vault-crypto.ts";
import { emptySyncMeta, SYNC_COLLECTION, type ApplyResult, type LocalSecretsSnapshot, type PushRecord, type SyncMeta, type SyncRecordRow } from "../lib/account/types.ts";
import type { SyncMetaStore } from "../lib/account/sync-engine.ts";

const BASE = Date.parse("2026-12-27T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const USER = "11111111-1111-4111-8111-111111111111";
const PASS = "correct horse battery staple";
const PASS2 = "another long sync passphrase";

class FakeLocal implements VaultLocal {
	keys: Record<string, string> = {};
	conflictNext = false;
	async readSecrets(): Promise<LocalSecretsSnapshot> {
		const hash = await hashPayload(this.keys);
		return { exists: Object.keys(this.keys).length > 0, keys: { ...this.keys }, hash, updatedAt: iso(BASE) };
	}
	async applySecrets(keys: Record<string, string>, baseHash: string | null, options: { removeMissing?: boolean } = {}): Promise<ApplyResult> {
		if (this.conflictNext) { this.conflictNext = false; return { key: "api_keys", applied: false, conflict: true }; }
		const currentHash = await hashPayload(this.keys);
		if (currentHash !== (baseHash ?? "")) return { key: "api_keys", applied: false, conflict: true };
		const next = { ...this.keys };
		for (const [name, value] of Object.entries(keys)) if (isVaultKeyName(name) && typeof value === "string") next[name] = value;
		if (options.removeMissing) for (const name of Object.keys(this.keys)) if (isVaultKeyName(name) && !(name in keys)) delete next[name];
		this.keys = next;
		return { key: "api_keys", applied: true };
	}
}

class FakeVaultCloud implements VaultCloud {
	rows = new Map<string, SyncRecordRow>();
	pushCalls: PushRecord[][] = [];
	beforePush?: (record: PushRecord) => void;
	setVault(payload: unknown, ts: number): void {
		this.rows.set("api_keys", { collection: SYNC_COLLECTION.secrets, record_id: "api_keys", payload: structuredClone(payload), deleted: false, client_updated_at: iso(ts) });
	}
	vaultRow(): SyncRecordRow | null {
		const row = this.rows.get("api_keys");
		return row ? structuredClone(row) : null;
	}
	async getVaultRecord(): Promise<SyncRecordRow | null> {
		const row = this.rows.get("api_keys");
		return row && !row.deleted ? structuredClone(row) : null;
	}
	async pushVault(envelope: VaultEnvelope, clientUpdatedAt: string): Promise<SyncRecordRow[]> {
		const record: PushRecord = { collection: SYNC_COLLECTION.secrets, record_id: "api_keys", payload: envelope, deleted: false, client_updated_at: clientUpdatedAt };
		this.pushCalls.push([structuredClone(record)]);
		this.beforePush?.(structuredClone(record));
		const incomingTs = Date.parse(clientUpdatedAt);
		const existing = this.rows.get("api_keys");
		const existingTs = existing ? Date.parse(existing.client_updated_at) : Number.NEGATIVE_INFINITY;
		if (!existing || incomingTs >= existingTs) {
			this.rows.set("api_keys", { collection: SYNC_COLLECTION.secrets, record_id: "api_keys", payload: structuredClone(envelope), deleted: false, client_updated_at: iso(incomingTs) });
		}
		return [structuredClone(this.rows.get("api_keys")!)];
	}
}

class MemMeta implements SyncMetaStore {
	meta: SyncMeta | null;
	constructor(bind = true) {
		this.meta = bind ? { version: 1, userId: USER, email: "a@example.com", boundAt: iso(BASE), records: {} } : emptySyncMeta();
	}
	async read(): Promise<SyncMeta | null> { return this.meta ? structuredClone(this.meta) : null; }
	async write(meta: SyncMeta): Promise<void> { this.meta = structuredClone(meta); }
}

function makeController(local = new FakeLocal(), cloud = new FakeVaultCloud(), meta = new MemMeta()) {
	let now = BASE;
	const controller = new VaultController({ local, cloud, meta, now: () => now });
	return { local, cloud, meta, controller, setNow: (value: number) => { now = value; }, getNow: () => now };
}

async function envelopeWith(keys: VaultKeyMap, passphrase: string, salt?: string, tsSaltIterations?: number): Promise<VaultEnvelope> {
	if (!salt) return (await encryptVault(keys, passphrase)).envelope;
	const iterations = tsSaltIterations ?? VAULT_ITERATIONS;
	const key = await deriveVaultKey(passphrase, salt, iterations);
	return encryptVaultWithKey(key, keys, { salt, iterations });
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
	await assert.rejects(promise, (error: unknown) => error instanceof AccountError && error.code === code, `expected ${code}`);
}

describe("vault passphrase lifecycle", () => {
	it("set passphrase: new salt/key/IV, ciphertext only in the cloud, derived key cached; setting again refuses to overwrite", async () => {
		const w = makeController();
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-openai" };
		const before = await w.controller.inspect();
		assert.equal(before.status, "not_configured");
		assert.equal(before.hasCloudVault, false);

		const result = await w.controller.setPassphrase(PASS);
		assert.equal(result.keyCount, 2);
		assert.equal(result.pushed, true);
		assert.equal(w.controller.isUnlocked, true);
		const row = w.cloud.vaultRow()!;
		const envelope = row.payload as VaultEnvelope;
		const checked = checkVaultEnvelope(envelope);
		assert.equal(checked.ok, true);
		if (checked.ok) {
			assert.equal(checked.envelope.v, 1);
			assert.equal(checked.envelope.alg, "AES-256-GCM");
			assert.equal(checked.envelope.kdf, "PBKDF2-HMAC-SHA256");
			assert.equal(checked.envelope.iterations, 600_000);
		}
		const raw = JSON.stringify(row);
		assert.ok(!raw.includes("sk-deepseek") && !raw.includes("sk-openai") && !raw.includes(PASS), "only ciphertext + public parameters reach the cloud");
		assert.ok(!raw.includes("DEEPSEEK_API_KEY") && !raw.includes("OPENAI_API_KEY"), "key names are inside the ciphertext plaintext, not the envelope");
		assert.deepEqual((await decryptVault(envelope, PASS)).keys, { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-openai" });
		const vault = w.meta.meta!.vault!;
		assert.equal(vault.configured, true);
		assert.equal(vault.salt, envelope.salt);
		assert.equal(vault.lastEnvelopeHash, await hashPayload(envelope));
		assert.deepEqual(vault.lastVaultNames, ["DEEPSEEK_API_KEY", "OPENAI_API_KEY"]);
		assert.equal(vault.lastKeysHash, await hashPayload(w.local.keys));
		assert.deepEqual(w.local.keys, { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-openai" }, "local keys unchanged");

		const status = await w.controller.inspect();
		assert.equal(status.status, "unlocked");
		assert.equal(status.hasCloudVault, true);
		assert.equal(status.localKeyCount, 2);

		// A second plain set must not overwrite the existing cloud vault.
		await expectCode(w.controller.setPassphrase("a brand new passphrase"), "vault_already_exists");
		assert.equal(w.cloud.vaultRow()!.payload instanceof Object && (w.cloud.vaultRow()!.payload as VaultEnvelope).salt, envelope.salt);
		assert.equal(w.controller.isUnlocked, true);
	});

	it("incremental sync keeps the salt, mints a fresh IV, adds keys and propagates local removals (no resurrection)", async () => {
		const w = makeController();
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-openai" };
		await w.controller.setPassphrase(PASS);
		const first = w.cloud.vaultRow()!.payload as VaultEnvelope;
		const pushesAfterSet = w.cloud.pushCalls.length;

		// Locally add one key and remove another.
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek", MOONSHOT_API_KEY: "sk-moonshot" };
		const result = await w.controller.syncUnlocked();
		assert.equal(result.locked, false);
		assert.equal(result.pushed, true);
		assert.equal(w.cloud.pushCalls.length, pushesAfterSet + 1, "one incremental push");
		const second = w.cloud.vaultRow()!.payload as VaultEnvelope;
		assert.equal(second.salt, first.salt, "salt kept within one passphrase lifetime");
		assert.equal(second.iterations, 600_000);
		assert.notEqual(second.iv, first.iv, "a fresh IV every write");
		assert.notEqual(second.ciphertext, first.ciphertext);
		assert.ok(Date.parse(w.cloud.vaultRow()!.client_updated_at) > Date.parse(iso(BASE)));
		assert.deepEqual((await decryptVault(second, PASS)).keys, { DEEPSEEK_API_KEY: "sk-deepseek", MOONSHOT_API_KEY: "sk-moonshot" });
		assert.deepEqual(w.local.keys, { DEEPSEEK_API_KEY: "sk-deepseek", MOONSHOT_API_KEY: "sk-moonshot" });

		// A second pass with no changes is a no-op.
		const again = await w.controller.syncUnlocked();
		assert.equal(again.pushed, false);
		assert.equal(again.locked, false);
		assert.equal(w.cloud.pushCalls.length, pushesAfterSet + 1);

		// A "new device" unlocking with the same passphrase receives the vault WITHOUT the removed key.
		const device2Local = new FakeLocal();
		const device2 = new VaultController({ local: device2Local, cloud: w.cloud, meta: new MemMeta(), now: () => w.getNow() + 500 });
		const unlocked = await device2.unlock(PASS);
		assert.equal(unlocked.recovered, 2);
		assert.deepEqual(device2Local.keys, { DEEPSEEK_API_KEY: "sk-deepseek", MOONSHOT_API_KEY: "sk-moonshot" });
	});

	it("unlock recovers remote keys on a new device without pushing; a remote-added unknown key is preserved and merged", async () => {
		const w = makeController();
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek" };
		await w.controller.setPassphrase(PASS);
		w.local.keys["OPENAI_API_KEY"] = "sk-openai"; // let the controller push an incremental update
		await w.controller.syncUnlocked();
		const remote = w.cloud.vaultRow()!.payload as VaultEnvelope;
		const pushes = w.cloud.pushCalls.length;

		// New device (empty auth.json, no vault metadata).
		const local2 = new FakeLocal();
		const meta2 = new MemMeta();
		const device2 = new VaultController({ local: local2, cloud: w.cloud, meta: meta2, now: () => BASE + 10_000 });
		const result = await device2.unlock(PASS);
		assert.equal(result.recovered, 2);
		assert.equal(result.pushed, false, "nothing to push: the cloud already holds the merged map");
		assert.deepEqual(local2.keys, { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-openai" });
		assert.equal(w.cloud.pushCalls.length, pushes);
		assert.equal(device2.isUnlocked, true);
		assert.equal((await device2.inspect()).status, "unlocked");
		assert.equal((await device2.inspect()).localKeyCount, 2);
		const metaVault = meta2.meta!.vault!;
		assert.deepEqual(metaVault.lastVaultNames, ["DEEPSEEK_API_KEY", "OPENAI_API_KEY"]);
		assert.equal(metaVault.salt, remote.salt);
		assert.equal(metaVault.lastEnvelopeHash, await hashPayload(remote));

		// Another device adds a platform key (same salt, newer timestamp).
		const remoteKeys = { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-openai", ZHIPU_API_KEY: "sk-zhipu" };
		const updatedEnvelope = await envelopeWith(remoteKeys, PASS, remote.salt);
		w.cloud.setVault(updatedEnvelope, BASE + 1000);

		const sync = await device2.syncUnlocked();
		assert.equal(sync.locked, false);
		assert.equal(sync.pushed, false, "remote was authoritative and already complete");
		assert.equal(sync.merged, true);
		assert.deepEqual(local2.keys, remoteKeys);
		assert.equal(w.cloud.pushCalls.length, pushes, "no redundant push");
	});

	it("both sides changed: local edits win same-name conflicts, local removals apply, remote-only unknown keys survive, fresh IV", async () => {
		const w = makeController();
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-openai" };
		await w.controller.setPassphrase(PASS);
		const original = w.cloud.vaultRow()!.payload as VaultEnvelope;

		// Remote device adds ZHIPU and changes OPENAI; local adds MOONSHOT and removes OPENAI.
		const remoteKeys = { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-openai-remote", ZHIPU_API_KEY: "sk-zhipu" };
		w.cloud.setVault(await envelopeWith(remoteKeys, PASS, original.salt), BASE + 1000);
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek", MOONSHOT_API_KEY: "sk-moonshot" };

		const result = await w.controller.syncUnlocked();
		assert.equal(result.pushed, true);
		const finalEnvelope = w.cloud.vaultRow()!.payload as VaultEnvelope;
		assert.equal(finalEnvelope.salt, original.salt, "same passphrase → same salt");
		assert.notEqual(finalEnvelope.iv, original.iv);
		const decrypted = (await decryptVault(finalEnvelope, PASS)).keys;
		assert.deepEqual(decrypted, { DEEPSEEK_API_KEY: "sk-deepseek", MOONSHOT_API_KEY: "sk-moonshot", ZHIPU_API_KEY: "sk-zhipu" });
		assert.deepEqual(w.local.keys, decrypted);
		assert.equal(w.meta.meta!.vault!.lastVaultNames?.join(","), "DEEPSEEK_API_KEY,MOONSHOT_API_KEY,ZHIPU_API_KEY");
	});

	it("wrong passphrase: clear error, local auth.json and the cloud envelope untouched", async () => {
		const w = makeController();
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek" };
		await w.controller.setPassphrase(PASS);
		const rowBefore = w.cloud.vaultRow()!;
		const pushes = w.cloud.pushCalls.length;

		const local2 = new FakeLocal();
		local2.keys = { OPENAI_API_KEY: "sk-local-only" };
		const meta2 = new MemMeta();
		const device2 = new VaultController({ local: local2, cloud: w.cloud, meta: meta2, now: () => BASE + 1000 });
		const status = await device2.inspect();
		assert.equal(status.status, "locked");
		assert.equal(status.hasCloudVault, true);
		await expectCode(device2.unlock("wrong passphrase entirely"), "vault_wrong_passphrase");
		assert.deepEqual(local2.keys, { OPENAI_API_KEY: "sk-local-only" }, "local keys untouched");
		assert.equal(w.cloud.pushCalls.length, pushes, "no push on a wrong passphrase");
		assert.equal((await hashPayload(w.cloud.vaultRow()!.payload)), await hashPayload(rowBefore.payload), "cloud ciphertext untouched");
		assert.equal(device2.isUnlocked, false);
		assert.equal(meta2.meta!.vault, undefined, "no vault metadata written on failure");
		// The correct passphrase then unions local + remote.
		const ok = await device2.unlock(PASS);
		assert.equal(ok.recovered, 1);
		assert.equal(ok.pushed, true, "local-only key is merged into the vault");
		assert.deepEqual(local2.keys, { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-local-only" });
		assert.deepEqual((await decryptVault(w.cloud.vaultRow()!.payload, PASS)).keys, local2.keys);
	});

	it("reset passphrase: new salt/key/IV from local keys, only the new passphrase works; needs local keys", async () => {
		const w = makeController();
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-openai" };
		await w.controller.setPassphrase(PASS);
		const oldEnvelope = w.cloud.vaultRow()!.payload as VaultEnvelope;

		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek", CUSTOM_OPENAI_API_KEY: "sk-custom" };
		const result = await w.controller.resetPassphrase(PASS2);
		assert.equal(result.keyCount, 2);
		const newEnvelope = w.cloud.vaultRow()!.payload as VaultEnvelope;
		assert.notEqual(newEnvelope.salt, oldEnvelope.salt, "a new passphrase mints a new salt");
		assert.notEqual(newEnvelope.iv, oldEnvelope.iv);
		assert.deepEqual((await decryptVault(newEnvelope, PASS2)).keys, { DEEPSEEK_API_KEY: "sk-deepseek", CUSTOM_OPENAI_API_KEY: "sk-custom" });
		await expectCode(decryptVault(newEnvelope, PASS), "vault_wrong_passphrase");
		assert.equal(w.controller.isUnlocked, true);

		// A reset on a device with no local keys would wipe the cloud vault: refused.
		const emptyLocal = new FakeLocal();
		const device2 = new VaultController({ local: emptyLocal, cloud: w.cloud, meta: new MemMeta(), now: () => BASE + 2000 });
		await expectCode(device2.resetPassphrase("yet another passphrase"), "vault_no_local_keys");
		assert.equal((await hashPayload(w.cloud.vaultRow()!.payload)), await hashPayload(newEnvelope), "cloud vault untouched");
	});

	it("salt change from another device: cached key is dropped, remote is never overwritten, status shows saltChanged", async () => {
		const w = makeController();
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek" };
		await w.controller.setPassphrase(PASS);
		const pushes = w.cloud.pushCalls.length;

		// Another device resets the passphrase (new salt) while this device is unlocked.
		const otherKeys = { DEEPSEEK_API_KEY: "sk-deepseek", ZHIPU_API_KEY: "sk-zhipu" };
		const otherEnvelope = (await encryptVault(otherKeys, PASS2)).envelope;
		w.cloud.setVault(otherEnvelope, BASE + 5000);
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-local-edit" };

		const result = await w.controller.syncUnlocked();
		assert.equal(result.locked, true);
		assert.equal(result.saltChanged, true);
		assert.equal(w.controller.isUnlocked, false, "cached derived key cleared");
		assert.equal(w.cloud.pushCalls.length, pushes, "no write attempted against the new salt");
		assert.equal((await hashPayload(w.cloud.vaultRow()!.payload)), await hashPayload(otherEnvelope), "remote vault byte-identical");
		const status = await w.controller.inspect();
		assert.equal(status.status, "locked");
		assert.equal(status.saltChanged, true);
		assert.deepEqual(w.local.keys, { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-local-edit" }, "local keys untouched");

		// A subsequent incremental sync stays locked; unlocking requires the NEW passphrase.
		const again = await w.controller.syncUnlocked();
		assert.equal(again.locked, true);
		await expectCode(w.controller.unlock(PASS), "vault_wrong_passphrase");
		const unlocked = await w.controller.unlock(PASS2);
		assert.equal(unlocked.saltChanged, true);
		assert.equal(unlocked.pushed, true, "local-only key merged under the new salt");
		assert.equal(w.controller.isUnlocked, true);
		assert.deepEqual(w.local.keys, { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-local-edit", ZHIPU_API_KEY: "sk-zhipu" });
	});

	it("concurrent same-salt push rejected → decrypts remote, merges, re-encrypts with a new IV, retries", async () => {
		const w = makeController();
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek" };
		await w.controller.setPassphrase(PASS);
		const baseEnvelope = w.cloud.vaultRow()!.payload as VaultEnvelope;
		const pushesBefore = w.cloud.pushCalls.length;

		// Local edit pending...
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek", MOONSHOT_API_KEY: "sk-moonshot" };
		// ...while another device writes the same salt concurrently (newer ts) right before our push lands.
		let injected = false;
		const concurrentEnvelope = await envelopeWith({ DEEPSEEK_API_KEY: "sk-deepseek", ZHIPU_API_KEY: "sk-zhipu" }, PASS, baseEnvelope.salt);
		w.cloud.beforePush = record => {
			if (injected) return;
			injected = true;
			w.cloud.setVault(concurrentEnvelope, Date.parse(record.client_updated_at) + 100);
		};

		const result = await w.controller.syncUnlocked();
		assert.equal(result.locked, false);
		assert.equal(result.pushed, true);
		assert.equal(w.cloud.pushCalls.length, pushesBefore + 2, "one rejected attempt + one retry");
		const finalEnvelope = w.cloud.vaultRow()!.payload as VaultEnvelope;
		assert.equal(finalEnvelope.salt, baseEnvelope.salt, "same passphrase lifetime keeps the salt");
		assert.notEqual(finalEnvelope.iv, concurrentEnvelope.iv);
		assert.notEqual(finalEnvelope.iv, baseEnvelope.iv);
		const attemptIvs = w.cloud.pushCalls.map(call => (call[0]!.payload as VaultEnvelope).iv);
		assert.equal(new Set(attemptIvs).size, attemptIvs.length, "every push attempt uses a fresh IV (never key+IV twice)");
		assert.ok(!attemptIvs.includes(concurrentEnvelope.iv), "the rejected attempt's IV differs from the concurrent writer's");
		assert.equal(attemptIvs.at(-1), finalEnvelope.iv);
		assert.deepEqual((await decryptVault(finalEnvelope, PASS)).keys, { DEEPSEEK_API_KEY: "sk-deepseek", MOONSHOT_API_KEY: "sk-moonshot", ZHIPU_API_KEY: "sk-zhipu" });
		assert.deepEqual(w.local.keys, { DEEPSEEK_API_KEY: "sk-deepseek", MOONSHOT_API_KEY: "sk-moonshot", ZHIPU_API_KEY: "sk-zhipu" });
		assert.equal(w.meta.meta!.vault!.lastEnvelopeHash, await hashPayload(finalEnvelope));
	});

	it("concurrent DIFFERENT-salt push: stops writing, clears the cache and reports salt change", async () => {
		const w = makeController();
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek" };
		await w.controller.setPassphrase(PASS);
		const baseEnvelope = w.cloud.vaultRow()!.payload as VaultEnvelope;
		const pushesBefore = w.cloud.pushCalls.length;

		const otherEnvelope = (await encryptVault({ DEEPSEEK_API_KEY: "sk-other" }, PASS2)).envelope;
		w.cloud.beforePush = record => { w.cloud.setVault(otherEnvelope, Date.parse(record.client_updated_at) + 100); };
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek", MOONSHOT_API_KEY: "sk-moonshot" };

		const result = await w.controller.syncUnlocked();
		assert.equal(result.locked, true);
		assert.equal(result.saltChanged, true);
		assert.equal(w.controller.isUnlocked, false);
		assert.equal(w.cloud.pushCalls.length, pushesBefore + 1, "exactly one rejected attempt; no retry against the new salt");
		assert.equal(await hashPayload(w.cloud.vaultRow()!.payload), await hashPayload(otherEnvelope), "other device's vault untouched");
	});

	it("unknown v/alg/kdf vault: never overwritten; unlock/reset/inspect report it as unsupported", async () => {
		const w = makeController();
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek" };
		const future = { v: 2, alg: "XChaCha20-Poly1305", kdf: "argon2id", iterations: 3, salt: bytesToBase64(new Uint8Array(16)), iv: bytesToBase64(new Uint8Array(12)), ciphertext: bytesToBase64(new Uint8Array(32)) };
		w.cloud.setVault(future, BASE + 1000);
		const status = await w.controller.inspect();
		assert.equal(status.status, "unsupported");
		assert.equal(status.problem, "unsupported");
		await expectCode(w.controller.unlock(PASS), "vault_unsupported");
		await expectCode(w.controller.resetPassphrase(PASS2), "vault_unsupported");
		await expectCode(w.controller.setPassphrase(PASS2, { replace: true }), "vault_unsupported");
		assert.equal(w.cloud.pushCalls.length, 0, "no write attempted");
		assert.deepEqual(w.cloud.vaultRow()!.payload, future, "future-format vault left byte-identical");
		// A cached unlocked controller also refuses to touch it.
		const w2 = makeController();
		w2.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek" };
		await w2.controller.setPassphrase(PASS);
		w2.cloud.setVault(future, BASE + 9000);
		const sync = await w2.controller.syncUnlocked();
		assert.equal(sync.locked, true);
		assert.equal(sync.problem, "unsupported");
		assert.equal(w2.cloud.pushCalls.length, 1, "only the original set passphrase pushed; nothing after");
	});

	it("a corrupt envelope is reported as corrupt and left untouched", async () => {
		const w = makeController();
		w.cloud.setVault({ v: 1, alg: "AES-256-GCM", kdf: "PBKDF2-HMAC-SHA256", iterations: 600000, salt: "AAAA", iv: "AAAA", ciphertext: "AAAA" }, BASE);
		const status = await w.controller.inspect();
		assert.equal(status.status, "unsupported");
		assert.equal(status.problem, "corrupt");
		await expectCode(w.controller.unlock(PASS), "vault_corrupt");
		assert.equal(w.cloud.pushCalls.length, 0);
	});

	it("legacy shorter passphrases can still unlock an existing vault (minimum applies only when setting)", async () => {
		const w = makeController();
		const legacy = await encryptVault({ DEEPSEEK_API_KEY: "sk-legacy" }, "oldpass");
		w.cloud.setVault(legacy.envelope, BASE);
		const result = await w.controller.unlock("oldpass");
		assert.equal(result.recovered, 1);
		assert.deepEqual(w.local.keys, { DEEPSEEK_API_KEY: "sk-legacy" });
		const fresh = makeController();
		await expectCode(fresh.controller.setPassphrase("short"), "vault_weak_passphrase");
	});

	it("local API keys changing mid-merge aborts with local_conflict and does not advance metadata", async () => {
		const w = makeController();
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek" };
		await w.controller.setPassphrase(PASS);
		const metaBefore = structuredClone(w.meta.meta);
		// Remote adds a key; local auth.json changes underneath the merge.
		const remoteEnvelope = await envelopeWith({ DEEPSEEK_API_KEY: "sk-deepseek", ZHIPU_API_KEY: "sk-zhipu" }, PASS, (w.cloud.vaultRow()!.payload as VaultEnvelope).salt);
		w.cloud.setVault(remoteEnvelope, BASE + 1000);
		w.local.conflictNext = true;
		await expectCode(w.controller.syncUnlocked(), "local_conflict");
		assert.deepEqual(w.meta.meta!.vault, metaBefore!.vault, "metadata not advanced");
		assert.equal(await hashPayload(w.cloud.vaultRow()!.payload), await hashPayload(remoteEnvelope), "cloud untouched");
		assert.equal(w.controller.isUnlocked, true, "still unlocked; next pass retries");
		const retry = await w.controller.syncUnlocked();
		assert.equal(retry.locked, false);
		assert.equal(retry.merged, true);
		assert.deepEqual(w.local.keys, { DEEPSEEK_API_KEY: "sk-deepseek", ZHIPU_API_KEY: "sk-zhipu" });
	});

	it("cloud row missing after a passphrase was configured: re-establishes the vault under the cached salt", async () => {
		const w = makeController();
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek" };
		await w.controller.setPassphrase(PASS);
		const original = w.cloud.vaultRow()!.payload as VaultEnvelope;
		w.cloud.rows.clear();
		const result = await w.controller.syncUnlocked();
		assert.equal(result.locked, false);
		assert.equal(result.pushed, true);
		const restored = w.cloud.vaultRow()!.payload as VaultEnvelope;
		assert.equal(restored.salt, original.salt, "same passphrase lifetime → same salt, new IV");
		assert.notEqual(restored.iv, original.iv);
		assert.deepEqual((await decryptVault(restored, PASS)).keys, { DEEPSEEK_API_KEY: "sk-deepseek" });
	});

	it("lock clears the derived key; syncUnlocked then reports locked and does nothing", async () => {
		const w = makeController();
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek" };
		await w.controller.setPassphrase(PASS);
		const pushes = w.cloud.pushCalls.length;
		w.controller.lock();
		assert.equal(w.controller.isUnlocked, false);
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-edit-while-locked" };
		const result = await w.controller.syncUnlocked();
		assert.equal(result.locked, true);
		assert.equal(result.pushed, false);
		assert.equal(w.cloud.pushCalls.length, pushes, "locked vault never writes");
		assert.equal((await w.controller.inspect()).status, "locked");
	});
});

describe("vault wiring (account.secrets record shape)", () => {
	it("stores the envelope as the account.secrets/api_keys payload with client_updated_at and no deleted flag", async () => {
		const w = makeController();
		w.local.keys = { DEEPSEEK_API_KEY: "sk-deepseek" };
		await w.controller.setPassphrase(PASS);
		const push = w.cloud.pushCalls[0]![0]!;
		assert.equal(push.collection, "account.secrets");
		assert.equal(push.record_id, "api_keys");
		assert.equal(push.deleted, false);
		assert.deepEqual(push.payload, w.cloud.vaultRow()!.payload);
		assert.equal(checkVaultEnvelope(push.payload).ok, true);
		assert.equal(Number.isFinite(Date.parse(push.client_updated_at)), true);
	});
});
