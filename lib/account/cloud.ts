/**
 * Qingxue account cloud — authenticated cloud facade used by the sync engine
 * and the vault controller. Adds token refresh on 401 (once) and batches
 * pushes to the RPC's ≤200-record client limit.
 */
import { AccountError } from "./errors.ts";
import { SYNC_BATCH_LIMIT, SYNC_COLLECTION, type PushRecord, type SyncRecordRow } from "./types.ts";
import type { AuthManager } from "./auth-manager.ts";
import type { SupabaseTransport } from "./supabase-rest.ts";

export interface CloudApi {
	pullAllRecords(): Promise<SyncRecordRow[]>;
	pushRecords(records: PushRecord[]): Promise<SyncRecordRow[]>;
	getVaultRecord(): Promise<SyncRecordRow | null>;
	pushVault(envelope: unknown, clientUpdatedAt: string): Promise<SyncRecordRow[]>;
}

export function createCloudApi(deps: { transport: SupabaseTransport; auth: AuthManager }): CloudApi {
	const { transport, auth } = deps;
	return {
		async pullAllRecords() {
			return auth.withAuthRetry(token => transport.pullAllSyncRecords(token));
		},
		async pushRecords(records) {
			if (records.length === 0) return [];
			const rows: SyncRecordRow[] = [];
			for (let offset = 0; offset < records.length; offset += SYNC_BATCH_LIMIT) {
				const chunk = records.slice(offset, offset + SYNC_BATCH_LIMIT);
				const batch = await auth.withAuthRetry(token => transport.pushSyncRecords(token, chunk));
				rows.push(...batch);
			}
			return rows;
		},
		async getVaultRecord() {
			const row = await auth.withAuthRetry(token => transport.pullVaultRecord(token));
			return row && !row.deleted ? row : null;
		},
		async pushVault(envelope, clientUpdatedAt) {
			const rows = await auth.withAuthRetry(token => transport.pushSyncRecords(token, [{
				collection: SYNC_COLLECTION.secrets,
				record_id: "api_keys",
				payload: envelope,
				deleted: false,
				client_updated_at: clientUpdatedAt,
			}]));
			if (rows.length === 0) throw new AccountError("vault_cloud_rejected", "vault push returned no row");
			return rows;
		},
	};
}
