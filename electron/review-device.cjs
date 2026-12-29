"use strict";

/**
 * Review reminders — device-local preferences and payload validation
 * (SPEC §1.3 / §3.3 / §6.1; review feature, 2026-12-29).
 *
 * Kept in its own module so the rules are testable without Electron:
 *   - `userData/review-device.json` holds ONLY the two device-local switches
 *     (`closeToTray` default true, `launchAtLogin` default false). They are
 *     never synced; the online review settings live in the server data dir.
 *   - Writes are atomic (owned temp + rename), 0600, bounded, and a corrupt,
 *     oversized or unreadable file reads as the defaults instead of blocking
 *     the app from starting or from closing to the tray.
 *   - IPC payloads are validated here before main touches the OS: strict
 *     booleans for the preference patch, bounded strings + a closed `kind`
 *     set for notifications, and a bounded integer for the tray due count.
 *     Unknown preference keys are rejected so a typo can never be silently
 *     "saved" and later read back as a different setting.
 *
 * The renderer never supplies a path; the file location is host-owned.
 */
const fs = require("node:fs");
const path = require("node:path");
const { replaceWithOwnedTemp } = require("./owned-temp-file.cjs");

const FILE_NAME = "review-device.json";
const FILE_VERSION = 1;
const MAX_FILE_BYTES = 4096;
const DEFAULT_PREFS = Object.freeze({ closeToTray: true, launchAtLogin: false });
const PREF_KEYS = Object.freeze(["closeToTray", "launchAtLogin"]);
const MAX_TITLE_CHARS = 120;
// Generous body bound: a digest lists up to three knowledge-point titles,
// which are user content and can be long. Overlong text is TRUNCATED (never
// rejected) so a long title can never silently lose a day's reminder.
const MAX_BODY_CHARS = 2000;
const NOTIFY_KINDS = Object.freeze(["digest", "snooze"]);
const NOTIFY_KINDS_SET = new Set(NOTIFY_KINDS);
const MAX_DUE_COUNT = 9999;

/** Coerce anything read from disk (or a stale schema) into the two booleans.
 *  Missing/invalid fields fall back to the documented defaults; unknown
 *  fields are dropped. Booleans only — "false" as a string is NOT true. */
function normalizeDevicePrefs(value) {
	return {
		closeToTray: typeof value?.closeToTray === "boolean" ? value.closeToTray : DEFAULT_PREFS.closeToTray,
		launchAtLogin: typeof value?.launchAtLogin === "boolean" ? value.launchAtLogin : DEFAULT_PREFS.launchAtLogin,
	};
}

/** Validate a partial `setDevicePrefs` patch. Returns only the keys supplied.
 *  Throws on a non-object, an unknown key, or a non-boolean value. */
function parseDevicePrefsPatch(patch) {
	if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
		throw new Error("Invalid device preferences.");
	}
	const keys = Object.keys(patch);
	for (const key of keys) {
		if (!PREF_KEYS.includes(key)) throw new Error(`Unknown device preference: ${key}`);
		if (typeof patch[key] !== "boolean") throw new Error(`Device preference must be a boolean: ${key}`);
	}
	const parsed = {};
	for (const key of PREF_KEYS) {
		if (Object.hasOwn(patch, key)) parsed[key] = patch[key];
	}
	return parsed;
}

/** Truncate by code point (never split a surrogate pair) with an ellipsis. */
function clampText(value, limit) {
	const chars = Array.from(value);
	return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : value;
}

/** Validate `notify({title, body, kind})` from the renderer. Returns the
 *  normalized payload (trimmed text, single-line title, bounded length) or
 *  throws. Oversized text is clipped rather than rejected: the reminder must
 *  still be shown when a knowledge-point title is unusually long. */
function parseNotifyPayload(payload) {
	if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
		throw new Error("Invalid notification payload.");
	}
	const { title, body, kind } = payload;
	if (typeof title !== "string" || typeof body !== "string") throw new Error("Notification title and body must be strings.");
	if (!NOTIFY_KINDS_SET.has(kind)) throw new Error("Notification kind must be 'digest' or 'snooze'.");
	const cleanTitle = clampText(title.replace(/[\r\n\t]+/g, " ").trim(), MAX_TITLE_CHARS);
	const cleanBody = clampText(body.trim(), MAX_BODY_CHARS);
	if (!cleanTitle) throw new Error("Notification title must not be empty.");
	return { title: cleanTitle, body: cleanBody, kind };
}

/** `setDueCount(n)`: a non-negative integer, clamped to the tray's display
 *  budget (0..9999). Returns null for anything that is not a finite number. */
function normalizeDueCount(value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	return Math.max(0, Math.min(MAX_DUE_COUNT, Math.trunc(value)));
}

/** Host-owned `userData/review-device.json` store. `log` is optional and
 *  only ever receives non-sensitive diagnostics (never preference payloads). */
function createDevicePrefsStore(userDataDir, { io = fs, log = () => {}, uuid } = {}) {
	const file = path.join(userDataDir, FILE_NAME);

	function read() {
		let stat;
		try {
			stat = io.lstatSync(file);
		} catch (error) {
			if (error?.code !== "ENOENT") log(`review-device: cannot stat ${FILE_NAME} (${error?.code ?? "error"}) — using defaults`);
			return { ...DEFAULT_PREFS };
		}
		try {
			if (!stat.isFile()) throw new Error("not a regular file");
			if (stat.size > MAX_FILE_BYTES) throw new Error("file too large");
			const parsed = JSON.parse(io.readFileSync(file, "utf8"));
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a JSON object");
			return normalizeDevicePrefs(parsed);
		} catch (error) {
			log(`review-device: unreadable ${FILE_NAME} (${error?.message ?? error}) — using defaults`);
			return { ...DEFAULT_PREFS };
		}
	}

	function write(prefs) {
		const normalized = normalizeDevicePrefs(prefs);
		const body = JSON.stringify({ version: FILE_VERSION, ...normalized }) + "\n";
		if (Buffer.byteLength(body) > MAX_FILE_BYTES) throw new Error("Device preferences file too large.");
		io.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
		replaceWithOwnedTemp(file, (fd) => {
			io.writeFileSync(fd, body, "utf8");
			io.fsyncSync(fd);
		}, undefined, { io, uuid });
		return normalized;
	}

	return { file, read, write };
}

module.exports = {
	FILE_NAME,
	FILE_VERSION,
	DEFAULT_PREFS,
	PREF_KEYS,
	MAX_TITLE_CHARS,
	MAX_BODY_CHARS,
	NOTIFY_KINDS,
	MAX_DUE_COUNT,
	normalizeDevicePrefs,
	parseDevicePrefsPatch,
	parseNotifyPayload,
	normalizeDueCount,
	createDevicePrefsStore,
};
