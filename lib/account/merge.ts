/**
 * Qingxue account cloud — per-record three-way LWW merge rules (pure).
 *
 * Every synced record (chat, settings, graph text file, canonical
 * conversation) follows the same rule set. The server applies last-writer-
 * wins by `client_updated_at` (incoming wins ties: `>=`); the client adds the
 * local "last synced snapshot" so an unchanged local copy never overrides a
 * newer remote change, and a dirty local copy is pushed when it is newer (or
 * wins a tie).
 *
 * States:
 *  - local: effective local state. Absent locally but previously synced as
 *    live ⇒ a local deletion (tombstone with `now`); previously synced as
 *    deleted ⇒ a clean tombstone keeping the snapshot's timestamp.
 *  - remote: the row pulled from Supabase (`present` false when missing).
 *  - snapshot: the record as of the last successful sync (absent on first
 *    login / first time a record is seen).
 */
import { DELETED_HASH } from "./hash.ts";
import type { SyncRecordMeta } from "./types.ts";

export interface SnapshotState {
	hash: string;
	time: number;
	deleted: boolean;
}

export interface LocalState {
	present: boolean;
	deleted: boolean;
	hash: string | null;
	/** Effective client timestamp (ms). For a clean local copy this is the
	 *  snapshot's timestamp, NOT a file mtime polluted by a remote apply. */
	time: number;
	dirty: boolean;
}

export interface RemoteState {
	present: boolean;
	deleted: boolean;
	hash: string | null;
	time: number;
}

export type MergeAction = "none" | "push" | "apply-remote";

/** Normalize a timestamp to epoch ms; invalid values are null. */
export function epochMs(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value !== "string" || !value.trim()) return null;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
}

/** Normalize to an ISO-8601 UTC string (the wire + metadata format). */
export function normalizeIso(value: unknown, fallback?: string): string | null {
	const ms = epochMs(value);
	if (ms !== null) return new Date(ms).toISOString();
	return fallback ?? null;
}

export function snapshotState(meta: SyncRecordMeta | undefined): SnapshotState | null {
	if (!meta) return null;
	const time = epochMs(meta.clientUpdatedAt);
	if (time === null) return null;
	return { hash: meta.hash, time, deleted: meta.deleted };
}

export interface LocalCandidate {
	/** Raw local timestamp (chat.updatedAt, settings mtime, graph mtime). */
	time: number;
	hash: string;
}

/**
 * Compute the effective local state from the raw local record and snapshot.
 * Returns null when neither a local record nor a snapshot exists.
 */
export function localState(local: LocalCandidate | null, snapshot: SnapshotState | null, nowMs: number): LocalState | null {
	if (local) {
		const dirty = !snapshot || snapshot.deleted || snapshot.hash !== local.hash;
		return {
			present: true,
			deleted: false,
			hash: local.hash,
			time: dirty ? local.time : snapshot!.time,
			dirty,
		};
	}
	if (!snapshot) return null;
	if (snapshot.deleted) {
		// Already-synced deletion: keep the original tombstone timestamp.
		return { present: true, deleted: true, hash: null, time: snapshot.time, dirty: false };
	}
	// Deleted locally since the last sync: tombstone stamped now.
	return { present: true, deleted: true, hash: null, time: nowMs, dirty: true };
}

/** Decide what to do for one record. Pure and deterministic. */
export function decideMerge(local: LocalState | null, remote: RemoteState, snapshot: SnapshotState | null): MergeAction {
	if (!local && !remote.present) return "none";
	if (local && !remote.present) {
		// Cloud has no row. Upload a local record (restores a record missing
		// from the cloud) or a fresh local tombstone. A clean tombstone whose
		// row is already gone needs no repeated push.
		if (!local.present) return "none";
		if (local.deleted && !local.dirty) return "none";
		return "push";
	}
	if (!local && remote.present) {
		// A record this device has never seen (new device / first login).
		return "apply-remote";
	}
	if (!local || !remote.present) return "none";
	if (local.deleted && remote.deleted) return "none";
	if (local.deleted !== remote.deleted) {
		// Tombstone vs live: newer wins. On an exact tie only a DIRTY local
		// state (a just-made edit/deletion) wins; a clean local copy adopts the
		// remote (docs/account-sync-architecture.md §8.2). The server accepts
		// incoming on equal timestamps, so a dirty push wins there too.
		return local.time > remote.time || (local.time === remote.time && local.dirty) ? "push" : "apply-remote";
	}
	// Both live.
	if (local.hash === remote.hash) return "none";
	if (!local.dirty) return "apply-remote";
	const remoteChanged = !snapshot || snapshot.deleted || snapshot.hash !== remote.hash;
	if (!remoteChanged) return "push";
	// Both sides changed since the snapshot: last writer wins; on an exact tie
	// the dirty local state wins.
	return local.time > remote.time || (local.time === remote.time && local.dirty) ? "push" : "apply-remote";
}

/** The metadata to store after a decision that needs no data transfer. */
export function settledMeta(local: LocalState | null, remote: RemoteState, snapshot: SnapshotState | null): SyncRecordMeta | null {
	if (remote.present) {
		const localTime = local?.present ? local.time : null;
		const time = localTime !== null && localTime > remote.time ? localTime : remote.time;
		const deleted = remote.deleted && (local === null || !local.present || local.deleted);
		if (deleted) return { clientUpdatedAt: new Date(time).toISOString(), hash: DELETED_HASH, deleted: true };
		// When both sides hold the same live content, the hash is identical.
		return { clientUpdatedAt: new Date(time).toISOString(), hash: remote.hash ?? DELETED_HASH, deleted: false };
	}
	if (local?.present) {
		return {
			clientUpdatedAt: new Date(local.time).toISOString(),
			hash: local.deleted ? DELETED_HASH : local.hash ?? DELETED_HASH,
			deleted: local.deleted,
		};
	}
	if (snapshot) {
		return { clientUpdatedAt: new Date(snapshot.time).toISOString(), hash: snapshot.deleted ? DELETED_HASH : snapshot.hash, deleted: snapshot.deleted };
	}
	return null;
}

/** Choose the winner between a pushed record and the row the server returned
 * for its key. Accepted = identical timestamp, deletion flag and payload. */
export function pushAccepted(
	pushed: { hash: string; time: number; deleted: boolean },
	remote: RemoteState,
): boolean {
	if (!remote.present) return false;
	if (remote.deleted !== pushed.deleted) return false;
	if (remote.time !== pushed.time) return false;
	if (pushed.deleted) return true;
	return remote.hash === pushed.hash;
}

/** Merge key maps (vault): the preferred side wins same-name conflicts; the
 * other side's unknown keys are preserved. `removed` names are dropped. */
export function mergeKeyMaps(preferred: Record<string, string>, other: Record<string, string>, removed: Iterable<string> = []): Record<string, string> {
	const drop = new Set(removed);
	const merged: Record<string, string> = {};
	for (const name of Object.keys(other).sort()) {
		if (drop.has(name)) continue;
		if (!(name in preferred)) merged[name] = other[name]!;
	}
	for (const name of Object.keys(preferred).sort()) {
		if (drop.has(name)) continue;
		merged[name] = preferred[name]!;
	}
	return merged;
}
