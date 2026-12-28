/**
 * Per-record merge/LWW/tombstone rules (pure). Mirrors the table in
 * docs/account-sync-architecture.md §8.2: newer wins, equal timestamps only a
 * dirty local state wins, a clean local copy adopts the remote.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decideMerge, epochMs, localState, mergeKeyMaps, normalizeIso, pushAccepted, settledMeta, snapshotState, type LocalState, type RemoteState, type SnapshotState } from "../lib/account/merge.ts";

const T = (ms: number) => new Date(ms).toISOString();
const snap = (hash: string, time: number, deleted = false): SnapshotState => ({ hash, time, deleted });
const remote = (hash: string | null, time: number, deleted = false): RemoteState => ({ present: true, deleted, hash, time });
const None: RemoteState = { present: false, deleted: false, hash: null, time: 0 };

describe("localState — snapshot-driven effective local state", () => {
	it("a clean local copy keeps the snapshot timestamp (file mtime pollution from a remote apply is ignored)", () => {
		const state = localState({ hash: "h1", time: 9_999 }, snap("h1", 1_000), 50_000)!;
		assert.deepEqual(state, { present: true, deleted: false, hash: "h1", time: 1_000, dirty: false });
	});
	it("a changed local hash is dirty and uses the local timestamp", () => {
		const state = localState({ hash: "h2", time: 2_000 }, snap("h1", 1_000), 50_000)!;
		assert.deepEqual(state, { present: true, deleted: false, hash: "h2", time: 2_000, dirty: true });
	});
	it("a first-seen local record (no snapshot) is dirty", () => {
		assert.deepEqual(localState({ hash: "h1", time: 1_000 }, null, 50_000), { present: true, deleted: false, hash: "h1", time: 1_000, dirty: true });
	});
	it("a locally deleted record becomes a dirty tombstone stamped now", () => {
		assert.deepEqual(localState(null, snap("h1", 1_000), 50_000), { present: true, deleted: true, hash: null, time: 50_000, dirty: true });
	});
	it("an already-synced deletion is a clean tombstone keeping the snapshot timestamp", () => {
		assert.deepEqual(localState(null, snap("deleted", 1_500, true), 50_000), { present: true, deleted: true, hash: null, time: 1_500, dirty: false });
	});
	it("absent locally and never synced is null", () => {
		assert.equal(localState(null, null, 50_000), null);
	});
});

describe("decideMerge — LWW table", () => {
	const live = (hash: string, time: number, dirty: boolean): LocalState => ({ present: true, deleted: false, hash, time, dirty });
	const tomb = (time: number, dirty: boolean): LocalState => ({ present: true, deleted: true, hash: null, time, dirty });

	it("never-seen remote on a new device → apply remote", () => {
		assert.equal(decideMerge(null, remote("r", 1000), null), "apply-remote");
	});
	it("nothing anywhere → none", () => {
		assert.equal(decideMerge(null, None, null), "none");
	});
	it("local record missing from the cloud → push (restore)", () => {
		assert.equal(decideMerge(live("l", 1000, false), None, snap("l", 1000)), "push");
	});
	it("clean tombstone whose cloud row is already gone → none (no repeated tombstone)", () => {
		assert.equal(decideMerge(tomb(1000, false), None, snap("deleted", 1000, true)), "none");
	});
	it("unchanged local + changed remote → apply remote even if the local file looks newer", () => {
		assert.equal(decideMerge(live("snap", 9900, false), remote("r2", 1000), snap("snap", 1000)), "apply-remote");
	});
	it("changed local + unchanged remote → push", () => {
		assert.equal(decideMerge(live("l2", 2000, true), remote("snap", 1000), snap("snap", 1000)), "push");
	});
	it("both live, identical content → none", () => {
		assert.equal(decideMerge(live("same", 5000, true), remote("same", 1000), snap("old", 900)), "none");
	});
	it("both changed → newer wins", () => {
		assert.equal(decideMerge(live("l2", 3000, true), remote("r2", 2000), snap("s", 1000)), "push");
		assert.equal(decideMerge(live("l2", 1500, true), remote("r2", 2000), snap("s", 1000)), "apply-remote");
	});
	it("both changed at the exact same millisecond → the dirty local state wins the tie", () => {
		assert.equal(decideMerge(live("l2", 2000, true), remote("r2", 2000), snap("s", 1000)), "push");
	});
	it("tombstone vs live: newer wins; clean local ties adopt the remote, dirty local ties push", () => {
		assert.equal(decideMerge(tomb(3000, true), remote("r", 2000), snap("s", 1000)), "push");
		assert.equal(decideMerge(tomb(1500, true), remote("r", 2000), snap("s", 1000)), "apply-remote");
		assert.equal(decideMerge(tomb(2000, true), remote("r", 2000), snap("s", 1000)), "push");
		assert.equal(decideMerge(tomb(2000, false), remote("r", 2000), snap("s", 1000)), "apply-remote");
		assert.equal(decideMerge(live("l2", 3000, true), remote(null, 2000, true), snap("s", 1000)), "push");
		assert.equal(decideMerge(live("l2", 1500, true), remote(null, 2000, true), snap("s", 1000)), "apply-remote");
		assert.equal(decideMerge(live("l2", 2000, true), remote(null, 2000, true), snap("s", 1000)), "push");
	});
	it("both tombstones → none", () => {
		assert.equal(decideMerge(tomb(2000, true), remote(null, 1500, true), snap("s", 1000)), "none");
	});
	it("resurrection: local deletion vs newer remote live → apply remote", () => {
		assert.equal(decideMerge(tomb(1000, true), remote("r", 5000), snap("s", 500)), "apply-remote");
	});
});

describe("settledMeta / pushAccepted helpers", () => {
	it("settledMeta keeps the newer timestamp for identical live content", () => {
		const meta = settledMeta({ present: true, deleted: false, hash: "h", time: 2000, dirty: false }, remote("h", 1000), snap("h", 1000));
		assert.deepEqual(meta, { clientUpdatedAt: T(2000), hash: "h", deleted: false });
	});
	it("settledMeta marks tombstones with the deleted hash", () => {
		const meta = settledMeta({ present: true, deleted: true, hash: null, time: 3000, dirty: false }, remote(null, 2000, true), null);
		assert.deepEqual(meta, { clientUpdatedAt: T(3000), hash: "deleted", deleted: true });
	});
	it("pushAccepted requires identical timestamp, deletion flag and payload hash", () => {
		const pushed = { hash: "h", time: 1000, deleted: false };
		assert.equal(pushAccepted(pushed, remote("h", 1000)), true);
		assert.equal(pushAccepted(pushed, remote("other", 1000)), false, "same-ms concurrent content is not ours");
		assert.equal(pushAccepted(pushed, remote("h", 1001)), false, "server kept a newer row");
		assert.equal(pushAccepted(pushed, remote(null, 1000, true)), false);
		assert.equal(pushAccepted({ hash: "deleted", time: 1000, deleted: true }, remote(null, 1000, true)), true);
		assert.equal(pushAccepted(pushed, None), false);
	});
});

describe("vault key-map merge + time helpers", () => {
	it("mergeKeyMaps prefers local values, keeps unknown remote keys, drops local removals", () => {
		assert.deepEqual(
			mergeKeyMaps({ A: "local-a", C: "local-c" }, { A: "remote-a", B: "remote-b", C: "remote-c", D: "remote-d" }, ["D"]),
			{ A: "local-a", B: "remote-b", C: "local-c" },
		);
	});
	it("normalizes timestamps to UTC ISO and rejects garbage", () => {
		assert.equal(normalizeIso("2026-12-27T23:04:05+08:00"), "2026-12-27T15:04:05.000Z");
		assert.equal(normalizeIso("not a date"), null);
		assert.equal(epochMs(1234), 1234);
		assert.equal(snapshotState({ clientUpdatedAt: "bad", hash: "h", deleted: false }), null);
	});
});
