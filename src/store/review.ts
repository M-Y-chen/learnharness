/**
 * ReviewStore — data/review/state.json (desktop local store, SPEC §2.4, §3, §6.1).
 *
 * Server-side only (fs + graphStore + chatStore). The API routes live in
 * app/api/review/** and go through src/server/review.ts; the pure rules live
 * in src/core/review.ts. Writes are synchronous atomic replace; every item
 * mutation stamps `updatedAt = max(now, old + 1)` so LWW is deterministic.
 *
 * Source reconcile: desktop only owns `desktop:graph:*` items and reads the
 * current knowledge graph through graphStore (the same store the graph page
 * reads, so chats-changed / sources-changed already refresh it).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { graphStore } from "./graph.ts";
import { chatStore } from "./chats.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";
import {
	coerceReviewItem,
	countNewCardsByDay,
	countPracticeAnswers,
	mergeReviewSettings,
	newReviewItem,
	nextSettingsSavedAt,
	nextUpdatedAtIso,
	normalizeReviewRating,
	normalizeStudyOverrides,
	parseReviewState,
	planNewSchedule,
	previewReviewDates,
	reconcileDesktopSources,
	reviewDueDayOf,
	reviewSourcesFromGraphNodes,
	resolveReviewStudyConfig,
	sortReviewItems,
	suggestReviewRating,
	type ReviewItem,
	type ReviewSessionMapping,
	type ReviewSettings,
	type ReviewSource,
	type ReviewStateData,
	type StudyConfig,
} from "../core/review.ts";
import { DIFFICULTY_LABELS } from "../core/review-prompt.ts";
import { buildReviewIcs, reviewIcsFileName } from "../core/review-ics.ts";
import { addDays, localMidnight, rateFsrs, previewFsrs, studyDay, type FsrsCard, type FsrsPreview } from "../review/fsrs.ts";
import type { LhMessage } from "../core/native-messages.ts";

// ─── Public types / errors ───────────────────────────────────────────────────

export class ReviewError extends Error {
	readonly code: string;
	readonly status: number;
	constructor(code: string, status: number, message?: string) {
		super(message ?? code);
		this.name = "ReviewError";
		this.code = code;
		this.status = status;
	}
}

export class ReviewStateUnreadableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ReviewStateUnreadableError";
	}
}

/** Narrow chat port so tests can drive sessions without touching disk. */
export interface ReviewChatRecord {
	id: string;
	title: string;
	messages?: readonly LhMessage[];
	study?: StudyConfig;
	createdAt?: string;
	updatedAt?: string;
}
export interface ReviewChatPort {
	createChat(title: string, kind?: "practice"): ReviewChatRecord;
	getChat(id: string): ReviewChatRecord | null;
	saveStudy(id: string, study: StudyConfig): void;
}

export interface ReviewStoreOptions {
	/** Override data/review/state.json (tests). */
	stateFile?: string;
	/** Fixed "now" in epoch ms (tests). */
	now?: number;
	/** Override the graph sources (tests). */
	sources?: readonly ReviewSource[];
	/** Override the chat store (tests / session creation). */
	chat?: ReviewChatPort;
}

export interface ReviewSourceView extends ReviewSource {
	/** True when a review item currently exists for this source. */
	enrolled: boolean;
}

export interface ReviewCounts {
	/** Not suspended and dueDay <= today (includes overdue). */
	due: number;
	/** Not suspended and dueDay < today. */
	overdue: number;
	total: number;
	suspended: number;
	/** Not suspended and fsrs.reps === 0. */
	new: number;
	unenrolled: number;
}

export interface ReviewStateSnapshot {
	today: string;
	now: string;
	items: ReviewItem[];
	settings: ReviewSettings;
	sources: ReviewSourceView[];
	sessions: Record<string, ReviewSessionMapping>;
	counts: ReviewCounts;
	reconcileInitialized: boolean;
	/** Reconcile modified local data during this read (UI: trigger sync). */
	changed: boolean;
	corruptRecovered?: boolean;
	warnings?: string[];
}

export interface ReviewSessionView {
	today: string;
	chatId: string;
	session: ReviewSessionMapping | null;
	item: ReviewItem | null;
	title: string | null;
	study: StudyConfig | null;
	targetCount: number | null;
	difficulty: ReviewSessionMapping["difficulty"] | null;
	completedAt: string | null;
	nextDueDay: string | null;
	previewDates: Record<1 | 2 | 3 | 4, string> | null;
	answers: { posed: number; answered: number; correct: number; unknown: number };
	suggestion: 1 | 2 | 3 | 4 | null;
}

// ─── File IO ─────────────────────────────────────────────────────────────────

export function reviewStateFile(): string {
	return path.join(/* turbopackIgnore: true */ PATHS.review, "state.json");
}

function resolveFile(options: ReviewStoreOptions): string {
	return options.stateFile ?? reviewStateFile();
}

function nowOf(options: ReviewStoreOptions): number {
	return typeof options.now === "number" && Number.isFinite(options.now) ? Math.floor(options.now) : Date.now();
}

function sourcesOf(options: ReviewStoreOptions): ReviewSource[] {
	if (options.sources) return [...options.sources];
	return reviewSourcesFromGraphNodes(graphStore.readNodes());
}

function chatPortOf(options: ReviewStoreOptions): ReviewChatPort {
	return options.chat ?? chatStore;
}

function serializeState(state: ReviewStateData): string {
	const out: Record<string, unknown> = {
		version: state.version,
		items: state.items,
		settings: state.settings,
		settingsSavedAt: state.settingsSavedAt,
		suppressedIds: state.suppressedIds,
		sessions: state.sessions,
		reconcileInitialized: state.reconcileInitialized,
	};
	if (state.syncReset) out.syncReset = true;
	return `${JSON.stringify(out, null, "\t")}\n`;
}

/** Raw write used by every mutation and by the account-sync bridge. */
export function writeReviewState(state: ReviewStateData, options: { stateFile?: string } = {}): void {
	const file = options.stateFile ?? reviewStateFile();
	fs.mkdirSync(/* turbopackIgnore: true */ path.dirname(/* turbopackIgnore: true */ file), { recursive: true });
	writeFileAtomicSync(/* turbopackIgnore: true */ file, serializeState(state));
}

interface LoadedState {
	state: ReviewStateData;
	warnings: string[];
	corruptRecovered: boolean;
}

function backupCorruptState(file: string, nowMs: number): string | null {
	const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, "-");
	const backup = `${file}.corrupt-${stamp}.bak`;
	try {
		fs.copyFileSync(/* turbopackIgnore: true */ file, /* turbopackIgnore: true */ backup);
		return backup;
	} catch {
		return null;
	}
}

function defaultRecoveredState(): ReviewStateData {
	return { ...parseReviewState({ version: 1 })!.state, syncReset: true };
}

/** Lenient read for the app: corrupt file → backup + conservative defaults
 *  (with syncReset so the cloud queue is re-pulled instead of tombstoned). */
export function loadReviewState(options: ReviewStoreOptions = {}): LoadedState {
	const file = resolveFile(options);
	let text: string;
	try {
		text = fs.readFileSync(/* turbopackIgnore: true */ file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { state: parseReviewState({ version: 1 })!.state, warnings: [], corruptRecovered: false };
		}
		const backup = backupCorruptState(file, nowOf(options));
		console.error(`[review] state file could not be read; recovered from defaults${backup ? ` (backup: ${backup})` : ""}`, error);
		return { state: defaultRecoveredState(), warnings: [`review state was unreadable; recovered from defaults${backup ? ` (backup: ${path.basename(backup)})` : ""}`], corruptRecovered: true };
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		raw = undefined;
	}
	const parsed = raw === undefined ? null : parseReviewState(raw);
	if (!parsed) {
		const backup = backupCorruptState(file, nowOf(options));
		console.error(`[review] state file is corrupt or an unsupported version; recovered from defaults${backup ? ` (backup: ${backup})` : ""}`);
		return { state: defaultRecoveredState(), warnings: [`review state was corrupt; recovered from defaults${backup ? ` (backup: ${path.basename(backup)})` : ""}`], corruptRecovered: true };
	}
	return { state: parsed.state, warnings: parsed.warnings, corruptRecovered: false };
}

/** Strict read for the account-sync bridge: a corrupt/unreadable file or a
 *  malformed item throws (never silently treated as "all items deleted"). */
export function readReviewStateStrict(options: { stateFile?: string } = {}): ReviewStateData {
	const file = options.stateFile ?? reviewStateFile();
	let text: string;
	try {
		text = fs.readFileSync(/* turbopackIgnore: true */ file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return parseReviewState({ version: 1 })!.state;
		throw new ReviewStateUnreadableError("review state file is unreadable");
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw new ReviewStateUnreadableError("review state file is not valid JSON");
	}
	const parsed = parseReviewState(raw);
	if (!parsed) throw new ReviewStateUnreadableError("review state file has an unsupported shape");
	if (parsed.warnings.some(warning => warning.startsWith("dropped malformed"))) throw new ReviewStateUnreadableError("review state contains malformed items");
	return parsed.state;
}

// ─── Reconcile helper ────────────────────────────────────────────────────────

function stateFromReconcile(state: ReviewStateData, options: ReviewStoreOptions): { state: ReviewStateData; changed: boolean; created: string[]; updated: string[]; removed: string[] } {
	const nowMs = nowOf(options);
	const sources = sourcesOf(options);
	const result = reconcileDesktopSources({
		items: state.items,
		suppressedIds: state.suppressedIds,
		reconcileInitialized: state.reconcileInitialized,
		settings: state.settings,
		sources,
		nowMs,
	});
	if (!result.changed) return { state, changed: false, created: [], updated: [], removed: [] };
	return {
		state: {
			...state,
			items: result.items,
			suppressedIds: result.suppressedIds,
			reconcileInitialized: result.reconcileInitialized,
		},
		changed: true,
		created: result.created,
		updated: result.updated,
		removed: result.removed,
	};
}

/** Reconcile + persist; returns the state to continue with. */
function reconcileAndPersist(state: ReviewStateData, options: ReviewStoreOptions): { state: ReviewStateData; changed: boolean } {
	const result = stateFromReconcile(state, options);
	if (result.changed) writeReviewState(result.state, { stateFile: resolveFile(options) });
	return { state: result.state, changed: result.changed };
}

/** Remove session mappings whose chat no longer exists (stale). */
function pruneStaleSessions(state: ReviewStateData, options: ReviewStoreOptions): { state: ReviewStateData; changed: boolean } {
	const chat = chatPortOf(options);
	let changed = false;
	const sessions: Record<string, ReviewSessionMapping> = {};
	for (const [chatId, mapping] of Object.entries(state.sessions)) {
		if (chat.getChat(chatId)) sessions[chatId] = mapping;
		else changed = true;
	}
	return changed ? { state: { ...state, sessions }, changed: true } : { state, changed: false };
}

// ─── GET state ───────────────────────────────────────────────────────────────

export function getReviewStateSnapshot(options: ReviewStoreOptions = {}): ReviewStateSnapshot {
	const loaded = loadReviewState(options);
	const nowMs = nowOf(options);
	let state = loaded.state;
	const reconciled = reconcileAndPersist(state, options);
	state = reconciled.state;
	const pruned = pruneStaleSessions(state, options);
	if (pruned.changed) {
		state = pruned.state;
		writeReviewState(state, { stateFile: resolveFile(options) });
	}
	const today = studyDay(nowMs);
	const sources = sourcesOf(options);
	const items = sortReviewItems(Object.values(state.items).map(coerceReviewItem));
	const due = items.filter(item => !item.suspended && reviewDueDayOf(item) <= today).length;
	const overdue = items.filter(item => !item.suspended && reviewDueDayOf(item) < today).length;
	const counts: ReviewCounts = {
		due,
		overdue,
		total: items.length,
		suspended: items.filter(item => item.suspended).length,
		new: items.filter(item => !item.suspended && item.fsrs.reps === 0).length,
		unenrolled: sources.filter(source => !state.items[source.id]).length,
	};
	return {
		today,
		now: new Date(nowMs).toISOString(),
		items,
		settings: state.settings,
		sources: sources.map(source => ({ ...source, enrolled: state.items[source.id] !== undefined })),
		sessions: state.sessions,
		counts,
		reconcileInitialized: state.reconcileInitialized,
		changed: reconciled.changed || pruned.changed,
		...(loaded.corruptRecovered ? { corruptRecovered: true } : {}),
		...(loaded.warnings.length > 0 ? { warnings: loaded.warnings } : {}),
	};
}

/** Reconcile graph sources and persist (no read-side projection). Used after
 *  chat-creation events so newly learned knowledge points enroll promptly. */
export function reconcileDesktopSourcesFromStore(options: ReviewStoreOptions = {}): { changed: boolean } {
	const loaded = loadReviewState(options);
	return { changed: reconcileAndPersist(loaded.state, options).changed };
}

// ─── Settings ────────────────────────────────────────────────────────────────

export interface SaveReviewSettingsResult {
	settings: ReviewSettings;
	settingsSavedAt: number;
	today: string;
	changed: boolean;
}

/** PUT /api/review/settings: full or partial settings; invalid values fall
 *  back to defaults, overrides replace wholesale when provided. autoEnroll
 *  false→true resets reconcileInitialized (so existing sources become stock),
 *  settingsSavedAt is stamped monotonically, then reconcile runs. */
export function saveReviewSettings(patch: unknown, options: ReviewStoreOptions = {}): SaveReviewSettingsResult {
	const nowMs = nowOf(options);
	const loaded = loadReviewState(options);
	let state = loaded.state;
	const previousAuto = state.settings.review.autoEnroll;
	// Accept either the bare partial settings or a { settings: ... } wrapper.
	const payload = patch !== null && typeof patch === "object" && !Array.isArray(patch) && (patch as Record<string, unknown>).settings !== undefined
		? (patch as Record<string, unknown>).settings
		: patch;
	const settings = mergeReviewSettings(state.settings, payload);
	const settingsSavedAt = nextSettingsSavedAt(state.settingsSavedAt, nowMs);
	state = {
		...state,
		settings,
		settingsSavedAt,
		reconcileInitialized: previousAuto === false && settings.review.autoEnroll === true ? false : state.reconcileInitialized,
	};
	writeReviewState(state, { stateFile: resolveFile(options) });
	const reconciled = reconcileAndPersist(state, options);
	return { settings: reconciled.state.settings, settingsSavedAt: reconciled.state.settingsSavedAt, today: studyDay(nowMs), changed: reconciled.changed };
}

// ─── Item operations ─────────────────────────────────────────────────────────

function requireItemId(value: unknown): string {
	if (typeof value !== "string" || !/^(?:desktop:graph|android:note):.+$/.test(value)) throw new ReviewError("invalid_item_id", 400, "invalid review item id");
	return value;
}

function safeChatId(value: unknown): string {
	if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(value)) throw new ReviewError("invalid_chat_id", 400, "invalid chat id");
	return value;
}

export interface AddReviewItemInput {
	itemId?: unknown;
	sourceId?: unknown;
	origin?: unknown;
}

/** POST /api/review/items — manual add (ignores autoEnroll; ignores/clears
 *  suppressed; new-card schedule; existing item = no-op). */
export function addReviewItem(input: AddReviewItemInput, options: ReviewStoreOptions = {}): { item: ReviewItem; today: string } {
	const nowMs = nowOf(options);
	const loaded = loadReviewState(options);
	let state = loaded.state;
	const sources = sourcesOf(options);
	let itemId: string;
	if (input.itemId !== undefined) {
		itemId = requireItemId(input.itemId);
		if (!itemId.startsWith("desktop:graph:")) throw new ReviewError("unsupported_origin", 400, "only desktop graph items can be added on this device");
	} else {
		if (input.origin !== undefined && input.origin !== "desktop") throw new ReviewError("unsupported_origin", 400, "only desktop graph sources can be added on this device");
		if (typeof input.sourceId !== "string" || !input.sourceId.trim()) throw new ReviewError("source_not_found", 404, "unknown review source");
		itemId = `desktop:graph:${input.sourceId}`;
	}
	const existing = state.items[itemId];
	if (existing) {
		if (state.suppressedIds.includes(itemId)) {
			state = { ...state, suppressedIds: state.suppressedIds.filter(id => id !== itemId) };
			writeReviewState(state, { stateFile: resolveFile(options) });
		}
		return { item: coerceReviewItem(existing), today: studyDay(nowMs) };
	}
	const source = sources.find(entry => entry.id === itemId);
	if (!source) throw new ReviewError("source_not_found", 404, "unknown review source");
	const today = studyDay(nowMs);
	const tomorrow = addDays(today, 1);
	// Manual add uses the NEW schedule (never stock).
	const dueDay = planNewSchedule(1, state.settings.review.dailyNewLimit, countNewCardsByDay(Object.values(state.items)), tomorrow)[0]!;
	const item = newReviewItem({
		id: itemId,
		origin: "desktop",
		sourceId: source.sourceId,
		sourceSessionId: source.sourceSessionId ?? null,
		sourceTitle: source.sourceTitle ?? null,
		title: source.title,
		content: source.content,
		dueDay,
		nowMs,
	});
	state = {
		...state,
		items: { ...state.items, [itemId]: item },
		suppressedIds: state.suppressedIds.filter(id => id !== itemId),
	};
	writeReviewState(state, { stateFile: resolveFile(options) });
	return { item, today };
}

export interface PatchReviewItemInput {
	suspended?: unknown;
	snoozeMinutes?: unknown;
	remindTomorrow?: unknown;
	snoozeUntil?: unknown;
}

export interface PatchReviewItemResult {
	item: ReviewItem;
	today: string;
	nextReviewDay: string;
	nextReviewAt: number;
}

/** PATCH /api/review/items/[id]: pause/resume, snooze 10/60 (any 1..1440 min),
 *  remind-tomorrow, or explicit snoozeUntil repair/clear. */
export function patchReviewItem(itemIdInput: unknown, patch: PatchReviewItemInput, options: ReviewStoreOptions = {}): PatchReviewItemResult {
	const itemId = requireItemId(itemIdInput);
	const nowMs = nowOf(options);
	const loaded = loadReviewState(options);
	let state = loaded.state;
	const existing = state.items[itemId];
	if (!existing) throw new ReviewError("item_not_found", 404, "review item not found");
	const today = studyDay(nowMs);
	const tomorrow = addDays(today, 1);
	const item = coerceReviewItem(existing);
	let changed = false;
	let fsrs: FsrsCard = item.fsrs;
	let snoozeUntil: string | null = item.snoozeUntil ?? null;
	const suspended = item.suspended;

	if (patch.suspended !== undefined) {
		if (typeof patch.suspended !== "boolean") throw new ReviewError("invalid_suspended", 400, "suspended must be a boolean");
		if (patch.suspended !== suspended) { item.suspended = patch.suspended; changed = true; }
	}
	if (patch.remindTomorrow !== undefined) {
		if (typeof patch.remindTomorrow !== "boolean") throw new ReviewError("invalid_remind_tomorrow", 400, "remindTomorrow must be a boolean");
		if (patch.remindTomorrow) {
			// Move the due day to local tomorrow; FSRS memory fields/history stay.
			if (reviewDueDayOf(item) !== tomorrow || snoozeUntil !== null) {
				fsrs = { ...fsrs, due: localMidnight(tomorrow), dueDay: tomorrow };
				snoozeUntil = null;
				changed = true;
			}
		}
	}
	if (patch.snoozeMinutes !== undefined) {
		const minutes = patch.snoozeMinutes;
		if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new ReviewError("invalid_snooze", 400, "snoozeMinutes must be an integer between 1 and 1440");
		snoozeUntil = new Date(nowMs + minutes * 60_000).toISOString();
		changed = true;
	}
	if (patch.snoozeUntil !== undefined) {
		if (patch.snoozeUntil === null || patch.snoozeUntil === "") {
			if (snoozeUntil !== null) { snoozeUntil = null; changed = true; }
		} else if (typeof patch.snoozeUntil === "string" && Number.isFinite(Date.parse(patch.snoozeUntil))) {
			const next = new Date(Date.parse(patch.snoozeUntil)).toISOString();
			if (next !== snoozeUntil) { snoozeUntil = next; changed = true; }
		} else {
			throw new ReviewError("invalid_snooze_until", 400, "snoozeUntil must be an ISO timestamp or null");
		}
	}
	let next: ReviewItem = { ...item, fsrs, snoozeUntil };
	if (changed) {
		next = { ...next, updatedAt: nextUpdatedAtIso(item.updatedAt, nowMs) };
		state = { ...state, items: { ...state.items, [itemId]: next } };
		writeReviewState(state, { stateFile: resolveFile(options) });
	}
	const nextReviewDay = reviewDueDayOf(next);
	return { item: next, today, nextReviewDay, nextReviewAt: localMidnight(nextReviewDay) };
}

export interface RemoveReviewItemResult {
	ok: true;
	id: string;
	today: string;
}

/** DELETE /api/review/items/[id]: remove + suppress + drop session mappings. */
export function removeReviewItem(itemIdInput: unknown, options: ReviewStoreOptions = {}): RemoveReviewItemResult {
	const itemId = requireItemId(itemIdInput);
	const nowMs = nowOf(options);
	const loaded = loadReviewState(options);
	let state = loaded.state;
	if (!state.items[itemId]) throw new ReviewError("item_not_found", 404, "review item not found");
	const items = { ...state.items };
	delete items[itemId];
	const sessions: Record<string, ReviewSessionMapping> = {};
	for (const [chatId, mapping] of Object.entries(state.sessions)) if (mapping.itemId !== itemId) sessions[chatId] = mapping;
	state = {
		...state,
		items,
		suppressedIds: state.suppressedIds.includes(itemId) ? state.suppressedIds : [...state.suppressedIds, itemId],
		sessions,
	};
	writeReviewState(state, { stateFile: resolveFile(options) });
	return { ok: true, id: itemId, today: studyDay(nowMs) };
}

export interface RateReviewInput {
	rating?: unknown;
	questionCount?: unknown;
	correctCount?: unknown;
	sessionId?: unknown;
}

export interface RateReviewResult {
	item: ReviewItem;
	preview: FsrsPreview;
	previewDates: Record<1 | 2 | 3 | 4, string>;
	session: ReviewSessionMapping | null;
	today: string;
}

/** POST /api/review/items/[id]/rate — apply a self-rating (§4). Reconciles
 *  sources first; rejects a second rating for the same session (mapping or
 *  history sessionId); appends history (max 50, oldest dropped); clears
 *  snoozeUntil; marks the session mapping completed. */
export function rateReviewItem(itemIdInput: unknown, input: RateReviewInput, options: ReviewStoreOptions = {}): RateReviewResult {
	const itemId = requireItemId(itemIdInput);
	const nowMs = nowOf(options);
	const today = studyDay(nowMs);
	const rating = normalizeReviewRating(input.rating);
	if (rating === null) throw new ReviewError("invalid_rating", 400, "rating must be an integer 1..4");
	const questionCount = input.questionCount;
	if (typeof questionCount !== "number" || !Number.isInteger(questionCount) || questionCount < 0 || questionCount > 10_000) throw new ReviewError("invalid_question_count", 400, "questionCount must be a non-negative integer");
	const correctCount = input.correctCount;
	if (typeof correctCount !== "number" || !Number.isInteger(correctCount) || correctCount < 0 || correctCount > questionCount) throw new ReviewError("invalid_correct_count", 400, "correctCount must be an integer between 0 and questionCount");
	let sessionId: string | null = null;
	if (input.sessionId !== undefined && input.sessionId !== null && input.sessionId !== "") {
		if (typeof input.sessionId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(input.sessionId)) throw new ReviewError("invalid_session_id", 400, "invalid sessionId");
		sessionId = input.sessionId;
	}

	const loaded = loadReviewState(options);
	const reconciled = reconcileAndPersist(loaded.state, options);
	let state = reconciled.state;
	const existing = state.items[itemId];
	if (!existing) throw new ReviewError("item_not_found", 404, "review item not found");
	const item = coerceReviewItem(existing);
	const mapping = sessionId ? state.sessions[sessionId] ?? null : null;
	if (sessionId && mapping) {
		if (mapping.itemId !== itemId) throw new ReviewError("session_item_mismatch", 400, "this review session belongs to a different item");
		if (mapping.completedAt) throw new ReviewError("already_rated", 409, "this review session has already been rated");
	}
	if (sessionId && item.history.some(entry => entry.sessionId === sessionId)) throw new ReviewError("already_rated", 409, "this review session has already been rated");

	const before = item.fsrs;
	const after = rateFsrs(before, rating, nowMs);
	const dueBefore = reviewDueDayOf({ fsrs: before });
	const dueAfter = after.dueDay ?? studyDay(after.due);
	const entry = {
		at: new Date(nowMs).toISOString(),
		rating,
		questionCount,
		correctCount,
		sessionId,
		dueBefore,
		dueAfter,
	};
	const history = [...(item.history ?? []), entry].slice(-50);
	const next: ReviewItem = {
		...item,
		fsrs: after,
		snoozeUntil: null,
		history,
		updatedAt: nextUpdatedAtIso(item.updatedAt, nowMs),
	};
	const sessions = { ...state.sessions };
	let session: ReviewSessionMapping | null = null;
	if (sessionId && mapping) {
		session = { ...mapping, completedAt: new Date(nowMs).toISOString() };
		sessions[sessionId] = session;
	} else if (sessionId) {
		session = null;
	}
	state = { ...state, items: { ...state.items, [itemId]: next }, sessions };
	writeReviewState(state, { stateFile: resolveFile(options) });
	return {
		item: next,
		preview: previewFsrs(before, nowMs),
		previewDates: previewReviewDates(before, nowMs),
		session,
		today,
	};
}

// ─── Review sessions (§6.1) ──────────────────────────────────────────────────

/** Initial user message for a review practice chat (contains the knowledge
 *  point content; returned to the UI which stashes it as the opening prompt). */
export function buildReviewInitialPrompt(item: Pick<ReviewItem, "title" | "content">, targetCount: number, difficulty: ReviewSessionMapping["difficulty"]): string {
	const content = item.content.trim() || "（无正文）";
	return [
		`开始复习知识点「${item.title}」。`,
		"",
		"知识点内容：",
		content,
		"",
		`本次共 ${targetCount} 题，难度：${DIFFICULTY_LABELS[difficulty] ?? difficulty}。请先简短说明本次复习目标，然后直接出第 1 题；每次只出一道题，等我作答并反馈后再继续。达到目标题量或我明确要求结束时，请点评并简短总结，不再出题。`,
	].join("\n");
}

export interface CreateReviewSessionInput {
	itemId?: unknown;
	studyOverrides?: unknown;
}

export interface CreateReviewSessionResult {
	chatId: string;
	itemId: string;
	targetCount: number;
	difficulty: ReviewSessionMapping["difficulty"];
	reused: boolean;
	initialPrompt: string | null;
	study: StudyConfig;
	completedAt: string | null;
	title: string;
}

/** POST /api/review/sessions: reuse an unfinished mapping whose chat still
 *  exists; otherwise create a practice chat titled "复习：<title>", freeze the
 *  review StudyConfig, save the mapping and return the initial prompt. */
export function createReviewSession(input: CreateReviewSessionInput, options: ReviewStoreOptions = {}): CreateReviewSessionResult {
	const nowMs = nowOf(options);
	const nowIso = new Date(nowMs).toISOString();
	const itemId = requireItemId(input.itemId);
	const overrides = normalizeStudyOverrides(input.studyOverrides);
	const loaded = loadReviewState(options);
	let state = loaded.state;
	const reconciled = reconcileAndPersist(state, options);
	state = reconciled.state;
	const pruned = pruneStaleSessions(state, options);
	if (pruned.changed) {
		state = pruned.state;
		writeReviewState(state, { stateFile: resolveFile(options) });
	}
	const item = state.items[itemId];
	if (!item) throw new ReviewError("item_not_found", 404, "review item not found");
	const chat = chatPortOf(options);

	// Reuse: unfinished mapping for this item whose chat still exists.
	const candidates = Object.entries(state.sessions)
		.filter(([, mapping]) => mapping.itemId === itemId && mapping.completedAt === null)
		.sort((a, b) => (a[1].createdAt < b[1].createdAt ? -1 : a[1].createdAt > b[1].createdAt ? 1 : a[0].localeCompare(b[0])));
	for (const [chatId, mapping] of candidates) {
		const existingChat = chat.getChat(chatId);
		if (!existingChat) continue;
		const study = existingChat.study?.kind === "review"
			? existingChat.study
			: resolveReviewStudyConfig(state.settings, { id: item.id, title: item.title }, { perPointCount: mapping.targetCount, difficulty: mapping.difficulty });
		if (existingChat.study?.kind !== "review") chat.saveStudy(chatId, study);
		return {
			chatId,
			itemId,
			targetCount: mapping.targetCount,
			difficulty: mapping.difficulty,
			reused: true,
			initialPrompt: (existingChat.messages?.length ?? 0) === 0 ? buildReviewInitialPrompt(coerceReviewItem(item), mapping.targetCount, mapping.difficulty) : null,
			study,
			completedAt: null,
			title: existingChat.title,
		};
	}

	const study = resolveReviewStudyConfig(state.settings, { id: item.id, title: item.title }, overrides);
	const targetCount = study.review!.targetCount;
	const difficulty = study.difficulty;
	const title = `复习：${item.title}`;
	const created = chat.createChat(title, "practice");
	chat.saveStudy(created.id, study);
	const mapping: ReviewSessionMapping = { itemId, targetCount, difficulty, createdAt: nowIso, completedAt: null };
	state = { ...state, sessions: { ...state.sessions, [created.id]: mapping } };
	writeReviewState(state, { stateFile: resolveFile(options) });
	return {
		chatId: created.id,
		itemId,
		targetCount,
		difficulty,
		reused: false,
		initialPrompt: buildReviewInitialPrompt(coerceReviewItem(item), targetCount, difficulty),
		study,
		completedAt: null,
		title: created.title,
	};
}

/** GET /api/review/sessions?chatId=...: mapping + item + completion + next
 *  previews + answer counts/suggestion. Missing chat / item / mapping → the
 *  session is null (stale mappings are cleaned). */
export function getReviewSession(chatIdInput: unknown, options: ReviewStoreOptions = {}): ReviewSessionView {
	const chatId = safeChatId(chatIdInput);
	const nowMs = nowOf(options);
	const today = studyDay(nowMs);
	const loaded = loadReviewState(options);
	let state = loaded.state;
	const chat = chatPortOf(options).getChat(chatId);
	const mapping = state.sessions[chatId] ?? null;
	const base = {
		today,
		chatId,
		session: null as ReviewSessionMapping | null,
		item: null as ReviewItem | null,
		title: chat?.title ?? null,
		study: chat?.study ?? null,
		targetCount: null as number | null,
		difficulty: null as ReviewSessionMapping["difficulty"] | null,
		completedAt: null as string | null,
		nextDueDay: null as string | null,
		previewDates: null as Record<1 | 2 | 3 | 4, string> | null,
		answers: { posed: 0, answered: 0, correct: 0, unknown: 0 },
		suggestion: null as 1 | 2 | 3 | 4 | null,
	};
	if (!mapping) return base;
	const item = chat ? state.items[mapping.itemId] : undefined;
	// Stale mapping: chat gone (pruned) or item removed.
	if (!chat || !item) {
		const sessions = { ...state.sessions };
		delete sessions[chatId];
		state = { ...state, sessions };
		writeReviewState(state, { stateFile: resolveFile(options) });
		return { ...base, title: chat?.title ?? null, study: chat?.study ?? null };
	}
	const counts = countPracticeAnswers(chat.messages ?? []);
	const coerce = coerceReviewItem(item);
	return {
		...base,
		session: mapping,
		item: coerce,
		study: chat.study ?? null,
		targetCount: mapping.targetCount,
		difficulty: mapping.difficulty,
		completedAt: mapping.completedAt,
		nextDueDay: reviewDueDayOf(coerce),
		previewDates: previewReviewDates(coerce.fsrs, nowMs),
		answers: counts,
		suggestion: suggestReviewRating({ answered: counts.answered, correctCount: counts.correct, unknownCount: counts.unknown }),
	};
}

// ─── .ics ────────────────────────────────────────────────────────────────────

export function getReviewIcs(locale: "zh-CN" | "en" | string = "zh-CN", options: ReviewStoreOptions = {}): { filename: string; body: string; today: string } {
	const snapshot = getReviewStateSnapshot(options);
	const nowMs = nowOf(options);
	return { filename: reviewIcsFileName(), body: buildReviewIcs(snapshot.items, snapshot.settings, nowMs, locale), today: snapshot.today };
}
