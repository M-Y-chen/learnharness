/**
 * Review feature — shared pure core (desktop + UI + Android contract mirror).
 *
 * Everything here is browser-safe: types, defaults/validation, StudyConfig
 * resolution, queue scheduling, self-rating suggestion, calendar grouping,
 * reminder summary and practice answer counting. No fs / node builtins.
 * FSRS date math lives in src/review/fsrs.ts (fsrs-core owns it).
 *
 * Contract: F:\Study\qingxue-work\review-feature\SPEC.md §1–§5. Dates are
 * LOCAL calendar days ("YYYY-MM-DD"); timestamps are ISO-8601 UTC strings.
 */
import {
	activeProblemOf,
	PRACTICE_CONCLUDE_TOOL,
	PRACTICE_PROBLEM_TOOL,
	type LhMessage,
} from "./native-messages.ts";
import type { GraphNode } from "./contracts/graph.ts";
import { addDays, createFsrsCard, isFsrsDue, previewFsrs, studyDay, type FsrsCard, type FsrsRating } from "../review/fsrs.ts";

// ─── Difficulty + settings (§1.1) ────────────────────────────────────────────

export const REVIEW_DIFFICULTIES = ["adaptive", "basic", "standard", "challenge"] as const;
export type ReviewDifficulty = (typeof REVIEW_DIFFICULTIES)[number];

export const DEFAULT_REVIEW_SETTINGS: ReviewSettings = Object.freeze({
	schemaVersion: 1,
	quiz: Object.freeze({ difficulty: "adaptive", probeCount: 3, checkCount: 1, perPointCount: 2, practiceCount: 5 }),
	review: Object.freeze({ autoEnroll: true, reminderEnabled: true, reminderTime: "20:00", dailyNewLimit: 20 }),
	overrides: Object.freeze({}),
}) as unknown as ReviewSettings;

export interface ReviewQuizPrefs {
	difficulty: ReviewDifficulty;
	probeCount: number;
	checkCount: number;
	perPointCount: number;
	practiceCount: number;
}

export interface ReviewPrefs {
	autoEnroll: boolean;
	reminderEnabled: boolean;
	reminderTime: string;
	dailyNewLimit: number;
}

export interface ReviewOverride {
	questionCount?: number;
	difficulty?: ReviewDifficulty;
}

export interface ReviewSettings {
	schemaVersion: 1;
	quiz: ReviewQuizPrefs;
	review: ReviewPrefs;
	overrides: Record<string, ReviewOverride>;
}

export const DEFAULT_QUIZ_PREFS: ReviewQuizPrefs = { difficulty: "adaptive", probeCount: 3, checkCount: 1, perPointCount: 2, practiceCount: 5 };
export const DEFAULT_REVIEW_PREFS: ReviewPrefs = { autoEnroll: true, reminderEnabled: true, reminderTime: "20:00", dailyNewLimit: 20 };

export const QUIZ_LIMITS = Object.freeze({
	probeCount: [1, 8] as const,
	checkCount: [1, 5] as const,
	perPointCount: [1, 10] as const,
	practiceCount: [1, 20] as const,
});
export const DAILY_NEW_LIMIT_RANGE = [1, 100] as const;
export const OVERRIDE_COUNT_RANGE = [1, 10] as const;

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function intInRange(value: unknown, min: number, max: number): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function booleanOr(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

export function isReviewDifficulty(value: unknown): value is ReviewDifficulty {
	return typeof value === "string" && (REVIEW_DIFFICULTIES as readonly string[]).includes(value);
}

export function normalizeDifficulty(value: unknown, fallback: ReviewDifficulty = "adaptive"): ReviewDifficulty {
	return isReviewDifficulty(value) ? value : fallback;
}

/** Local-time HH:MM (00:00..23:59); invalid values fall back to the default. */
export function normalizeReminderTime(value: unknown, fallback = "20:00"): string {
	return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : fallback;
}

/** Only desktop graph items and Android note items have overrides. */
export function isReviewItemId(value: unknown): value is string {
	return typeof value === "string" && /^(?:desktop:graph|android:note):.+$/.test(value);
}

export function normalizeOverride(raw: unknown): ReviewOverride | null {
	if (!isObject(raw)) return null;
	const out: ReviewOverride = {};
	const count = intInRange(raw.questionCount, OVERRIDE_COUNT_RANGE[0], OVERRIDE_COUNT_RANGE[1]);
	if (count !== null) out.questionCount = count;
	if (isReviewDifficulty(raw.difficulty)) out.difficulty = raw.difficulty;
	return out.questionCount === undefined && out.difficulty === undefined ? null : out;
}

export function normalizeOverrides(raw: unknown): Record<string, ReviewOverride> {
	if (!isObject(raw)) return {};
	const out: Record<string, ReviewOverride> = {};
	for (const key of Object.keys(raw).sort()) {
		if (!isReviewItemId(key)) continue;
		const override = normalizeOverride(raw[key]);
		if (override) out[key] = override;
	}
	return out;
}

export function normalizeQuizPrefs(raw: unknown, base: ReviewQuizPrefs = DEFAULT_QUIZ_PREFS): ReviewQuizPrefs {
	const input = isObject(raw) ? raw : {};
	return {
		difficulty: normalizeDifficulty(input.difficulty, base.difficulty),
		probeCount: intInRange(input.probeCount, QUIZ_LIMITS.probeCount[0], QUIZ_LIMITS.probeCount[1]) ?? base.probeCount,
		checkCount: intInRange(input.checkCount, QUIZ_LIMITS.checkCount[0], QUIZ_LIMITS.checkCount[1]) ?? base.checkCount,
		perPointCount: intInRange(input.perPointCount, QUIZ_LIMITS.perPointCount[0], QUIZ_LIMITS.perPointCount[1]) ?? base.perPointCount,
		practiceCount: intInRange(input.practiceCount, QUIZ_LIMITS.practiceCount[0], QUIZ_LIMITS.practiceCount[1]) ?? base.practiceCount,
	};
}

export function normalizeReviewPrefs(raw: unknown, base: ReviewPrefs = DEFAULT_REVIEW_PREFS): ReviewPrefs {
	const input = isObject(raw) ? raw : {};
	return {
		autoEnroll: booleanOr(input.autoEnroll, base.autoEnroll),
		reminderEnabled: booleanOr(input.reminderEnabled, base.reminderEnabled),
		reminderTime: normalizeReminderTime(input.reminderTime, base.reminderTime),
		dailyNewLimit: intInRange(input.dailyNewLimit, DAILY_NEW_LIMIT_RANGE[0], DAILY_NEW_LIMIT_RANGE[1]) ?? base.dailyNewLimit,
	};
}

/** Full settings normalization (§1.2): invalid values fall back to defaults,
 *  unknown fields are dropped, overrides are key/range filtered. */
export function normalizeReviewSettings(raw: unknown): ReviewSettings {
	const input = isObject(raw) ? raw : {};
	return {
		schemaVersion: 1,
		quiz: normalizeQuizPrefs(input.quiz),
		review: normalizeReviewPrefs(input.review),
		overrides: normalizeOverrides(input.overrides),
	};
}

/** How a settings PUT merges into the current settings: quiz/review partial
 *  merge over the current normalized values; overrides replace the whole map
 *  when provided. A field that is ABSENT keeps the current value; a field
 *  that is PRESENT but invalid falls back to the built-in default (§1.1). */
export function mergeReviewSettings(current: ReviewSettings, patch: unknown): ReviewSettings {
	const base = normalizeReviewSettings(current);
	if (!isObject(patch)) return base;
	return {
		schemaVersion: 1,
		quiz: mergeQuizPrefs(patch.quiz, base.quiz),
		review: mergeReviewPrefs(patch.review, base.review),
		overrides: patch.overrides === undefined ? base.overrides : normalizeOverrides(patch.overrides),
	};
}

function hasOwnField(input: Record<string, unknown>, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(input, key);
}

function mergedInt(input: Record<string, unknown>, key: string, range: readonly [number, number], current: number, fallback: number): number {
	if (!hasOwnField(input, key)) return current;
	return intInRange(input[key], range[0], range[1]) ?? fallback;
}

/** Partial quiz merge: absent keeps current; present-but-invalid → default. */
export function mergeQuizPrefs(raw: unknown, current: ReviewQuizPrefs = DEFAULT_QUIZ_PREFS): ReviewQuizPrefs {
	const input = isObject(raw) ? raw : {};
	return {
		difficulty: hasOwnField(input, "difficulty") ? normalizeDifficulty(input.difficulty, DEFAULT_QUIZ_PREFS.difficulty) : current.difficulty,
		probeCount: mergedInt(input, "probeCount", QUIZ_LIMITS.probeCount, current.probeCount, DEFAULT_QUIZ_PREFS.probeCount),
		checkCount: mergedInt(input, "checkCount", QUIZ_LIMITS.checkCount, current.checkCount, DEFAULT_QUIZ_PREFS.checkCount),
		perPointCount: mergedInt(input, "perPointCount", QUIZ_LIMITS.perPointCount, current.perPointCount, DEFAULT_QUIZ_PREFS.perPointCount),
		practiceCount: mergedInt(input, "practiceCount", QUIZ_LIMITS.practiceCount, current.practiceCount, DEFAULT_QUIZ_PREFS.practiceCount),
	};
}

/** Partial review-prefs merge: absent keeps current; present-but-invalid → default. */
export function mergeReviewPrefs(raw: unknown, current: ReviewPrefs = DEFAULT_REVIEW_PREFS): ReviewPrefs {
	const input = isObject(raw) ? raw : {};
	return {
		autoEnroll: hasOwnField(input, "autoEnroll") ? booleanOr(input.autoEnroll, DEFAULT_REVIEW_PREFS.autoEnroll) : current.autoEnroll,
		reminderEnabled: hasOwnField(input, "reminderEnabled") ? booleanOr(input.reminderEnabled, DEFAULT_REVIEW_PREFS.reminderEnabled) : current.reminderEnabled,
		reminderTime: hasOwnField(input, "reminderTime") ? normalizeReminderTime(input.reminderTime, DEFAULT_REVIEW_PREFS.reminderTime) : current.reminderTime,
		dailyNewLimit: mergedInt(input, "dailyNewLimit", DAILY_NEW_LIMIT_RANGE, current.dailyNewLimit, DEFAULT_REVIEW_PREFS.dailyNewLimit),
	};
}

// ─── StudyConfig + overrides (§5.1) ──────────────────────────────────────────

export interface StudyOverrides {
	difficulty?: ReviewDifficulty;
	probeCount?: number;
	checkCount?: number;
	perPointCount?: number;
	practiceCount?: number;
}

export interface StudyPoint {
	id: string;
	title: string;
	count: number;
	difficulty: ReviewDifficulty;
}

export interface StudyConfig {
	schemaVersion: 1;
	kind: "learn" | "practice" | "review";
	difficulty: ReviewDifficulty;
	/** learn only. */
	probeCount?: number;
	/** learn only. */
	checkCount?: number;
	/** practice total fallback; review = targetCount. */
	practiceCount?: number;
	points: StudyPoint[];
	/** review only. */
	review?: { itemId: string; targetCount: number };
}

/** Session-temporary overrides: invalid fields are ignored (global default wins). */
export function normalizeStudyOverrides(raw: unknown): StudyOverrides {
	if (!isObject(raw)) return {};
	const out: StudyOverrides = {};
	if (isReviewDifficulty(raw.difficulty)) out.difficulty = raw.difficulty;
	const probe = intInRange(raw.probeCount, QUIZ_LIMITS.probeCount[0], QUIZ_LIMITS.probeCount[1]);
	if (probe !== null) out.probeCount = probe;
	const check = intInRange(raw.checkCount, QUIZ_LIMITS.checkCount[0], QUIZ_LIMITS.checkCount[1]);
	if (check !== null) out.checkCount = check;
	const perPoint = intInRange(raw.perPointCount, QUIZ_LIMITS.perPointCount[0], QUIZ_LIMITS.perPointCount[1]);
	if (perPoint !== null) out.perPointCount = perPoint;
	const practice = intInRange(raw.practiceCount, QUIZ_LIMITS.practiceCount[0], QUIZ_LIMITS.practiceCount[1]);
	if (practice !== null) out.practiceCount = practice;
	return out;
}

/** Study (§1.1): difficulty/probeCount/checkCount each = 本次 ?? 全局. */
export function resolveLearnStudyConfig(settings: unknown, overrides?: unknown): StudyConfig {
	const s = normalizeReviewSettings(settings);
	const o = normalizeStudyOverrides(overrides);
	return {
		schemaVersion: 1,
		kind: "learn",
		difficulty: o.difficulty ?? s.quiz.difficulty,
		probeCount: o.probeCount ?? s.quiz.probeCount,
		checkCount: o.checkCount ?? s.quiz.checkCount,
		points: [],
	};
}

/** Practice with picked knowledge points (§1.1): per point count =
 *  本次.perPointCount ?? override.questionCount ?? 全局.perPointCount;
 *  difficulty = 本次.difficulty ?? override.difficulty ?? 全局.difficulty. */
export function resolvePracticeStudyConfig(settings: unknown, picks: readonly { id: string; title: string }[], overrides?: unknown): StudyConfig {
	const s = normalizeReviewSettings(settings);
	const o = normalizeStudyOverrides(overrides);
	const points: StudyPoint[] = picks.map(pick => {
		const override = s.overrides[pick.id];
		return {
			id: pick.id,
			title: pick.title,
			count: o.perPointCount ?? override?.questionCount ?? s.quiz.perPointCount,
			difficulty: o.difficulty ?? override?.difficulty ?? s.quiz.difficulty,
		};
	});
	return {
		schemaVersion: 1,
		kind: "practice",
		difficulty: o.difficulty ?? s.quiz.difficulty,
		practiceCount: o.practiceCount ?? s.quiz.practiceCount,
		points,
	};
}

/** Review one item (§1.1): count = 本次.perPointCount ?? override.questionCount
 *  ?? 全局.perPointCount; difficulty = 本次.difficulty ?? override.difficulty
 *  ?? 全局.difficulty. */
export function resolveReviewStudyConfig(settings: unknown, item: { id: string; title: string }, overrides?: unknown): StudyConfig {
	const s = normalizeReviewSettings(settings);
	const o = normalizeStudyOverrides(overrides);
	const override = s.overrides[item.id];
	const targetCount = o.perPointCount ?? override?.questionCount ?? s.quiz.perPointCount;
	const difficulty = o.difficulty ?? override?.difficulty ?? s.quiz.difficulty;
	return {
		schemaVersion: 1,
		kind: "review",
		difficulty,
		practiceCount: targetCount,
		points: [{ id: item.id, title: item.title, count: targetCount, difficulty }],
		review: { itemId: item.id, targetCount },
	};
}

/** Total target count for practice/review; null for learn. */
export function studyTargetCount(study: Pick<StudyConfig, "kind" | "points" | "practiceCount" | "review"> | null | undefined): number | null {
	if (!study || study.kind === "learn") return null;
	if (study.review) return study.review.targetCount;
	if (study.points.length > 0) return study.points.reduce((sum, point) => sum + point.count, 0);
	return typeof study.practiceCount === "number" ? study.practiceCount : null;
}

/** One point's resolved count/difficulty (falls back to the session target). */
export function studyPointTarget(study: StudyConfig, pointId?: string): { count: number; difficulty: ReviewDifficulty } | null {
	if (study.kind === "learn") return null;
	const point = pointId === undefined ? study.points[0] : study.points.find(p => p.id === pointId) ?? study.points[0];
	if (point) return { count: point.count, difficulty: point.difficulty };
	const total = studyTargetCount(study);
	return total === null ? null : { count: total, difficulty: study.difficulty };
}

// ─── ReviewItem / state payloads (§2.2, §2.4) ────────────────────────────────

export type ReviewOrigin = "desktop" | "android";

export interface ReviewHistoryEntry {
	at: string;
	rating: FsrsRating;
	questionCount: number;
	correctCount: number;
	sessionId: string | null;
	dueBefore: string;
	dueAfter: string;
}

export interface ReviewItem {
	schemaVersion: 1;
	id: string;
	origin: ReviewOrigin;
	sourceId: string;
	sourceSessionId: string | null;
	sourceTitle: string | null;
	title: string;
	content: string;
	createdAt: string;
	updatedAt: string;
	fsrs: FsrsCard;
	suspended: boolean;
	snoozeUntil: string | null;
	history: ReviewHistoryEntry[];
}

export interface ReviewSessionMapping {
	itemId: string;
	targetCount: number;
	difficulty: ReviewDifficulty;
	createdAt: string;
	completedAt: string | null;
}

export interface ReviewStateData {
	version: 1;
	items: Record<string, ReviewItem>;
	settings: ReviewSettings;
	/** Epoch ms; 0 = never explicitly saved (pull-only, never pushed). */
	settingsSavedAt: number;
	/** Local-only ids removed locally that must not be auto-enrolled again. */
	suppressedIds: string[];
	/** chatId → review session mapping (local only). */
	sessions: Record<string, ReviewSessionMapping>;
	/** Local; becomes true after the first stock batch. */
	reconcileInitialized: boolean;
	/** Local-only corrupt-recovery marker: the sync engine forgets its old
	 *  review-item snapshots once instead of tombstoning cloud items that the
	 *  recovered (empty) file no longer knows about. Never synced. */
	syncReset?: boolean;
}

export const REVIEW_STATE_VERSION = 1;
export const REVIEW_ITEM_SCHEMA_VERSION = 1;
export const REVIEW_HISTORY_LIMIT = 50;

/** Browser CustomEvent names shared by ReviewProvider / AccountProvider.
 *  `lh:review-changed` = a LOCAL review mutation finished (the ReviewProvider
 *  dispatches it; AccountProvider listens and debounces a sync).
 *  `lh:review-synced` = a sync applied remote review data or the account's
 *  local data was wiped (AccountProvider dispatches it; ReviewProvider
 *  refetches). Keeping them distinct prevents refresh→sync→refresh loops. */
export const REVIEW_CHANGED_EVENT = "lh:review-changed";
export const REVIEW_SYNCED_EVENT = "lh:review-synced";

export function defaultReviewState(): ReviewStateData {
	return {
		version: REVIEW_STATE_VERSION,
		items: {},
		settings: normalizeReviewSettings(DEFAULT_REVIEW_SETTINGS),
		settingsSavedAt: 0,
		suppressedIds: [],
		sessions: {},
		reconcileInitialized: false,
	};
}

export function reviewItemIdForGraph(sourceId: string): string {
	return `desktop:graph:${sourceId}`;
}

export function reviewItemIdForNote(noteId: string): string {
	return `android:note:${noteId}`;
}

/** Origin/sourceId must agree with the fixed id rule (§2.2). */
export function reviewItemIdentityValid(id: string, origin: unknown, sourceId: unknown): boolean {
	if (typeof sourceId !== "string" || !sourceId) return false;
	if (id.startsWith("desktop:graph:")) return origin === "desktop" && id === `desktop:graph:${sourceId}`;
	if (id.startsWith("android:note:")) return origin === "android" && id === `android:note:${sourceId}`;
	return false;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isDateString(value: unknown): value is string {
	if (typeof value !== "string" || !DATE_RE.test(value)) return false;
	const [y, m, d] = value.split("-").map(Number);
	const probe = new Date(y!, m! - 1, d!);
	return probe.getFullYear() === y && probe.getMonth() === m! - 1 && probe.getDate() === d;
}

export function isIsoTimestamp(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isNullableString(value: unknown): value is string | null {
	return value === null || value === undefined || typeof value === "string";
}

function validFsrsCard(raw: unknown): raw is FsrsCard {
	if (!isObject(raw)) return false;
	if (typeof raw.due !== "number" || !Number.isFinite(raw.due)) return false;
	if (typeof raw.stability !== "number" || !Number.isFinite(raw.stability)) return false;
	if (typeof raw.difficulty !== "number" || !Number.isFinite(raw.difficulty)) return false;
	if (typeof raw.elapsed_days !== "number" || !Number.isFinite(raw.elapsed_days)) return false;
	if (typeof raw.scheduled_days !== "number" || !Number.isFinite(raw.scheduled_days)) return false;
	for (const key of ["reps", "lapses", "learning_steps"] as const) {
		if (typeof raw[key] !== "number" || !Number.isInteger(raw[key]) || (raw[key] as number) < 0) return false;
	}
	if (typeof raw.state !== "number" || !Number.isInteger(raw.state) || raw.state < 0 || raw.state > 3) return false;
	if (!(raw.last_review === null || (typeof raw.last_review === "number" && Number.isFinite(raw.last_review)))) return false;
	if (raw.dueDay !== undefined && !isDateString(raw.dueDay)) return false;
	return true;
}

function validHistoryEntry(raw: unknown): raw is ReviewHistoryEntry {
	if (!isObject(raw)) return false;
	if (!isIsoTimestamp(raw.at)) return false;
	if (raw.rating !== 1 && raw.rating !== 2 && raw.rating !== 3 && raw.rating !== 4) return false;
	if (typeof raw.questionCount !== "number" || !Number.isInteger(raw.questionCount) || raw.questionCount < 0) return false;
	if (typeof raw.correctCount !== "number" || !Number.isInteger(raw.correctCount) || raw.correctCount < 0) return false;
	if (!isNullableString(raw.sessionId)) return false;
	if (!isDateString(raw.dueBefore) || !isDateString(raw.dueAfter)) return false;
	return true;
}

/** Structural validation of a ReviewItem v1 payload. Deliberately preserves
 *  the raw object: remote payloads are stored as received so their canonical
 *  hash stays identical across devices. */
export function validateReviewItemPayload(raw: unknown): raw is ReviewItem {
	if (!isObject(raw)) return false;
	if (raw.schemaVersion !== REVIEW_ITEM_SCHEMA_VERSION) return false;
	if (typeof raw.id !== "string" || !reviewItemIdentityValid(raw.id, raw.origin, raw.sourceId)) return false;
	if (typeof raw.title !== "string" || raw.title.trim() === "") return false;
	if (typeof raw.content !== "string") return false;
	if (!isIsoTimestamp(raw.createdAt) || !isIsoTimestamp(raw.updatedAt)) return false;
	if (!validFsrsCard(raw.fsrs)) return false;
	if (typeof raw.suspended !== "boolean") return false;
	if (!isNullableString(raw.sourceSessionId) || !isNullableString(raw.sourceTitle) || !isNullableString(raw.snoozeUntil)) return false;
	if (!Array.isArray(raw.history) || !raw.history.every(validHistoryEntry)) return false;
	return true;
}

/** Read-side tolerance for local state: fills absent optional fields without
 *  mutating a stored remote payload (a copy is returned). */
export function coerceReviewItem(raw: ReviewItem): ReviewItem {
	return {
		...raw,
		sourceSessionId: raw.sourceSessionId ?? null,
		sourceTitle: raw.sourceTitle ?? null,
		snoozeUntil: raw.snoozeUntil ?? null,
		history: Array.isArray(raw.history) ? raw.history : [],
	};
}

export function validateSessionMapping(raw: unknown): raw is ReviewSessionMapping {
	if (!isObject(raw)) return false;
	if (!isReviewItemId(raw.itemId)) return false;
	if (typeof raw.targetCount !== "number" || !Number.isInteger(raw.targetCount) || raw.targetCount < 1 || raw.targetCount > 10) return false;
	if (!isReviewDifficulty(raw.difficulty)) return false;
	if (!isIsoTimestamp(raw.createdAt)) return false;
	if (!(raw.completedAt === null || raw.completedAt === undefined || isIsoTimestamp(raw.completedAt))) return false;
	return true;
}

/** Parse a persisted review state file. Returns null when the file is not a
 *  usable v1 state (caller backs it up + starts from defaults). Individual
 *  malformed items are dropped with a warning. */
export function parseReviewState(raw: unknown): { state: ReviewStateData; warnings: string[] } | null {
	if (!isObject(raw) || raw.version !== REVIEW_STATE_VERSION) return null;
	const warnings: string[] = [];
	const base = defaultReviewState();
	const items: Record<string, ReviewItem> = {};
	if (isObject(raw.items)) {
		for (const [id, value] of Object.entries(raw.items)) {
			if (!validateReviewItemPayload(value) || value.id !== id) { warnings.push(`dropped malformed review item ${id}`); continue; }
			items[id] = value;
		}
	} else if (raw.items !== undefined) warnings.push("review items map was not an object");
	const suppressedIds: string[] = [];
	if (Array.isArray(raw.suppressedIds)) {
		for (const id of raw.suppressedIds) if (isReviewItemId(id) && !suppressedIds.includes(id)) suppressedIds.push(id);
	}
	const sessions: Record<string, ReviewSessionMapping> = {};
	if (isObject(raw.sessions)) {
		for (const [chatId, value] of Object.entries(raw.sessions)) {
			if (!/^[A-Za-z0-9_-]{1,200}$/.test(chatId) || !validateSessionMapping(value)) continue;
			sessions[chatId] = {
				itemId: value.itemId,
				targetCount: value.targetCount,
				difficulty: value.difficulty,
				createdAt: new Date(Date.parse(value.createdAt)).toISOString(),
				completedAt: value.completedAt ? new Date(Date.parse(value.completedAt)).toISOString() : null,
			};
		}
	}
	const savedAt = typeof raw.settingsSavedAt === "number" && Number.isFinite(raw.settingsSavedAt) && raw.settingsSavedAt >= 0 ? Math.floor(raw.settingsSavedAt) : 0;
	return {
		state: {
			version: REVIEW_STATE_VERSION,
			items,
			settings: normalizeReviewSettings(raw.settings),
			settingsSavedAt: savedAt,
			suppressedIds,
			sessions,
			reconcileInitialized: raw.reconcileInitialized === true,
			...(raw.syncReset === true ? { syncReset: true } : {}),
		},
		warnings,
	};
}

/** Monotonic item timestamp: max(now, old + 1) so same-ms edits never collide
 *  and LWW is deterministic (§2.4). */
export function nextUpdatedAtIso(previousIso: string | null | undefined, nowMs: number): string {
	const previous = previousIso ? Date.parse(previousIso) : NaN;
	const next = Number.isFinite(previous) ? Math.max(Math.floor(nowMs), previous + 1) : Math.floor(nowMs);
	return new Date(next).toISOString();
}

/** Monotonic local settings save stamp (epoch ms); 0 = never saved. */
export function nextSettingsSavedAt(previous: number, nowMs: number): number {
	return Math.max(Math.floor(nowMs), (Number.isFinite(previous) && previous > 0 ? previous + 1 : 0));
}

/** A fresh ReviewItem (§2.2): new FSRS card, explicit nulls, empty history. */
export function newReviewItem(input: {
	id: string;
	origin: ReviewOrigin;
	sourceId: string;
	sourceSessionId?: string | null;
	sourceTitle?: string | null;
	title: string;
	content: string;
	dueDay: string;
	nowMs: number;
}): ReviewItem {
	const iso = new Date(Math.floor(input.nowMs)).toISOString();
	return {
		schemaVersion: 1,
		id: input.id,
		origin: input.origin,
		sourceId: input.sourceId,
		sourceSessionId: input.sourceSessionId ?? null,
		sourceTitle: input.sourceTitle ?? null,
		title: input.title,
		content: input.content,
		createdAt: iso,
		updatedAt: iso,
		fsrs: createFsrsCard(input.dueDay, input.nowMs),
		suspended: false,
		snoozeUntil: null,
		history: [],
	};
}

// ─── Sources (§3.1) ──────────────────────────────────────────────────────────

export interface ReviewSource {
	/** desktop:graph:<sourceId> */
	id: string;
	origin: "desktop";
	sourceId: string;
	title: string;
	content: string;
	sourceSessionId: string | null;
	sourceTitle: string | null;
}

export function sourceTitleFromContent(content: string): string {
	for (const line of content.split(/\r?\n/)) {
		const cleaned = line.replace(/^[#>\-*\s]+/, "").trim();
		if (cleaned) return cleaned.slice(0, 80);
	}
	return "";
}

/**
 * Merge raw graph-node lines EXACTLY like the canonical derived graph
 * (`getGraph` in core/graph.ts): the FIRST line defines name/statement/
 * createdAt; later lines' statements/aliases only extend `aliases` and their
 * provenance is unioned. `getGraph` itself is not imported here because it
 * lives in the server-only derivation module (node:crypto); this pure twin
 * keeps the review core browser-safe. A parity test locks it to getGraph.
 * First-seen order is preserved.
 */
export function mergeReviewGraphNodes(nodes: readonly GraphNode[]): GraphNode[] {
	const byId = new Map<string, GraphNode>();
	for (const line of nodes) {
		const existing = byId.get(line.id);
		if (!existing) {
			byId.set(line.id, { ...line, aliases: [...line.aliases], provenance: [...line.provenance] });
			continue;
		}
		for (const phrasing of [line.statement, ...line.aliases]) {
			if (phrasing.length > 0 && !existing.aliases.includes(phrasing)) existing.aliases.push(phrasing);
		}
		for (const point of line.provenance) {
			if (!existing.provenance.some(q => q.chatId === point.chatId && q.messageId === point.messageId)) existing.provenance.push(point);
		}
	}
	return [...byId.values()];
}

/** Desktop sources are ALL derived graph nodes (no status filter). Node lines
 *  are merged with the canonical first-line-defines semantics (see
 *  mergeReviewGraphNodes) so the review queue sees the same title/content/
 *  provenance the knowledge graph shows. Nodes with empty name AND empty
 *  statement are skipped; title falls back to the first content line and
 *  finally the node id (§3.1). */
export function reviewSourcesFromGraphNodes(nodes: readonly GraphNode[]): ReviewSource[] {
	const out: ReviewSource[] = [];
	for (const node of mergeReviewGraphNodes(nodes)) {
		const name = typeof node.name === "string" ? node.name.trim() : "";
		const content = typeof node.statement === "string" ? node.statement : "";
		if (!name && !content.trim()) continue;
		const sourceId = node.id;
		out.push({
			id: reviewItemIdForGraph(sourceId),
			origin: "desktop",
			sourceId,
			title: (name || sourceTitleFromContent(content) || sourceId).slice(0, 200),
			content,
			sourceSessionId: typeof node.provenance?.[0]?.chatId === "string" ? node.provenance[0].chatId : null,
			sourceTitle: null,
		});
	}
	return out;
}

// ─── Scheduling (§3.2) ───────────────────────────────────────────────────────

/** New-card usage per due day: items with reps === 0, not suspended. Any
 *  origin counts (a shared daily budget); suspended new cards do not. */
export function countNewCardsByDay(items: Iterable<ReviewItem>): Map<string, number> {
	const counts = new Map<string, number>();
	for (const item of items) {
		if (item.suspended) continue;
		if (item.fsrs.reps !== 0) continue;
		const day = item.fsrs.dueDay;
		if (!isDateString(day)) continue;
		counts.set(day, (counts.get(day) ?? 0) + 1);
	}
	return counts;
}

function clampLimit(limit: unknown): number {
	const parsed = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : DEFAULT_REVIEW_PREFS.dailyNewLimit;
	return Math.min(DAILY_NEW_LIMIT_RANGE[1], Math.max(DAILY_NEW_LIMIT_RANGE[0], parsed));
}

const MAX_SCHEDULE_DAYS = 100_000;

/**
 * Stock batch (first enable / reconcileInitialized === false):
 *   targetDays = max(7, ceil(N / limit))
 *   perDayCap  = min(limit, ceil(N / targetDays))
 * Fill from tomorrow, preserving source order, skipping days whose room is
 * already used by existing new cards. Returns one dueDay per item.
 */
export function planStockSchedule(count: number, dailyNewLimit: number, existingNewCounts: ReadonlyMap<string, number>, tomorrow: string): string[] {
	const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
	if (n === 0) return [];
	const limit = clampLimit(dailyNewLimit);
	const targetDays = Math.max(7, Math.ceil(n / limit));
	const perDayCap = Math.min(limit, Math.ceil(n / targetDays));
	const out: string[] = [];
	let day = tomorrow;
	let guard = 0;
	while (out.length < n && guard++ < MAX_SCHEDULE_DAYS) {
		const room = Math.max(0, perDayCap - (existingNewCounts.get(day) ?? 0));
		for (let i = 0; i < room && out.length < n; i++) out.push(day);
		day = addDays(day, 1);
	}
	return out;
}

/**
 * New batch (auto-enrolled after the first batch / manual add): each item in
 * source order takes the earliest day ≥ tomorrow whose new-card total
 * (existing + already assigned in this batch) is below dailyNewLimit.
 */
export function planNewSchedule(count: number, dailyNewLimit: number, existingNewCounts: ReadonlyMap<string, number>, tomorrow: string): string[] {
	const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
	if (n === 0) return [];
	const limit = clampLimit(dailyNewLimit);
	const assigned = new Map<string, number>();
	const out: string[] = [];
	for (let i = 0; i < n; i++) {
		let day = tomorrow;
		let guard = 0;
		for (;;) {
			const used = (existingNewCounts.get(day) ?? 0) + (assigned.get(day) ?? 0);
			if (used < limit) break;
			if (guard++ > MAX_SCHEDULE_DAYS) throw new Error("Unable to schedule new review items");
			day = addDays(day, 1);
		}
		assigned.set(day, (assigned.get(day) ?? 0) + 1);
		out.push(day);
	}
	return out;
}

// ─── Due / calendar (§3.3) ───────────────────────────────────────────────────

export function reviewDueDayOf(item: Pick<ReviewItem, "fsrs">): string {
	return item.fsrs.dueDay ?? studyDay(item.fsrs.due);
}

/** isDue = !suspended && isFsrsDue(fsrs, today). */
export function isReviewDue(item: Pick<ReviewItem, "suspended" | "fsrs">, today: string): boolean {
	return !item.suspended && isFsrsDue(item.fsrs, today);
}

/** Overdue = dueDay < today and not suspended. */
export function isReviewOverdue(item: Pick<ReviewItem, "suspended" | "fsrs">, today: string): boolean {
	return !item.suspended && reviewDueDayOf(item) < today;
}

/** Reminder-eligible: isDue and not inside an active snooze (§3.3). */
export function isReviewReminderEligible(item: Pick<ReviewItem, "suspended" | "fsrs" | "snoozeUntil">, today: string, nowMs: number): boolean {
	if (!isReviewDue(item, today)) return false;
	if (item.snoozeUntil == null) return true;
	const until = Date.parse(item.snoozeUntil);
	return !Number.isFinite(until) || until <= nowMs;
}

export function sortReviewItems<T extends Pick<ReviewItem, "id" | "fsrs" | "createdAt">>(items: readonly T[]): T[] {
	return [...items].sort((a, b) => {
		const dayA = reviewDueDayOf(a);
		const dayB = reviewDueDayOf(b);
		if (dayA !== dayB) return dayA < dayB ? -1 : 1;
		if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	});
}

export interface ReviewCompletedMark {
	itemId: string;
	title: string;
	rating: FsrsRating;
	at: string;
}

export interface ReviewCalendarDay {
	/** Items planned to come due on this day (not suspended). */
	planned: ReviewItem[];
	/** Overdue items shown on TODAY only (dueDay < today, not suspended). */
	overdue: ReviewItem[];
	/** History completions whose local calendar day is this day. */
	completed: ReviewCompletedMark[];
}

export type ReviewCalendar = Record<string, ReviewCalendarDay>;

export function localDateOfIso(iso: string): string | null {
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return null;
	return studyDay(ms);
}

/** Calendar grouping for the UI: planned by dueDay, overdue folded into
 *  today, completions grouped by history[].at local date. */
export function buildReviewCalendar(items: readonly ReviewItem[], today: string): ReviewCalendar {
	const calendar: ReviewCalendar = {};
	const dayOf = (day: string): ReviewCalendarDay => calendar[day] ?? (calendar[day] = { planned: [], overdue: [], completed: [] });
	for (const item of sortReviewItems(items)) {
		const dueDay = reviewDueDayOf(item);
		if (!item.suspended) {
			dayOf(dueDay).planned.push(item);
			if (dueDay < today) dayOf(today).overdue.push(item);
		}
		for (const entry of item.history ?? []) {
			const day = localDateOfIso(entry.at);
			if (day) dayOf(day).completed.push({ itemId: item.id, title: item.title, rating: entry.rating, at: entry.at });
		}
	}
	return calendar;
}

/** The task list for a selected day: today additionally includes all overdue
 *  items; other days show items planned on that day. */
export function reviewDayTasks(items: readonly ReviewItem[], day: string, today: string): { tasks: ReviewItem[]; completed: ReviewCompletedMark[] } {
	const tasks = sortReviewItems(items.filter(item => {
		if (item.suspended) return false;
		const dueDay = reviewDueDayOf(item);
		return dueDay === day || (day === today && dueDay < today);
	}));
	const completed: ReviewCompletedMark[] = [];
	for (const item of items) {
		for (const entry of item.history ?? []) {
			if (localDateOfIso(entry.at) === day) completed.push({ itemId: item.id, title: item.title, rating: entry.rating, at: entry.at });
		}
	}
	return { tasks, completed };
}

// ─── Reminder summary (§3.3) ─────────────────────────────────────────────────

export type ReminderLocale = "zh-CN" | "en";

export interface ReviewReminderSummary {
	title: string;
	body: string;
	dueCount: number;
	overdueCount: number;
}

/** "HH:MM" → ms after local midnight. */
export function reminderTimeToMs(reminderTime: string): number {
	const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(reminderTime);
	if (!match) return 20 * 60 * 60 * 1000;
	return (Number(match[1]) * 60 + Number(match[2])) * 60 * 1000;
}

/** Next local occurrence of reminderTime strictly after nowMs (today if the
 *  time is still ahead, otherwise tomorrow). */
export function nextDailyReminderAt(reminderTime: string, nowMs: number): number {
	const ms = reminderTimeToMs(reminderTime);
	const now = new Date(nowMs);
	const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Math.floor(ms / 3_600_000), Math.floor((ms % 3_600_000) / 60_000), 0, 0);
	if (candidate.getTime() <= nowMs) candidate.setDate(candidate.getDate() + 1);
	return candidate.getTime();
}

export function reminderSummaryEligible(items: readonly ReviewItem[], today: string, nowMs: number): ReviewItem[] {
	return sortReviewItems(items.filter(item => isReviewReminderEligible(item, today, nowMs)));
}

/** Localized daily-reminder digest. Returns null when nothing is due (no
 *  notification is sent in that case). Up to 3 titles, "等 N 个" when more,
 *  plus the overdue count when any (§3.3). */
export function buildReviewSummary(items: readonly ReviewItem[], options: { today: string; now?: number; locale?: ReminderLocale | string }): ReviewReminderSummary | null {
	const nowMs = options.now ?? Date.now();
	const locale: ReminderLocale = options.locale === "en" ? "en" : "zh-CN";
	const eligible = reminderSummaryEligible(items, options.today, nowMs);
	const dueCount = eligible.length;
	if (dueCount === 0) return null;
	const overdueCount = eligible.filter(item => reviewDueDayOf(item) < options.today).length;
	const shown = eligible.slice(0, 3).map(item => item.title.trim() || "未命名知识点");
	if (locale === "en") {
		const title = `Time to review · ${dueCount} knowledge point${dueCount === 1 ? "" : "s"}`;
		let body = shown.join(", ");
		if (dueCount > shown.length) body += ` and ${dueCount - shown.length} more`;
		if (overdueCount > 0) body += ` (${overdueCount} overdue)`;
		return { title, body, dueCount, overdueCount };
	}
	const title = `该复习了 · ${dueCount} 个知识点`;
	let body = shown.join("、");
	if (dueCount > shown.length) body += ` 等 ${dueCount} 个`;
	if (overdueCount > 0) body += `（其中 ${overdueCount} 个已逾期）`;
	return { title, body, dueCount, overdueCount };
}

// ─── Self-rating (§4) ────────────────────────────────────────────────────────

export type ReviewRating = 1 | 2 | 3 | 4;

export function normalizeReviewRating(value: unknown): ReviewRating | null {
	return value === 1 || value === 2 || value === 3 || value === 4 ? value : null;
}

/**
 * Suggested self-rating from answer performance (§4). Desktop practice only
 * yields determinable answers: unknown defaults to 0.
 *   answered = 0 → null; knownIncorrect > 0 → (correct + unknown > incorrect ? 2 : 1);
 *   otherwise → 3.
 */
export function suggestReviewRating(input: { answered: number; correctCount: number; unknownCount?: number }): ReviewRating | null {
	const answered = Number.isFinite(input.answered) ? Math.max(0, Math.floor(input.answered)) : 0;
	if (answered === 0) return null;
	const correct = Math.min(answered, Math.max(0, Math.floor(input.correctCount || 0)));
	const unknown = Math.min(answered - correct, Math.max(0, Math.floor(input.unknownCount || 0)));
	const knownIncorrect = answered - correct - unknown;
	if (knownIncorrect > 0) return correct + unknown > knownIncorrect ? 2 : 1;
	return 3;
}

/** Next due day per rating, for the self-rating dialog. */
export function previewReviewDates(card: FsrsCard, nowMs: number): Record<ReviewRating, string> {
	const preview = previewFsrs(card, nowMs);
	return {
		1: preview[1].dueDay ?? studyDay(preview[1].due),
		2: preview[2].dueDay ?? studyDay(preview[2].due),
		3: preview[3].dueDay ?? studyDay(preview[3].due),
		4: preview[4].dueDay ?? studyDay(preview[4].due),
	};
}

// ─── Practice answer counting (§4, §5.3) ─────────────────────────────────────

export interface PracticeAnswerCounts {
	/** Cleanly posed (and not dismissed) native problems. */
	posed: number;
	/** Cleanly concluded, non-dismissed problems (determinable answers). */
	answered: number;
	/** solved + solvedWithHints. */
	correct: number;
	/** Short-answer/undeterminable answers (desktop native practice: 0). */
	unknown: number;
}

const CORRECT_OUTCOMES = new Set(["solved", "solvedWithHints"]);
const ANSWERED_OUTCOMES = new Set(["solved", "solvedWithHints", "movedOn", "surrendered"]);

/**
 * Counts native-practice answers read from the saved chat messages. Only
 * clean tool calls count (errored/dangling poses and concludes are ignored);
 * a pose is answered when a later clean `conclude` closes it; `dismissed`
 * poses are not answers. Correct = solved | solvedWithHints. Selection-based
 * plugin practice (lh-question) is not counted here — review sessions use the
 * native practice agent.
 */
export function countPracticeAnswers(messages: readonly LhMessage[]): PracticeAnswerCounts {
	const cleanIds = new Set<string>();
	for (const message of messages) {
		if ((message as { role?: string }).role !== "toolResult") continue;
		const result = message as unknown as { toolCallId?: unknown; isError?: unknown };
		if (result.isError === false && typeof result.toolCallId === "string") cleanIds.add(result.toolCallId);
	}
	interface Pose { callId: string; outcome: string | null; }
	const poses: Pose[] = [];
	const open: Pose[] = [];
	for (const message of messages) {
		if ((message as { role?: string }).role !== "assistant") continue;
		const content = (message as unknown as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (!isObject(block) || block.type !== "toolCall") continue;
			const callId = typeof block.id === "string" ? block.id : "";
			if (!callId || !cleanIds.has(callId)) continue;
			if (block.name === PRACTICE_PROBLEM_TOOL) {
				const pose: Pose = { callId, outcome: null };
				poses.push(pose);
				open.push(pose);
			} else if (block.name === PRACTICE_CONCLUDE_TOOL) {
				const target = open.shift();
				if (!target) continue;
				const args = isObject(block.arguments) ? block.arguments : {};
				target.outcome = typeof args.outcome === "string" ? args.outcome : "movedOn";
			}
		}
	}
	let posed = 0;
	let answered = 0;
	let correct = 0;
	for (const pose of poses) {
		if (pose.outcome === "dismissed") continue;
		posed++;
		if (pose.outcome && ANSWERED_OUTCOMES.has(pose.outcome)) {
			answered++;
			if (CORRECT_OUTCOMES.has(pose.outcome)) correct++;
		}
	}
	return { posed, answered, correct, unknown: 0 };
}

/** For the prompt's progress line: posed but still open problems mean the
 *  agent must wait for the learner / conclude before stopping. */
export function hasOpenPracticeProblem(messages: readonly LhMessage[]): boolean {
	return activeProblemOf(messages) !== null;
}

// ─── Sources reconcile (pure core; store injects IO) ─────────────────────────

export interface ReconcileResult {
	items: Record<string, ReviewItem>;
	suppressedIds: string[];
	reconcileInitialized: boolean;
	changed: boolean;
	/** Ids created / updated / removed (for tests + API reporting). */
	created: string[];
	updated: string[];
	removed: string[];
}

/**
 * Reconcile desktop graph sources against the item map (§3). Only
 * `desktop:graph:*` items are touched (Android items are other-device data).
 * Steps: (1) existing desktop items whose source vanished are removed and
 * suppressed; (2) surviving items update only changed title/content/ids
 * (FSRS/history/suspended/snooze preserved); (3) when autoEnroll is on, new
 * sources are enrolled as a stock batch (first run) or as a new batch.
 */
export function reconcileDesktopSources(input: {
	items: Record<string, ReviewItem>;
	suppressedIds: readonly string[];
	reconcileInitialized: boolean;
	settings: ReviewSettings;
	sources: readonly ReviewSource[];
	nowMs: number;
}): ReconcileResult {
	const items: Record<string, ReviewItem> = { ...input.items };
	const suppressed = new Set(input.suppressedIds);
	const created: string[] = [];
	const updated: string[] = [];
	const removed: string[] = [];
	const sourcesById = new Map(input.sources.map(source => [source.id, source]));
	const today = studyDay(input.nowMs);
	const tomorrow = addDays(today, 1);

	// (1)+(2) Existing desktop items.
	for (const [id, raw] of Object.entries(input.items)) {
		if (raw.origin !== "desktop" || !id.startsWith("desktop:graph:")) continue;
		const item = coerceReviewItem(raw);
		const source = sourcesById.get(id);
		if (!source) {
			delete items[id];
			suppressed.add(id);
			removed.push(id);
			continue;
		}
		const nextSourceSessionId = source.sourceSessionId ?? null;
		const nextSourceTitle = source.sourceTitle ?? null;
		if (item.title !== source.title || item.content !== source.content
			|| (item.sourceSessionId ?? null) !== nextSourceSessionId || (item.sourceTitle ?? null) !== nextSourceTitle) {
			items[id] = {
				...item,
				title: source.title,
				content: source.content,
				sourceSessionId: nextSourceSessionId,
				sourceTitle: nextSourceTitle,
				updatedAt: nextUpdatedAtIso(item.updatedAt, input.nowMs),
			};
			updated.push(id);
		}
	}

	let initialized = input.reconcileInitialized;
	if (input.settings.review.autoEnroll) {
		const candidates = input.sources.filter(source => !items[source.id] && !suppressed.has(source.id));
		const existingNew = countNewCardsByDay(Object.values(items));
		const stock = !initialized;
		const dueDays = stock
			? planStockSchedule(candidates.length, input.settings.review.dailyNewLimit, existingNew, tomorrow)
			: planNewSchedule(candidates.length, input.settings.review.dailyNewLimit, existingNew, tomorrow);
		candidates.forEach((source, index) => {
			const dueDay = dueDays[index]!;
			items[source.id] = newReviewItem({
				id: source.id,
				origin: "desktop",
				sourceId: source.sourceId,
				sourceSessionId: source.sourceSessionId ?? null,
				sourceTitle: source.sourceTitle ?? null,
				title: source.title,
				content: source.content,
				dueDay,
				nowMs: input.nowMs,
			});
			created.push(source.id);
		});
		// A completed (possibly empty) batch initializes the flag, so future
		// additions are genuinely new and get the new-card schedule.
		if (stock) initialized = true;
	}

	const nextSuppressed = [...suppressed];
	const changed = created.length > 0 || updated.length > 0 || removed.length > 0 || initialized !== input.reconcileInitialized;
	return { items, suppressedIds: nextSuppressed, reconcileInitialized: initialized, changed, created, updated, removed };
}
