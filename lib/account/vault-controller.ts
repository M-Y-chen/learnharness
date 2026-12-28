/**
 * Qingxue account cloud — E2E API-key vault controller.
 *
 * Lifecycle (lead-confirmed contract, mirrors Android):
 *  - Setting/changing/resetting the sync passphrase mints a NEW random salt,
 *    derives a fresh key (PBKDF2-HMAC-SHA256, 600000) and a new IV, and
 *    replaces the cloud envelope with a newer client_updated_at.
 *  - While the passphrase stays the same, every vault write REUSES the current
 *    salt/iterations and only mints a new random 12-byte IV. The derived key
 *    is cached in memory keyed by (salt, iterations), so the user does not
 *    re-enter it for every incremental key change.
 *  - If another device changed the salt (passphrase change/reset), this
 *    device's cached key is discarded, it never overwrites the remote vault,
 *    and it asks the user to enter the new passphrase.
 *  - If a push returns a newer remote row with the SAME salt, the remote
 *    envelope is decrypted, merged with local keys (local edits/removals win,
 *    unknown keys preserved), re-encrypted with a fresh IV and retried a
 *    bounded number of times. A different salt stops the write.
 *  - Unknown v/alg/kdf is never overwritten; callers show an upgrade-needed
 *    message and stay locked.
 *
 * Only ciphertext envelopes reach Supabase. The passphrase, derived key and
 * plaintext stay in the renderer; the derived key is memory-only (cleared on
 * lock, sign-out, reload, or salt change) and never written to disk.
 *
 * Vault removals: the last synced key NAMES are kept in local sync metadata
 * (names only, never values). A key removed locally is dropped from the vault
 * on the next unlocked merge instead of being resurrected from the cloud.
 */
import { AccountError } from "./errors.ts";
import { hashPayload } from "./hash.ts";
import { epochMs, mergeKeyMaps } from "./merge.ts";
import {
	assertVaultPassphrase,
	bytesToBase64,
	checkVaultEnvelope,
	decryptVaultWithKey,
	deriveVaultKey,
	encryptVaultWithKey,
	vaultKdfId,
	VAULT_ITERATIONS,
	VAULT_SALT_BYTES,
	type VaultEnvelope,
	type VaultKeyMap,
} from "./vault-crypto.ts";
import { emptySyncMeta, type ApplyResult, type LocalSecretsSnapshot, type SyncMeta, type SyncRecordRow, type VaultMeta } from "./types.ts";
import type { SyncMetaStore } from "./sync-engine.ts";

export interface VaultLocal {
	readSecrets(): Promise<LocalSecretsSnapshot>;
	applySecrets(keys: Record<string, string>, baseHash: string | null, options?: { removeMissing?: boolean }): Promise<ApplyResult>;
}

export interface VaultCloud {
	getVaultRecord(): Promise<SyncRecordRow | null>;
	pushVault(envelope: VaultEnvelope, clientUpdatedAt: string): Promise<SyncRecordRow[]>;
}

export interface VaultControllerDeps {
	local: VaultLocal;
	cloud: VaultCloud;
	meta: SyncMetaStore;
	now?: () => number;
}

export type VaultStatus = "not_configured" | "locked" | "unlocked" | "unsupported";

export interface VaultStatusInfo {
	status: VaultStatus;
	/** A passphrase was set for this account on this device at some point. */
	configured: boolean;
	hasCloudVault: boolean;
	cloudClientUpdatedAt: string | null;
	/** The cloud vault's salt differs from the last salt this device synced
	 *  with ⇒ the passphrase was changed elsewhere; re-enter the new one. */
	saltChanged: boolean;
	localKeyCount: number;
	problem?: "unsupported" | "corrupt";
}

export interface VaultOperationResult {
	keyCount: number;
	/** Keys recovered from the cloud that were not present locally. */
	recovered: number;
	pushed: boolean;
	merged: boolean;
	saltChanged: boolean;
}

export interface VaultSyncResult {
	locked: boolean;
	saltChanged?: boolean;
	pushed: boolean;
	merged: boolean;
	problem?: "unsupported" | "corrupt";
	keyCount?: number;
}

interface CachedKey {
	key: CryptoKey;
	salt: string;
	iterations: number;
	id: string;
}

function keyNames(keys: VaultKeyMap): string[] {
	return Object.keys(keys).sort();
}

function errorForEnvelope(reason: "unsupported" | "corrupt"): AccountError {
	return new AccountError(reason === "unsupported" ? "vault_unsupported" : "vault_corrupt");
}

export class VaultController {
	private readonly deps: VaultControllerDeps;
	private cached: CachedKey | null = null;

	constructor(deps: VaultControllerDeps) {
		this.deps = deps;
	}

	private now(): number {
		return this.deps.now ? this.deps.now() : Date.now();
	}

	get isUnlocked(): boolean {
		return this.cached !== null;
	}

	/** Drop the in-memory derived key (sign-out, manual lock, salt change). */
	lock(): void {
		this.cached = null;
	}

	private async readMeta(): Promise<SyncMeta> {
		return (await this.deps.meta.read()) ?? emptySyncMeta();
	}

	private async boundMeta(): Promise<SyncMeta> {
		const meta = await this.readMeta();
		if (!meta.userId) throw new AccountError("not_bound");
		return meta;
	}

	/** Describe the current vault state. Reads the cloud row (requires auth). */
	async inspect(): Promise<VaultStatusInfo> {
		const meta = await this.readMeta();
		const prev = meta.vault;
		const local = await this.deps.local.readSecrets();
		const row = await this.deps.cloud.getVaultRecord();
		let envelope: VaultEnvelope | null = null;
		let problem: "unsupported" | "corrupt" | undefined;
		if (row) {
			const checked = checkVaultEnvelope(row.payload);
			if (checked.ok) envelope = checked.envelope;
			else problem = checked.reason;
		}
		const saltChanged = Boolean(prev?.salt && envelope && prev.salt !== envelope.salt);
		let status: VaultStatus;
		if (problem) status = "unsupported";
		else if (envelope && this.cached && this.cached.salt === envelope.salt) status = "unlocked";
		else if (!envelope && this.cached && (!prev?.salt || prev.salt === this.cached.salt)) status = "unlocked";
		else if (envelope || this.cached) status = "locked";
		else status = "not_configured";
		return {
			status,
			configured: prev?.configured === true,
			hasCloudVault: envelope !== null,
			cloudClientUpdatedAt: row ? new Date(epochMs(row.client_updated_at) ?? 0).toISOString() : null,
			saltChanged,
			localKeyCount: Object.keys(local.keys).length,
			...(problem ? { problem } : {}),
		};
	}

	/**
	 * Push one envelope with a new random IV, defending against concurrent
	 * remote writes. Returns the accepted envelope and the keys actually
	 * represented by it. Throws `vault_salt_changed` when the remote salt
	 * differs (never overwrites the remote vault) and `vault_unsupported` for
	 * an unknown remote format.
	 */
	private async pushEnvelope(params: {
		key: CryptoKey;
		keys: VaultKeyMap;
		salt: string;
		iterations: number;
		removed: ReadonlySet<string>;
		preferredTs: number;
	}): Promise<{ envelope: VaultEnvelope; acceptedTs: string; finalKeys: VaultKeyMap; retried: number }> {
		let keys = { ...params.keys };
		let ts = params.preferredTs;
		for (let attempt = 0; attempt <= 2; attempt++) {
			// encryptVaultWithKey mints a fresh random 12-byte IV on every call:
			// key+IV is never reused, even across retries.
			const envelope = await encryptVaultWithKey(params.key, keys, { salt: params.salt, iterations: params.iterations });
			const pushedHash = await hashPayload(envelope);
			const iso = new Date(ts).toISOString();
			const rows = await this.deps.cloud.pushVault(envelope, iso);
			const row = rows.find(candidate => candidate.collection === "account.secrets" && candidate.record_id === "api_keys") ?? rows[0];
			if (!row) throw new AccountError("vault_cloud_rejected", "vault push returned no row");
			const remoteTs = epochMs(row.client_updated_at);
			const accepted = !row.deleted && remoteTs !== null && remoteTs === ts && (await hashPayload(row.payload)) === pushedHash;
			if (accepted) return { envelope, acceptedTs: iso, finalKeys: keys, retried: attempt };
			if (!row.deleted) {
				const checked = checkVaultEnvelope(row.payload);
				if (!checked.ok) throw errorForEnvelope(checked.reason);
				if (checked.envelope.salt !== params.salt) {
					// Another device changed/reset the passphrase: stop writing.
					throw new AccountError("vault_salt_changed");
				}
				// Same salt, newer remote row: decrypt it with our key, merge
				// (our edits win, unknown remote keys preserved, local removals
				// applied), then retry with a fresh IV and a newer timestamp.
				let remoteKeys: VaultKeyMap;
				try {
					remoteKeys = await decryptVaultWithKey(params.key, checked.envelope);
				} catch {
					throw new AccountError("vault_wrong_passphrase", "cached key cannot decrypt the newer remote vault");
				}
				keys = mergeKeyMaps(keys, remoteKeys, params.removed);
			}
			const floor = remoteTs ?? 0;
			ts = Math.max(this.now(), floor + 1, ts + 1);
		}
		throw new AccountError("vault_cloud_rejected", "vault write kept losing to concurrent updates");
	}

	private updateVaultMeta(meta: SyncMeta, params: {
		keyCount: number;
		keysHash: string;
		names: string[];
		envelopeHash: string;
		acceptedTs: string;
		salt: string;
		iterations: number;
	}): void {
		const vault: VaultMeta = {
			configured: true,
			lastKeysHash: params.keysHash,
			lastVaultNames: params.names,
			lastEnvelopeHash: params.envelopeHash,
			lastEnvelopeClientUpdatedAt: params.acceptedTs,
			salt: params.salt,
			iterations: params.iterations,
		};
		meta.vault = vault;
	}

	/**
	 * Merge local + remote keys after a successful decrypt/unlock.
	 *  - first time on this device: union (local values win same-name ties);
	 *  - remote changed, local unchanged: remote is authoritative;
	 *  - local changed: local edits/removals win, remote-only unknown keys kept;
	 *  - both changed: union with local precedence + local removals.
	 * Applies the merged map to local auth.json, then pushes when the cloud
	 * does not already hold the merged map (same salt, new IV).
	 */
	private async reconcile(params: {
		meta: SyncMeta;
		local: LocalSecretsSnapshot;
		key: CryptoKey;
		envelope: VaultEnvelope;
		remoteKeys: VaultKeyMap;
		remoteTs: number;
	}): Promise<{ keys: VaultKeyMap; envelope: VaultEnvelope; acceptedTs: string; pushed: boolean; merged: boolean }> {
		const { meta, local, key, envelope, remoteKeys } = params;
		const prev = meta.vault;
		const firstTime = !prev?.lastEnvelopeHash || !prev?.lastKeysHash;
		const localHash = await hashPayload(local.keys);
		const envelopeHash = await hashPayload(envelope);
		const remoteHash = await hashPayload(remoteKeys);
		const localChanged = firstTime ? Object.keys(local.keys).length > 0 : prev!.lastKeysHash !== localHash;
		const remoteChanged = firstTime ? true : prev!.lastEnvelopeHash !== envelopeHash;
		const removed = new Set<string>();
		if (!firstTime) {
			for (const name of prev!.lastVaultNames ?? []) if (!(name in local.keys)) removed.add(name);
		}
		let target: VaultKeyMap;
		if (firstTime) target = mergeKeyMaps(local.keys, remoteKeys, new Set());
		else if (remoteChanged && !localChanged) target = { ...remoteKeys };
		else if (localChanged) target = mergeKeyMaps(local.keys, remoteKeys, removed);
		else target = { ...remoteKeys };

		let merged = false;
		let targetHash = await hashPayload(target);
		if (targetHash !== localHash) {
			const result = await this.deps.local.applySecrets(target, localHash, { removeMissing: true });
			if (!result.applied) throw new AccountError("local_conflict", "local API keys changed while syncing the vault");
			merged = true;
		}

		let finalKeys = target;
		let finalEnvelope = envelope;
		let acceptedTs = new Date(params.remoteTs).toISOString();
		let pushed = false;
		if (targetHash !== remoteHash) {
			const result = await this.pushEnvelope({
				key,
				keys: target,
				salt: envelope.salt,
				iterations: envelope.iterations,
				removed,
				preferredTs: Math.max(this.now(), params.remoteTs + 1),
			});
			finalKeys = result.finalKeys;
			finalEnvelope = result.envelope;
			acceptedTs = result.acceptedTs;
			pushed = true;
			const finalHash = await hashPayload(finalKeys);
			if (finalHash !== targetHash) {
				// A concurrent remote edit was merged into the final vault: make
				// local auth.json match the accepted vault too.
				const result2 = await this.deps.local.applySecrets(finalKeys, targetHash, { removeMissing: true });
				if (!result2.applied) throw new AccountError("local_conflict", "local API keys changed while syncing the vault");
				merged = true;
			}
			targetHash = finalHash;
		}
		const finalHash = await hashPayload(finalKeys);
		this.updateVaultMeta(meta, {
			keyCount: Object.keys(finalKeys).length,
			keysHash: finalHash,
			names: keyNames(finalKeys),
			envelopeHash: await hashPayload(finalEnvelope),
			acceptedTs,
			salt: envelope.salt,
			iterations: envelope.iterations,
		});
		await this.deps.meta.write(meta);
		this.cached = { key, salt: envelope.salt, iterations: envelope.iterations, id: vaultKdfId(envelope) };
		return { keys: finalKeys, envelope: finalEnvelope, acceptedTs, pushed, merged };
	}

	/**
	 * Set or replace the sync passphrase. A new salt + derived key + IV are
	 * created. With `replace` false, an existing cloud vault is never
	 * overwritten (`vault_already_exists`): the caller should offer Unlock
	 * instead. `replace: true` is the explicit "reset passphrase" path: the
	 * current local API keys are re-encrypted under the new passphrase (the
	 * old ciphertext becomes unrecoverable).
	 */
	async setPassphrase(passphrase: string, options: { replace?: boolean } = {}): Promise<VaultOperationResult> {
		assertVaultPassphrase(passphrase);
		if (options.replace === true) {
			const local = await this.deps.local.readSecrets();
			if (Object.keys(local.keys).length === 0) throw new AccountError("vault_no_local_keys");
		}
		const meta = await this.boundMeta();
		const previousSalt = meta.vault?.salt;
		const local = await this.deps.local.readSecrets();
		const existing = await this.deps.cloud.getVaultRecord();
		if (existing && options.replace !== true) throw new AccountError("vault_already_exists");
		let existingTs = 0;
		if (existing) {
			const checked = checkVaultEnvelope(existing.payload);
			if (!checked.ok) throw errorForEnvelope(checked.reason);
			existingTs = epochMs(existing.client_updated_at) ?? 0;
		}
		const salt = bytesToBase64(globalThis.crypto.getRandomValues(new Uint8Array(VAULT_SALT_BYTES)));
		const key = await deriveVaultKey(passphrase, salt, VAULT_ITERATIONS);
		let result: { envelope: VaultEnvelope; acceptedTs: string; finalKeys: VaultKeyMap };
		try {
			result = await this.pushEnvelope({
				key,
				keys: local.keys,
				salt,
				iterations: VAULT_ITERATIONS,
				removed: new Set(),
				preferredTs: Math.max(this.now(), existingTs + 1),
			});
		} catch (error) {
			if (error instanceof AccountError && error.code === "vault_salt_changed") this.cached = null;
			throw error;
		}
		const finalHash = await hashPayload(result.finalKeys);
		this.updateVaultMeta(meta, {
			keyCount: Object.keys(result.finalKeys).length,
			keysHash: finalHash,
			names: keyNames(result.finalKeys),
			envelopeHash: await hashPayload(result.envelope),
			acceptedTs: result.acceptedTs,
			salt,
			iterations: VAULT_ITERATIONS,
		});
		await this.deps.meta.write(meta);
		this.cached = { key, salt, iterations: VAULT_ITERATIONS, id: vaultKdfId({ salt, iterations: VAULT_ITERATIONS }) };
		return { keyCount: Object.keys(result.finalKeys).length, recovered: 0, pushed: true, merged: false, saltChanged: Boolean(previousSalt && previousSalt !== salt) };
	}

	/** Explicit "forgot passphrase" reset: new salt/key/IV, local keys only. */
	async resetPassphrase(passphrase: string): Promise<VaultOperationResult> {
		assertVaultPassphrase(passphrase);
		return this.setPassphrase(passphrase, { replace: true });
	}

	/**
	 * Unlock the vault with the sync passphrase, recover/merge keys, and
	 * reconcile the cloud. Wrong passphrase throws `vault_wrong_passphrase`
	 * without touching local auth.json or the cloud vault.
	 */
	async unlock(passphrase: string): Promise<VaultOperationResult> {
		const meta = await this.boundMeta();
		const row = await this.deps.cloud.getVaultRecord();
		if (!row) throw new AccountError("vault_missing");
		const checked = checkVaultEnvelope(row.payload);
		if (!checked.ok) throw errorForEnvelope(checked.reason);
		const envelope = checked.envelope;
		const key = await deriveVaultKey(passphrase, envelope.salt, envelope.iterations);
		// Decrypt first: a wrong passphrase must abort before any write.
		const remoteKeys = await decryptVaultWithKey(key, envelope);
		const local = await this.deps.local.readSecrets();
		const recovered = Object.keys(remoteKeys).filter(name => !(name in local.keys)).length;
		const prevSalt = meta.vault?.salt;
		const remoteTs = epochMs(row.client_updated_at) ?? this.now();
		try {
			const result = await this.reconcile({ meta, local, key, envelope, remoteKeys, remoteTs });
			return { keyCount: Object.keys(result.keys).length, recovered, pushed: result.pushed, merged: result.merged, saltChanged: Boolean(prevSalt && prevSalt !== envelope.salt) };
		} catch (error) {
			if (error instanceof AccountError && (error.code === "vault_salt_changed" || error.code === "vault_wrong_passphrase")) this.cached = null;
			throw error;
		}
	}

	/**
	 * Incremental vault sync while unlocked: pick up remote key changes and
	 * push local key changes/removals with a new IV (same salt). Locked or
	 * salt-changed states are reported instead of throwing so the main data
	 * sync is never blocked by the vault.
	 */
	async syncUnlocked(): Promise<VaultSyncResult> {
		const cached = this.cached;
		if (!cached) return { locked: true, pushed: false, merged: false };
		let meta: SyncMeta;
		try {
			meta = await this.boundMeta();
		} catch (error) {
			if (error instanceof AccountError && error.code === "not_bound") return { locked: true, pushed: false, merged: false };
			throw error;
		}
		const local = await this.deps.local.readSecrets();
		const row = await this.deps.cloud.getVaultRecord();
		if (!row) {
			// Cloud row missing: re-establish it from local keys under the
			// cached salt (the passphrase itself did not change).
			if (!meta.vault?.configured && Object.keys(local.keys).length === 0) return { locked: false, pushed: false, merged: false };
			try {
				const result = await this.pushEnvelope({ key: cached.key, keys: local.keys, salt: cached.salt, iterations: cached.iterations, removed: new Set(), preferredTs: this.now() });
				this.updateVaultMeta(meta, {
					keyCount: Object.keys(result.finalKeys).length,
					keysHash: await hashPayload(result.finalKeys),
					names: keyNames(result.finalKeys),
					envelopeHash: await hashPayload(result.envelope),
					acceptedTs: result.acceptedTs,
					salt: cached.salt,
					iterations: cached.iterations,
				});
				await this.deps.meta.write(meta);
				if ((await hashPayload(result.finalKeys)) !== (await hashPayload(local.keys))) {
					await this.deps.local.applySecrets(result.finalKeys, await hashPayload(local.keys), { removeMissing: true });
				}
				return { locked: false, pushed: true, merged: false, keyCount: Object.keys(result.finalKeys).length };
			} catch (error) {
				if (error instanceof AccountError && error.code === "vault_salt_changed") { this.cached = null; return { locked: true, saltChanged: true, pushed: false, merged: false }; }
				throw error;
			}
		}
		const checked = checkVaultEnvelope(row.payload);
		if (!checked.ok) return { locked: true, problem: checked.reason, pushed: false, merged: false };
		const envelope = checked.envelope;
		if (envelope.salt !== cached.salt) {
			// Passphrase changed/reset elsewhere: drop our key, keep remote intact.
			this.cached = null;
			return { locked: true, saltChanged: true, pushed: false, merged: false };
		}
		let remoteKeys: VaultKeyMap;
		try {
			remoteKeys = await decryptVaultWithKey(cached.key, envelope);
		} catch {
			this.cached = null;
			return { locked: true, saltChanged: true, pushed: false, merged: false };
		}
		const remoteTs = epochMs(row.client_updated_at) ?? this.now();
		try {
			const result = await this.reconcile({ meta, local, key: cached.key, envelope, remoteKeys, remoteTs });
			return { locked: false, pushed: result.pushed, merged: result.merged, keyCount: Object.keys(result.keys).length };
		} catch (error) {
			if (error instanceof AccountError && error.code === "vault_salt_changed") { this.cached = null; return { locked: true, saltChanged: true, pushed: false, merged: false }; }
			throw error;
		}
	}
}
