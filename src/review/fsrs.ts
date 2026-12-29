/**
 * FSRS-6 daily-granularity scheduler core for the review feature.
 *
 * Selectively adapted from ts-fsrs 5.2.3 (FSRS-6) with the 5.3.1 (PR #315)
 * learning-step fix, MIT, Open Spaced Repetition.
 * See ./FSRS-LICENSE.txt. No runtime dependencies, no Date prototype
 * extensions, no Node imports (safe for renderer code and tests).
 *
 * The weights, formulas, clamping and `round8` precision are copied from
 * `plugins/flashcards/src/scheduler.cjs`; the review feature fixes the
 * scheduling parameters to SPEC §2.3:
 *
 *   retention = 0.9, learningSteps = [], relearningSteps = [], dayStart = 0
 *
 * With empty learning/relearning steps every grade graduates to a whole-day
 * review interval (state 2) and `dueDay` is always emitted. A new card rated
 * Again/Hard/Good/Easy is scheduled 1/1/2/8 days out.
 *
 * Calendar semantics: `dueDay` is a local civil date (`YYYY-MM-DD`), `due` is
 * the local 00:00 epoch-ms of that date, and `last_review` is an epoch-ms
 * timestamp. The Android port in `review/Fsrs.kt` must stay field-for-field
 * identical; both ends are locked by `tests/fixtures/review-fsrs-vectors.json`
 * (Android: `app/src/test/resources/review-fsrs-vectors.json`), whose inputs
 * and expected `last_review` values are local date-times rather than UTC
 * instants, so the vectors do not depend on the machine timezone.
 */

export type FsrsRating = 1 | 2 | 3 | 4;

export type FsrsState = 0 | 1 | 2 | 3;

/**
 * `FsrsCard` wire shape (SPEC §2.3). `dueDay` is optional only so older/remote
 * payloads without it can still be checked by `isFsrsDue`; cards produced by
 * `createFsrsCard` and `rateFsrs` always carry it. `last_review` is `null` for
 * a card that has never been graded.
 */
export interface FsrsCard {
	due: number;
	stability: number;
	difficulty: number;
	elapsed_days: number;
	scheduled_days: number;
	reps: number;
	lapses: number;
	learning_steps: number;
	state: FsrsState;
	last_review: number | null;
	dueDay?: string;
}

/** Four rating outcomes, keyed by FSRS rating (1 Again … 4 Easy). */
export interface FsrsPreview {
	1: FsrsCard;
	2: FsrsCard;
	3: FsrsCard;
	4: FsrsCard;
}

/** Fixed scheduling parameters (SPEC §2.3). Exported so tests can lock them. */
export const FSRS_RETENTION = 0.9;
export const FSRS_LEARNING_STEPS: readonly number[] = Object.freeze([]);
export const FSRS_RELEARNING_STEPS: readonly number[] = Object.freeze([]);
export const FSRS_DAY_START = 0;

/** FSRS-6 default weights, identical to `plugins/flashcards/src/scheduler.cjs`. */
export const FSRS_WEIGHTS: readonly number[] = Object.freeze([
	0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666,
	0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658,
	0.1542,
]);

const DAY = 86400000;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const W = FSRS_WEIGHTS;

const clamp = (value: number, min: number, max: number): number =>
	Math.min(Math.max(value, min), max);
const round8 = (value: number): number => +value.toFixed(8);

const DECAY = -W[20]!;
const FACTOR = round8(Math.exp(Math.pow(DECAY, -1) * Math.log(0.9)) - 1);
// `settingsFor()` in the reference scheduler: retention 0.9 yields modifier 1.
const MODIFIER = round8(
	(Math.pow(FSRS_RETENTION, 1 / DECAY) - 1) / FACTOR,
);

function timestamp(nowMs: number): number {
	if (
		typeof nowMs !== "number" ||
		!Number.isFinite(nowMs) ||
		!Number.isFinite(new Date(nowMs).getTime())
	) {
		throw new RangeError("Expected a finite epoch-millisecond timestamp");
	}
	return nowMs;
}

interface LocalDateParts {
	year: number;
	month: number;
	day: number;
}

const pad = (value: number, length = 2): string =>
	String(value).padStart(length, "0");

/** Strictly parse a local civil date (`YYYY-MM-DD`); rejects rollover dates. */
function parseLocalDate(date: string): LocalDateParts {
	const match = typeof date === "string" ? DATE_PATTERN.exec(date) : null;
	if (!match) {
		throw new RangeError("Expected a YYYY-MM-DD local date");
	}
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const probe = new Date(0);
	probe.setFullYear(year, month - 1, day);
	probe.setHours(12, 0, 0, 0);
	if (
		probe.getFullYear() !== year ||
		probe.getMonth() !== month - 1 ||
		probe.getDate() !== day
	) {
		throw new RangeError(`Invalid local date: ${date}`);
	}
	return { year, month, day };
}

/** Local 00:00 of a validated civil date (setters keep years 0000–0099 intact). */
function localDateStart({ year, month, day }: LocalDateParts): number {
	const date = new Date(0);
	date.setFullYear(year, month - 1, day);
	date.setHours(0, 0, 0, 0);
	return +date;
}

function formatLocalDay(date: Date): string {
	return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Local civil date of an epoch-ms instant (`YYYY-MM-DD`). */
export function studyDay(nowMs: number): string {
	return formatLocalDay(new Date(timestamp(nowMs)));
}

/** Epoch ms of local 00:00 on a local civil date (`YYYY-MM-DD`). */
export function localMidnight(date: string): number {
	return localDateStart(parseLocalDate(date));
}

/**
 * Pure civil-date arithmetic: add `days` to `date` (`YYYY-MM-DD`) using the
 * proleptic Gregorian calendar. Independent of the machine timezone/DST.
 */
export function addDays(date: string, days: number): string {
	const { year, month, day } = parseLocalDate(date);
	if (!Number.isSafeInteger(days)) {
		throw new RangeError("days must be an integer");
	}
	const utc = new Date(0);
	utc.setUTCFullYear(year, month - 1, day);
	utc.setUTCHours(0, 0, 0, 0);
	utc.setUTCDate(utc.getUTCDate() + days);
	const resultYear = utc.getUTCFullYear();
	if (resultYear < 0 || resultYear > 9999) {
		throw new RangeError("Resulting date is outside 0000-01-01..9999-12-31");
	}
	return `${pad(resultYear, 4)}-${pad(utc.getUTCMonth() + 1)}-${pad(utc.getUTCDate())}`;
}

/** Local midnight boundaries of the civil day containing `nowMs` (dayStart 0). */
function dayBounds(nowMs: number): { start: number; end: number } {
	const now = timestamp(nowMs);
	const start = new Date(now);
	start.setHours(0, 0, 0, 0);
	if (+start > now) {
		start.setDate(start.getDate() - 1);
		start.setHours(0, 0, 0, 0);
	}
	const end = new Date(start);
	end.setDate(end.getDate() + 1);
	end.setHours(0, 0, 0, 0);
	return { start: +start, end: +end };
}

/** Whole civil-day index; `elapsed_days` is the difference of two indices. */
function ordinal(nowMs: number): number {
	const date = new Date(dayBounds(nowMs).start);
	return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;
}

/** Local midnight of the civil day `days` after the day containing `nowMs`. */
function reviewDue(nowMs: number, days: number): number {
	const date = new Date(dayBounds(nowMs).start);
	date.setDate(date.getDate() + days);
	// Restore midnight even if the starting date crossed a DST gap.
	date.setHours(0, 0, 0, 0);
	return +date;
}

function initDifficulty(rating: number): number {
	return round8(W[4]! - Math.exp((rating - 1) * W[5]!) + 1);
}

function nextDifficulty(difficulty: number, rating: number): number {
	const delta = round8(
		(-W[6]! * (rating - 3) * (10 - difficulty)) / 9,
	);
	return clamp(
		round8(W[7]! * initDifficulty(4) + (1 - W[7]!) * (difficulty + delta)),
		1,
		10,
	);
}

// Used only for legacy cards still in a sub-day state (1/3); the review feature
// never produces those states because its step lists are fixed empty.
function shortStability(stability: number, rating: number): number {
	const increase =
		Math.pow(stability, -W[19]!) *
		Math.exp(W[17]! * (rating - 3 + W[18]!));
	return round8(
		clamp(
			stability * (rating >= 3 ? Math.max(increase, 1) : increase),
			0.001,
			36500,
		),
	);
}

function reviewStability(
	card: FsrsCard,
	rating: number,
	elapsed: number,
): number {
	const d = card.difficulty;
	const s = card.stability;
	const r = round8(Math.pow(1 + (FACTOR * elapsed) / s, DECAY));
	if (rating === 1) {
		const forgotten = round8(
			clamp(
				W[11]! *
					Math.pow(d, -W[12]!) *
					(Math.pow(s + 1, W[13]!) - 1) *
					Math.exp((1 - r) * W[14]!),
				0.001,
				36500,
			),
		);
		return clamp(round8(s / Math.exp(W[17]! * W[18]!)), 0.001, forgotten);
	}
	const hard = rating === 2 ? W[15]! : 1;
	const easy = rating === 4 ? W[16]! : 1;
	return round8(
		clamp(
			s *
				(1 +
					Math.exp(W[8]!) *
						(11 - d) *
						Math.pow(s, -W[9]!) *
						(Math.exp((1 - r) * W[10]!) - 1) *
						hard *
						easy),
			0.001,
			36500,
		),
	);
}

/** Whole-day interval from stability; `modifier` is 1 at retention 0.9. */
function interval(stability: number): number {
	return clamp(Math.round(stability * MODIFIER), 1, 36500);
}

function rateInternal(
	schedule: FsrsCard,
	rating: FsrsRating,
	nowMs: number,
): FsrsCard {
	timestamp(nowMs);
	if (!Number.isInteger(rating) || rating < 1 || rating > 4) {
		throw new RangeError("rating must be 1–4");
	}
	if (
		!schedule ||
		!Number.isInteger(schedule.state) ||
		schedule.state < 0 ||
		schedule.state > 3
	) {
		throw new RangeError("Invalid schedule state");
	}

	// The reference scheduler clamps stale learning-step indexes when the step
	// lists were shortened. Both step lists are fixed empty here, so there is
	// no step bookkeeping and no outstanding sub-day due to move.

	const elapsed =
		schedule.state === 0 || schedule.last_review == null
			? 0
			: Math.max(0, ordinal(nowMs) - ordinal(schedule.last_review));
	const next: FsrsCard = {
		...schedule,
		elapsed_days: elapsed,
		reps: schedule.reps + 1,
		last_review: nowMs,
	};

	if (schedule.state === 0) {
		// New card: initial stability/difficulty from the rating (W[0..5]).
		next.stability = Math.max(W[rating - 1]!, 0.1);
		next.difficulty = clamp(initDifficulty(rating), 1, 10);
	} else {
		next.difficulty = nextDifficulty(schedule.difficulty, rating);
		next.stability =
			schedule.state === 2
				? reviewStability(schedule, rating, elapsed)
				: shortStability(schedule.stability, rating);
	}

	if (schedule.state !== 2 || rating === 1) {
		if (schedule.state === 2) next.lapses += 1;
		// `applySteps()` with empty steps always takes the graduation branch:
		// state 2, no learning steps, whole-day interval from the new stability.
		next.learning_steps = 0;
		next.state = 2;
		next.scheduled_days = interval(next.stability);
		next.due = reviewDue(nowMs, next.scheduled_days);
	} else {
		// Compute all passing intervals together to preserve the reference
		// ordering (hard < good < easy) after the 36500-day clamp.
		const hard = Math.min(
			interval(reviewStability(schedule, 2, elapsed)),
			interval(reviewStability(schedule, 3, elapsed)),
		);
		const good = Math.max(
			interval(reviewStability(schedule, 3, elapsed)),
			hard + 1,
		);
		const easy = Math.max(
			interval(reviewStability(schedule, 4, elapsed)),
			good + 1,
		);
		next.scheduled_days = rating === 2 ? hard : rating === 3 ? good : easy;
		next.state = 2;
		next.learning_steps = 0;
		next.due = reviewDue(nowMs, next.scheduled_days);
	}

	// Empty steps always graduate to state 2, so a logical dueDay is always
	// emitted. `scheduled_days` is at least 1 by construction (interval clamp
	// plus the hard/good/easy ordering above).
	if (next.state === 2) next.dueDay = studyDay(next.due);
	else delete next.dueDay;
	return next;
}

/**
 * Build the initial new card for a queue day. `state=0`, all counters zero,
 * `last_review=null`, `due` = local midnight of `dueDay` (also stored as
 * `dueDay`). `nowMs` is accepted for API symmetry with the scheduler but does
 * not change the initial card: a new item's first due day comes from the queue
 * schedule, not from the current clock.
 */
export function createFsrsCard(dueDay: string, nowMs?: number): FsrsCard {
	void nowMs;
	const due = localMidnight(dueDay);
	return {
		due,
		stability: 0,
		difficulty: 0,
		elapsed_days: 0,
		scheduled_days: 0,
		reps: 0,
		lapses: 0,
		learning_steps: 0,
		state: 0,
		last_review: null,
		dueDay,
	};
}

/**
 * Grade a card with FSRS-6 (rating 1 Again / 2 Hard / 3 Good / 4 Easy) at
 * `nowMs`. Returns a new card; the input is never mutated. The output always
 * carries `dueDay` (logical local date) and `last_review = nowMs`.
 */
export function rateFsrs(
	card: FsrsCard,
	rating: FsrsRating,
	nowMs: number,
): FsrsCard {
	return rateInternal(card, rating, nowMs);
}

/**
 * Preview the four rating outcomes at `nowMs` without touching the card, for
 * the self-rating dialog's “next: YYYY-MM-DD”. Every entry is exactly what
 * `rateFsrs(card, rating, nowMs)` would return.
 */
export function previewFsrs(card: FsrsCard, nowMs: number): FsrsPreview {
	return {
		1: rateInternal(card, 1, nowMs),
		2: rateInternal(card, 2, nowMs),
		3: rateInternal(card, 3, nowMs),
		4: rateInternal(card, 4, nowMs),
	};
}

/**
 * Whether a card is due on local civil date `today`: the logical `dueDay` wins
 * over the stored epoch, falling back to `studyDay(due)` when `dueDay` is
 * absent. Both dates are validated as local `YYYY-MM-DD` strings.
 */
export function isFsrsDue(card: FsrsCard, today: string): boolean {
	parseLocalDate(today);
	const dueDay = card.dueDay ?? studyDay(card.due);
	parseLocalDate(dueDay);
	return dueDay <= today;
}
