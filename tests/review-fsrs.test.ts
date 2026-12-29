/**
 * FSRS-6 review core — desktop half of the shared contract (SPEC §2.3).
 *
 * `tests/fixtures/review-fsrs-vectors.json` is the single source of truth for
 * the desktop (`src/review/fsrs.ts`) and Android (`review/Fsrs.kt`) ports.
 * Vector inputs are LOCAL wall-clock times and expected `last_review` values
 * are local date-times; `due` is always checked as `localMidnight(dueDay)`.
 * The same vector suite is run under UTC and America/New_York to prove it does
 * not depend on the machine timezone.
 *
 * The legacy `plugins/flashcards/tests/scheduler.test.cjs` fixtures are locked
 * below with their empty-step adaptation: the review feature fixes
 * retention=0.9, learningSteps=[], relearningSteps=[], dayStart=0, so the
 * sub-day learning/relearning states disappear and the Again outcome of a
 * review card becomes a 1-day review interval.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	FSRS_DAY_START,
	FSRS_LEARNING_STEPS,
	FSRS_RELEARNING_STEPS,
	FSRS_RETENTION,
	FSRS_WEIGHTS,
	addDays,
	createFsrsCard,
	isFsrsDue,
	localMidnight,
	previewFsrs,
	rateFsrs,
	studyDay,
	type FsrsCard,
	type FsrsPreview,
	type FsrsRating,
} from "../src/review/fsrs.ts";

const RATINGS: readonly FsrsRating[] = [1, 2, 3, 4];
type RatingKey = "1" | "2" | "3" | "4";
const ratingKey = (rating: FsrsRating): RatingKey => String(rating) as RatingKey;
const CARD_KEYS = [
	"difficulty",
	"due",
	"dueDay",
	"elapsed_days",
	"lapses",
	"last_review",
	"learning_steps",
	"reps",
	"scheduled_days",
	"stability",
	"state",
];

interface ExpectedCard {
	dueDay: string;
	stability: number;
	difficulty: number;
	elapsed_days: number;
	scheduled_days: number;
	reps: number;
	lapses: number;
	learning_steps: number;
	state: number;
	last_review: string | null;
}

interface Vector {
	name: string;
	comment: string;
	create: string;
	setup: { rating: number; at: string }[];
	now: string;
	card: ExpectedCard;
	outcomes: Record<RatingKey, ExpectedCard>;
}

interface VectorsFile {
	schema: number;
	description: string;
	fixed: {
		retention: number;
		learningSteps: number[];
		relearningSteps: number[];
		dayStart: number;
	};
	weights: number[];
	vectors: Vector[];
}

const fixtureUrl = new URL("./fixtures/review-fsrs-vectors.json", import.meta.url);
const fixture = JSON.parse(fs.readFileSync(fixtureUrl, "utf8")) as VectorsFile;
const vectorsByName = new Map(fixture.vectors.map((vector) => [vector.name, vector]));

/** Parse a vector's local wall-clock date-time ("YYYY-MM-DDTHH:MM:SS"). */
function localMs(localDateTime: string): number {
	const match =
		/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(localDateTime);
	if (!match) throw new Error(`Bad local datetime in fixture: ${localDateTime}`);
	const date = new Date(0);
	date.setFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
	date.setHours(Number(match[4]), Number(match[5]), Number(match[6]), 0);
	return +date;
}

/** Format an epoch-ms instant as the local wall-clock date-time of the host TZ. */
function formatLocal(ms: number): string {
	const date = new Date(ms);
	const pad = (value: number, length = 2) => String(value).padStart(length, "0");
	return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const numeric = (card: FsrsCard | ExpectedCard): number[] => [
	card.stability,
	card.difficulty,
	card.elapsed_days,
	card.scheduled_days,
	card.reps,
	card.lapses,
	card.learning_steps,
	card.state,
];

function assertExpectedCard(
	actual: FsrsCard,
	expected: ExpectedCard,
	context: string,
): void {
	assert.equal(actual.dueDay, expected.dueDay, `${context}: dueDay`);
	assert.equal(actual.stability, expected.stability, `${context}: stability`);
	assert.equal(actual.difficulty, expected.difficulty, `${context}: difficulty`);
	assert.equal(actual.elapsed_days, expected.elapsed_days, `${context}: elapsed_days`);
	assert.equal(actual.scheduled_days, expected.scheduled_days, `${context}: scheduled_days`);
	assert.equal(actual.reps, expected.reps, `${context}: reps`);
	assert.equal(actual.lapses, expected.lapses, `${context}: lapses`);
	assert.equal(actual.learning_steps, expected.learning_steps, `${context}: learning_steps`);
	assert.equal(actual.state, expected.state, `${context}: state`);
	assert.equal(
		actual.last_review,
		expected.last_review == null ? null : localMs(expected.last_review),
		`${context}: last_review`,
	);
	// `due` is the local midnight of the logical due day, never a UTC day.
	assert.equal(actual.due, localMidnight(expected.dueDay), `${context}: due = localMidnight(dueDay)`);
	assert.equal(studyDay(actual.due), expected.dueDay, `${context}: studyDay(due)`);
	// Wire shape: exactly the SPEC fields, all JSON-safe, dueDay always emitted.
	assert.deepEqual(Object.keys(actual).sort(), CARD_KEYS, `${context}: field set`);
	assert.deepEqual(JSON.parse(JSON.stringify(actual)), actual, `${context}: JSON-safe`);
	assert.equal(Object.hasOwn(actual, "dueDay"), true, `${context}: dueDay present`);
}

// ---------------------------------------------------------------------------
// Fixed parameters and weights
// ---------------------------------------------------------------------------

test("fixed scheduling parameters and FSRS-6 weights match the shared vectors", () => {
	assert.equal(fixture.schema, 1);
	// 17 curated scenarios + 24 deterministic sweep cases.
	assert.equal(fixture.vectors.length, 41);
	assert.equal(
		fixture.vectors.filter((vector) => vector.name.startsWith("sweep-")).length,
		24,
	);
	assert.equal(new Set(fixture.vectors.map((vector) => vector.name)).size, fixture.vectors.length);
	assert.deepEqual([...FSRS_WEIGHTS], fixture.weights);
	assert.equal(FSRS_WEIGHTS.length, 21);
	assert.equal(FSRS_RETENTION, 0.9);
	assert.deepEqual([...FSRS_LEARNING_STEPS], []);
	assert.deepEqual([...FSRS_RELEARNING_STEPS], []);
	assert.equal(FSRS_DAY_START, 0);
	assert.deepEqual(fixture.fixed, {
		retention: FSRS_RETENTION,
		learningSteps: [...FSRS_LEARNING_STEPS],
		relearningSteps: [...FSRS_RELEARNING_STEPS],
		dayStart: FSRS_DAY_START,
	});
	// Keep the legacy fixture names present: all six scheduler.test.cjs groups
	// have an empty-step adaptation.
	for (const name of ["new", "afterAgain", "review", "reviewSameDay", "reviewOneDay", "relearning"]) {
		assert.ok(vectorsByName.has(name), `missing vector ${name}`);
	}
});

// ---------------------------------------------------------------------------
// Shared vectors (the cross-language contract)
// ---------------------------------------------------------------------------

for (const vector of fixture.vectors) {
	test(`shared vector: ${vector.name}`, () => {
		let card = createFsrsCard(vector.create);
		if (vector.setup.length === 0) {
			assertExpectedCard(card, vector.card, `${vector.name}: initial card`);
			assert.equal(card.state, 0);
			assert.equal(card.last_review, null);
			assert.equal(card.reps, 0);
		}
		for (const step of vector.setup) {
			assert.ok(step.rating >= 1 && step.rating <= 4, `${vector.name}: setup rating`);
			const before = JSON.stringify(card);
			const next = rateFsrs(card, step.rating as FsrsRating, localMs(step.at));
			assert.equal(JSON.stringify(card), before, `${vector.name}: rateFsrs mutated its input`);
			assert.notEqual(next, card);
			card = next;
		}
		assertExpectedCard(card, vector.card, `${vector.name}: base card`);

		const now = localMs(vector.now);
		const before = JSON.stringify(card);
		const frozen = Object.freeze({ ...card });
		const preview = previewFsrs(frozen, now);
		assert.deepEqual(Object.keys(preview), ["1", "2", "3", "4"]);
		assert.notEqual(preview[1], preview[2]);
		assert.notEqual(preview[2], preview[3]);
		assert.notEqual(preview[3], preview[4]);

		for (const rating of RATINGS) {
			const expected = vector.outcomes[ratingKey(rating)];
			assert.ok(expected, `${vector.name}: missing outcome ${rating}`);
			const previewed = preview[rating];
			assertExpectedCard(previewed, expected, `${vector.name}/${rating}: preview`);
			const direct = rateFsrs(frozen, rating, now);
			assertExpectedCard(direct, expected, `${vector.name}/${rating}: rate`);
			assert.deepEqual(direct, previewed, `${vector.name}/${rating}: preview === rate`);
			assert.equal(direct.last_review, now);
			assert.notEqual(direct, frozen);
			// Empty steps always graduate to a whole-day review card.
			assert.equal(direct.state, 2);
			assert.equal(direct.learning_steps, 0);
			assert.ok(direct.scheduled_days >= 1);
		}
		assert.equal(JSON.stringify(card), before, `${vector.name}: preview mutated its input`);
		assert.equal(JSON.stringify(frozen), before);
		assert.deepEqual(JSON.parse(JSON.stringify(preview)), preview, `${vector.name}: preview JSON-safe`);
	});
}

// ---------------------------------------------------------------------------
// Legacy fixtures, adapted to fixed empty steps
// ---------------------------------------------------------------------------

// Copied verbatim from plugins/flashcards/tests/scheduler.test.cjs (default
// learning steps [1, 10] / relearning [10]). Columns: stability, difficulty,
// elapsed_days, scheduled_days, reps, lapses, learning_steps, state.
const LEGACY_FIXTURES: Record<string, number[][]> = {
	new: [
		[0.212, 6.4133, 0, 0, 1, 0, 0, 1],
		[1.2931, 5.11217071, 0, 0, 1, 0, 0, 1],
		[2.3065, 2.11810397, 0, 0, 1, 0, 1, 1],
		[8.2956, 1, 0, 8, 1, 0, 0, 2],
	],
	learning: [
		[0.08335672, 8.80630447, 0, 0, 2, 0, 0, 1],
		[0.14339875, 7.60420977, 0, 0, 2, 0, 0, 1],
		[0.24668919, 6.40211507, 0, 0, 2, 0, 1, 1],
		[0.42437996, 5.20002037, 0, 1, 2, 0, 0, 2],
	],
	review: [
		[1.38863246, 7.02698957, 8, 0, 2, 1, 0, 3],
		[26.70418346, 4.01060897, 8, 27, 2, 0, 0, 2],
		[38.90515015, 1, 8, 39, 2, 0, 0, 2],
		[65.62422648, 1, 8, 66, 2, 0, 0, 2],
	],
	reviewSameDay: [
		[1.18242352, 7.02698957, 0, 0, 2, 1, 0, 3],
		[8.2956, 4.01060897, 0, 8, 2, 0, 0, 2],
		[8.2956, 1, 0, 9, 2, 0, 0, 2],
		[8.2956, 1, 0, 10, 2, 0, 0, 2],
	],
	reviewOneDay: [
		[1.21617837, 7.02698957, 1, 0, 2, 1, 0, 3],
		[11.4165426, 4.01060897, 1, 11, 2, 0, 0, 2],
		[13.48506225, 1, 1, 13, 2, 0, 0, 2],
		[18.01494386, 1, 1, 18, 2, 0, 0, 2],
	],
	relearning: [
		[0.48248377, 9.00802006, 0, 0, 3, 1, 0, 3],
		[0.83001791, 8.01160551, 0, 0, 3, 1, 0, 3],
		[1.42788168, 7.01519095, 0, 1, 3, 1, 0, 2],
		[2.45638806, 6.01877639, 0, 2, 3, 1, 0, 2],
	],
};

// The same six scenarios re-evaluated by the reference scheduler with
// retention=0.9, learningSteps=[], relearningSteps=[], dayStart=0, and locked
// by the shared vectors. Columns are identical. `learning` becomes
// `afterAgain` and `relearning` becomes `relearning` (both graduate straight to
// state 2 because there are no sub-day steps).
const EMPTY_STEP_FIXTURES: Record<string, number[][]> = {
	new: [
		[0.212, 6.4133, 0, 1, 1, 0, 0, 2],
		[1.2931, 5.11217071, 0, 1, 1, 0, 0, 2],
		[2.3065, 2.11810397, 0, 2, 1, 0, 0, 2],
		[8.2956, 1, 0, 8, 1, 0, 0, 2],
	],
	afterAgain: [
		[0.06862175, 8.80630447, 0, 1, 2, 1, 0, 2],
		[0.212, 7.60420977, 0, 1, 2, 0, 0, 2],
		[0.212, 6.40211507, 0, 2, 2, 0, 0, 2],
		[0.212, 5.20002037, 0, 3, 2, 0, 0, 2],
	],
	review: [
		[1.38863246, 7.02698957, 8, 1, 2, 1, 0, 2],
		[26.70418346, 4.01060897, 8, 27, 2, 0, 0, 2],
		[38.90515015, 1, 8, 39, 2, 0, 0, 2],
		[65.62422648, 1, 8, 66, 2, 0, 0, 2],
	],
	reviewSameDay: [
		[1.18242352, 7.02698957, 0, 1, 2, 1, 0, 2],
		[8.2956, 4.01060897, 0, 8, 2, 0, 0, 2],
		[8.2956, 1, 0, 9, 2, 0, 0, 2],
		[8.2956, 1, 0, 10, 2, 0, 0, 2],
	],
	reviewOneDay: [
		[1.21617837, 7.02698957, 1, 1, 2, 1, 0, 2],
		[11.4165426, 4.01060897, 1, 11, 2, 0, 0, 2],
		[13.48506225, 1, 1, 13, 2, 0, 0, 2],
		[18.01494386, 1, 1, 18, 2, 0, 0, 2],
	],
	relearning: [
		[0.33854864, 9.00802006, 0, 1, 3, 2, 0, 2],
		[1.38863246, 8.01160551, 0, 1, 3, 1, 0, 2],
		[1.38863246, 7.01519095, 0, 2, 3, 1, 0, 2],
		[1.38863246, 6.01877639, 0, 3, 3, 1, 0, 2],
	],
};

test("empty-step adaptation of the legacy FSRS-6 fixtures keeps their field precision", () => {
	for (const [name, rows] of Object.entries(EMPTY_STEP_FIXTURES)) {
		const vector = vectorsByName.get(name);
		assert.ok(vector, `missing vector ${name}`);
		for (const rating of RATINGS) {
			const outcome: ExpectedCard = vector.outcomes[ratingKey(rating)];
			assert.deepEqual(numeric(outcome), rows[rating - 1]!, `${name}/${rating}`);
		}
	}

	// The review family (review / reviewSameDay / reviewOneDay) keeps the legacy
	// stability, difficulty, elapsed_days, reps and lapses unchanged: empty
	// steps only change how the Again/lapse outcome graduates.
	for (const name of ["review", "reviewSameDay", "reviewOneDay"] as const) {
		for (const rating of RATINGS) {
			const legacy = LEGACY_FIXTURES[name]![rating - 1]!;
			const adapted = vectorsByName.get(name)!.outcomes[ratingKey(rating)];
			const columns = numeric(adapted);
			assert.deepEqual(
				[columns[0], columns[1], columns[2], columns[4], columns[5]],
				[legacy[0], legacy[1], legacy[2], legacy[4], legacy[5]],
				`${name}/${rating}: unchanged legacy columns`,
			);
			// Legacy new-card stability/difficulty also carry over verbatim.
			if (name === "review") {
				// (the base card is the legacy new Easy outcome)
				const base = vectorsByName.get("new")!.outcomes["4"];
				assert.deepEqual([base.stability, base.difficulty], [8.2956, 1]);
			}
		}
	}
	// New-card columns other than scheduled_days/learning_steps/state are
	// legacy-exact; the whole-day empty-step schedule is 1/1/2/8.
	for (const rating of RATINGS) {
		const legacy = LEGACY_FIXTURES.new![rating - 1]!;
		const adapted = numeric(vectorsByName.get("new")!.outcomes[ratingKey(rating)]);
		assert.deepEqual(
			[adapted[0], adapted[1], adapted[2], adapted[4], adapted[5]],
			[legacy[0], legacy[1], legacy[2], legacy[4], legacy[5]],
			`new/${rating}: unchanged legacy columns`,
		);
	}
	assert.deepEqual(
		RATINGS.map((rating) => vectorsByName.get("new")!.outcomes[ratingKey(rating)].dueDay),
		["2026-01-02", "2026-01-02", "2026-01-03", "2026-01-09"],
	);
	assert.deepEqual(
		RATINGS.map((rating) => vectorsByName.get("new")!.outcomes[ratingKey(rating)].scheduled_days),
		[1, 1, 2, 8],
	);

	// `learning` and `relearning` used sub-day states (1/3) in the legacy
	// fixtures. With empty steps those states no longer exist, so they are
	// replaced by afterAgain/relearning, evaluated in full above.
	assert.ok(vectorsByName.get("afterAgain")!.card.state === 2);
	assert.ok(vectorsByName.get("relearning")!.card.state === 2);
});

// ---------------------------------------------------------------------------
// Cross-check against the reference scheduler (empty-step settings)
// ---------------------------------------------------------------------------

interface ReferenceScheduler {
	createSchedule(now?: number): Record<string, unknown>;
	rate(
		schedule: Record<string, unknown>,
		rating: number,
		now?: number,
		settings?: Record<string, unknown>,
	): Record<string, unknown>;
	preview(
		schedule: Record<string, unknown>,
		now?: number,
		settings?: Record<string, unknown>,
	): Record<string, FsrsCard>;
}

const require = createRequire(import.meta.url);
const reference = require(
	"../plugins/flashcards/src/scheduler.cjs",
) as ReferenceScheduler;
const FIXED_SETTINGS = {
	retention: 0.9,
	learningSteps: [],
	relearningSteps: [],
	dayStart: 0,
};

test("outputs match the bundled reference scheduler called with the fixed empty-step settings", () => {
	for (const vector of fixture.vectors) {
		// The reference scheduler starts new cards with due=now; the review core
		// starts them at local midnight of the queue day. Everything else is equal.
		let referenceCard: Record<string, unknown> = {
			...reference.createSchedule(localMs("2026-01-01T12:00:00")),
			due: localMidnight(vector.create),
			dueDay: vector.create,
		};
		let ourCard = createFsrsCard(vector.create);
		assert.deepEqual(ourCard, referenceCard, `${vector.name}: initial card`);

		for (const step of vector.setup) {
			const at = localMs(step.at);
			referenceCard = reference.rate(referenceCard, step.rating, at, FIXED_SETTINGS);
			ourCard = rateFsrs(ourCard, step.rating as FsrsRating, at);
			assert.deepEqual(ourCard, referenceCard, `${vector.name}: after setup ${step.rating}@${step.at}`);
		}

		const now = localMs(vector.now);
		const referencePreview = reference.preview(referenceCard, now, FIXED_SETTINGS);
		const ourPreview = previewFsrs(ourCard, now);
		for (const rating of RATINGS) {
			assert.deepEqual(ourPreview[rating], referencePreview[String(rating)], `${vector.name}: preview ${rating}`);
			assert.deepEqual(rateFsrs(ourCard, rating, now), referencePreview[String(rating)], `${vector.name}: rate ${rating}`);
		}
	}
});

// ---------------------------------------------------------------------------
// Direct behavioural tests
// ---------------------------------------------------------------------------

test("createFsrsCard returns the SPEC initial new card", () => {
	const create = "2026-01-01";
	const card = createFsrsCard(create);
	assert.deepEqual(card, {
		due: localMidnight(create),
		stability: 0,
		difficulty: 0,
		elapsed_days: 0,
		scheduled_days: 0,
		reps: 0,
		lapses: 0,
		learning_steps: 0,
		state: 0,
		last_review: null,
		dueDay: create,
	});
	assert.equal(card.due, +new Date(2026, 0, 1, 0, 0, 0, 0));
	assert.equal(studyDay(card.due), create);
	// nowMs is optional and does not change the initial card.
	assert.deepEqual(createFsrsCard(create, Date.now()), card);
	assert.deepEqual(createFsrsCard(create, localMs("2030-05-06T07:08:09")), card);
	assert.deepEqual(createFsrsCard(create, 0), card);
	// JSON-safe wire shape.
	assert.deepEqual(JSON.parse(JSON.stringify(card)), card);
	assert.match(JSON.stringify(card), /"dueDay":"2026-01-01"/);
	assert.doesNotMatch(JSON.stringify(card), /undefined/);
});

test("a new card is scheduled 1/1/2/8 whole days for Again/Hard/Good/Easy", () => {
	const now = localMs("2026-01-01T12:00:00");
	const card = createFsrsCard("2026-01-01");
	const preview = previewFsrs(card, now);
	assert.deepEqual(
		RATINGS.map((rating) => preview[rating].dueDay),
		["2026-01-02", "2026-01-02", "2026-01-03", "2026-01-09"],
	);
	assert.deepEqual(
		RATINGS.map((rating) => preview[rating].scheduled_days),
		[1, 1, 2, 8],
	);
	for (const rating of RATINGS) {
		const outcome = preview[rating];
		assert.equal(outcome.state, 2);
		assert.equal(outcome.learning_steps, 0);
		assert.equal(outcome.reps, 1);
		assert.equal(outcome.lapses, 0);
		assert.equal(outcome.elapsed_days, 0);
		assert.equal(outcome.last_review, now);
		assert.equal(outcome.due, localMidnight(outcome.dueDay!));
		assert.equal(outcome.dueDay, addDays("2026-01-01", outcome.scheduled_days));
		assert.deepEqual(outcome, rateFsrs(card, rating, now));
		// A new card read at any hour of the same local day schedules identically
		// (only last_review, the grading instant itself, differs).
		const early = rateFsrs(card, rating, localMs("2026-01-01T00:00:01"));
		const late = rateFsrs(card, rating, localMs("2026-01-01T23:59:59"));
		assert.equal(early.last_review, localMs("2026-01-01T00:00:01"));
		assert.equal(late.last_review, localMs("2026-01-01T23:59:59"));
		assert.deepEqual({ ...early, last_review: null }, { ...late, last_review: null });
	}
});

test("new-card and review due days cross month ends, leap years and year boundaries", () => {
	const cases: { create: string; dueDays: string[] }[] = [
		{ create: "2026-01-31", dueDays: ["2026-02-01", "2026-02-01", "2026-02-02", "2026-02-08"] },
		{ create: "2024-02-28", dueDays: ["2024-02-29", "2024-02-29", "2024-03-01", "2024-03-07"] },
		{ create: "2023-02-28", dueDays: ["2023-03-01", "2023-03-01", "2023-03-02", "2023-03-08"] },
		{ create: "2024-02-29", dueDays: ["2024-03-01", "2024-03-01", "2024-03-02", "2024-03-08"] },
		{ create: "2026-12-28", dueDays: ["2026-12-29", "2026-12-29", "2026-12-30", "2027-01-05"] },
		{ create: "2026-12-31", dueDays: ["2027-01-01", "2027-01-01", "2027-01-02", "2027-01-08"] },
	];
	for (const { create, dueDays } of cases) {
		const preview = previewFsrs(createFsrsCard(create), localMs(`${create}T12:00:00`));
		assert.deepEqual(
			RATINGS.map((rating) => preview[rating].dueDay),
			dueDays,
			`new card created ${create}`,
		);
		assert.deepEqual(
			RATINGS.map((rating) => preview[rating].scheduled_days),
			[1, 1, 2, 8],
			`new card created ${create}`,
		);
		for (const rating of RATINGS) {
			assert.equal(preview[rating].due, localMidnight(preview[rating].dueDay!));
			assert.equal(studyDay(preview[rating].due), preview[rating].dueDay);
		}
	}
});

test("multi-round reviews accumulate reps/lapses and move dueDay across the calendar", () => {
	const steps: { rating: FsrsRating; at: string }[] = [
		{ rating: 3, at: "2026-01-01T20:00:00" },
		{ rating: 3, at: "2026-01-03T12:00:00" },
		{ rating: 2, at: "2026-01-14T12:00:00" },
		{ rating: 4, at: "2026-02-15T12:00:00" },
		{ rating: 1, at: "2026-07-11T12:00:00" },
		{ rating: 3, at: "2026-07-15T12:00:00" },
	];
	// [stability, difficulty, elapsed_days, scheduled_days, reps, lapses, learning_steps, state]
	const expected = [
		{ dueDay: "2026-01-03", columns: [2.3065, 2.11810397, 0, 2, 1, 0, 0, 2] },
		{ dueDay: "2026-01-14", columns: [10.96433194, 2.11121424, 2, 11, 2, 0, 0, 2] },
		{ dueDay: "2026-02-15", columns: [32.20330398, 4.74828477, 11, 32, 3, 0, 0, 2] },
		{ dueDay: "2026-07-11", columns: [145.60759844, 2.97863464, 32, 146, 4, 0, 0, 2] },
		{ dueDay: "2026-07-15", columns: [4.43627113, 7.67735332, 146, 4, 5, 1, 0, 2] },
		{ dueDay: "2026-07-25", columns: [10.18528366, 7.66490434, 4, 10, 6, 1, 0, 2] },
	];
	let card = createFsrsCard("2026-01-01");
	for (let index = 0; index < steps.length; index++) {
		const step = steps[index]!;
		const at = localMs(step.at);
		card = rateFsrs(card, step.rating, at);
		const want = expected[index]!;
		assert.deepEqual(numeric(card), want.columns, `step ${index + 1}`);
		assert.equal(card.dueDay, want.dueDay, `step ${index + 1} dueDay`);
		assert.equal(card.due, localMidnight(want.dueDay), `step ${index + 1} due`);
		assert.equal(card.last_review, at, `step ${index + 1} last_review`);
		assert.equal(card.reps, index + 1, `step ${index + 1} reps`);
		assert.deepEqual(JSON.parse(JSON.stringify(card)), card);
	}
	// Preview two days late: elapsed_days counts from last_review, not dueDay.
	const late = localMs("2026-07-27T09:15:00");
	const latePreview = previewFsrs(card, late);
	const lateExpected = [
		{ dueDay: "2026-07-28", columns: [1.3952571, 9.21769831, 12, 1, 7, 2, 0, 2] },
		{ dueDay: "2026-08-15", columns: [18.57280942, 8.43508306, 12, 19, 7, 1, 0, 2] },
		{ dueDay: "2026-08-20", columns: [24.13195104, 7.6524678, 12, 24, 7, 1, 0, 2] },
		{ dueDay: "2026-09-01", columns: [36.30599699, 6.86985255, 12, 36, 7, 1, 0, 2] },
	];
	for (const rating of RATINGS) {
		const want = lateExpected[rating - 1]!;
		assert.deepEqual(numeric(latePreview[rating]), want.columns, `late preview ${rating}`);
		assert.equal(latePreview[rating].dueDay, want.dueDay, `late preview ${rating} dueDay`);
		assert.equal(latePreview[rating].last_review, late);
	}
});

test("local date helpers use local civil days and pure calendar arithmetic", () => {
	assert.equal(localMidnight("2026-01-01"), +new Date(2026, 0, 1, 0, 0, 0, 0));
	assert.equal(studyDay(localMidnight("2026-01-01")), "2026-01-01");
	assert.equal(studyDay(localMidnight("2026-01-01") - 1), "2025-12-31");
	assert.equal(studyDay(localMidnight("2026-01-01") + 1), "2026-01-01");
	assert.equal(studyDay(localMidnight("2024-02-29")), "2024-02-29");
	assert.equal(studyDay(localMidnight("2027-01-01") - 1), "2026-12-31");

	assert.equal(addDays("2026-01-01", 0), "2026-01-01");
	assert.equal(addDays("2026-01-01", 1), "2026-01-02");
	assert.equal(addDays("2026-01-01", -1), "2025-12-31");
	assert.equal(addDays("2024-02-28", 1), "2024-02-29");
	assert.equal(addDays("2024-02-28", 2), "2024-03-01");
	assert.equal(addDays("2023-02-28", 1), "2023-03-01");
	assert.equal(addDays("2024-02-29", 1), "2024-03-01");
	assert.equal(addDays("2026-01-31", 1), "2026-02-01");
	assert.equal(addDays("2026-12-31", 1), "2027-01-01");
	assert.equal(addDays("2026-01-01", 365), "2027-01-01");
	assert.equal(addDays("2024-01-01", 366), "2025-01-01");
	assert.equal(addDays("2023-01-01", 365), "2024-01-01");
	assert.equal(addDays("2026-03-01", -1), "2026-02-28");

	for (const date of [
		"2024-02-28",
		"2024-02-29",
		"2024-12-31",
		"2026-12-31",
		"2027-01-01",
		"2026-03-08",
		"2026-11-01",
	]) {
		const next = addDays(date, 1);
		assert.equal(addDays(next, -1), date, `round trip ${date}`);
		assert.equal(studyDay(localMidnight(next)), next);
		// The last millisecond of `date` is still `date`, the first of `next` is `next`;
		// using the next local midnight keeps this true across DST days too.
		assert.equal(studyDay(localMidnight(next) - 1), date, `end of ${date}`);
		assert.equal(studyDay(localMidnight(next)), next);
	}
	// Local midnight of a DST-transition day still round-trips as a civil date.
	for (const date of ["2026-03-08", "2026-11-01"]) {
		assert.equal(studyDay(localMidnight(date)), date);
	}
});

test("isFsrsDue compares the logical dueDay, falling back to studyDay(due)", () => {
	const card = rateFsrs(
		createFsrsCard("2026-01-01"),
		4,
		localMs("2026-01-01T12:00:00"),
	);
	assert.equal(card.dueDay, "2026-01-09");
	assert.equal(isFsrsDue(card, "2026-01-08"), false);
	assert.equal(isFsrsDue(card, "2026-01-09"), true);
	assert.equal(isFsrsDue(card, "2026-01-10"), true);
	assert.equal(isFsrsDue(card, "2026-02-01"), true);

	// dueDay wins even when the stored epoch is stale (e.g. a timezone change).
	const staleEpoch = { ...card, due: localMidnight("2025-01-01") };
	assert.equal(isFsrsDue(staleEpoch, "2026-01-08"), false);
	assert.equal(isFsrsDue(staleEpoch, "2026-01-09"), true);

	// Cards without dueDay fall back to studyDay(card.due).
	const withoutDueDay: FsrsCard = { ...card };
	delete withoutDueDay.dueDay;
	assert.equal(isFsrsDue(withoutDueDay, "2026-01-08"), false);
	assert.equal(isFsrsDue(withoutDueDay, "2026-01-09"), true);
	assert.equal(isFsrsDue(withoutDueDay, "2026-01-10"), true);
	const fallbackEpoch = { ...withoutDueDay, due: localMidnight("2026-01-15") };
	assert.equal(isFsrsDue(fallbackEpoch, "2026-01-14"), false);
	assert.equal(isFsrsDue(fallbackEpoch, "2026-01-15"), true);
	// The fallback uses the local civil day, not the raw epoch cutoff.
	const noonDue = { ...withoutDueDay, due: localMidnight("2026-01-15") + 12 * 3600000 };
	assert.equal(isFsrsDue(noonDue, "2026-01-15"), true);

	// Fresh new cards are due on their queue day.
	const fresh = createFsrsCard("2026-01-10");
	assert.equal(isFsrsDue(fresh, "2026-01-09"), false);
	assert.equal(isFsrsDue(fresh, "2026-01-10"), true);

	// Year boundary.
	const nextYear = createFsrsCard("2027-01-05");
	assert.equal(isFsrsDue(nextYear, "2026-12-31"), false);
	assert.equal(isFsrsDue(nextYear, "2027-01-04"), false);
	assert.equal(isFsrsDue(nextYear, "2027-01-05"), true);
});

test("rateFsrs and previewFsrs are pure: no mutation, fresh objects, JSON-safe frozen input", () => {
	const base = Object.freeze(createFsrsCard("2026-01-01"));
	const now = localMs("2026-01-01T12:00:00");
	const snapshot = JSON.stringify(base);
	const preview: FsrsPreview = previewFsrs(base, now);
	for (const rating of RATINGS) {
		const outcome = preview[rating];
		assert.notEqual(outcome, base);
		assert.equal(JSON.stringify(base), snapshot);
		assert.deepEqual(Object.keys(outcome).sort(), CARD_KEYS);
		assert.equal(Object.hasOwn(outcome, "dueDay"), true);
		assert.deepEqual(JSON.parse(JSON.stringify(outcome)), outcome);
		// Every numeric field is a finite JSON number; integer counters stay integer.
		for (const key of ["due", "stability", "difficulty", "elapsed_days", "scheduled_days", "reps", "lapses", "learning_steps", "state", "last_review"] as const) {
			assert.equal(typeof outcome[key], "number", `${rating}: ${key} type`);
			assert.equal(Number.isFinite(outcome[key]), true, `${rating}: ${key} finite`);
		}
		assert.equal(Number.isInteger(outcome.elapsed_days), true);
		assert.equal(Number.isInteger(outcome.scheduled_days), true);
		assert.equal(Number.isInteger(outcome.reps), true);
		assert.equal(Number.isInteger(outcome.lapses), true);
		assert.equal(Number.isInteger(outcome.learning_steps), true);
		assert.equal(Number.isInteger(outcome.state), true);
	}
	// Grading a frozen card returns a new, unfrozen object and leaves the input alone.
	const graded = rateFsrs(base, 3, now);
	assert.notEqual(graded, base);
	assert.equal(JSON.stringify(base), snapshot);
	assert.equal(base.reps, 0);
	assert.equal(base.state, 0);
	assert.equal(graded.reps, 1);
	// Mutating one outcome never leaks into another or into the input.
	preview[1].stability = 999;
	assert.notEqual(preview[2].stability, 999);
	assert.equal(base.stability, 0);
	// JSON round-trip of a graded card is byte-stable.
	const serialized = JSON.stringify(graded);
	assert.deepEqual(JSON.parse(serialized), graded);
	assert.equal(JSON.stringify(JSON.parse(serialized)), serialized);
});

test("invalid ratings, states, timestamps and dates fail explicitly", () => {
	const card = createFsrsCard("2026-01-01");
	const now = localMs("2026-01-01T12:00:00");

	for (const rating of [0, 5, 1.5, "3", NaN, undefined]) {
		assert.throws(
			() => rateFsrs(card, rating as unknown as FsrsRating, now),
			/rating/,
			`rating ${String(rating)}`,
		);
	}
	for (const badNow of [NaN, Infinity, -Infinity, 1e20, "now"]) {
		assert.throws(
			() => rateFsrs(card, 3, badNow as unknown as number),
			/timestamp/,
			`now ${String(badNow)}`,
		);
		assert.throws(
			() => previewFsrs(card, badNow as unknown as number),
			/timestamp/,
			`preview now ${String(badNow)}`,
		);
		assert.throws(() => studyDay(badNow as unknown as number), /timestamp/);
	}
	for (const state of [-1, 4, 1.5, "2"]) {
		assert.throws(
			() => rateFsrs({ ...card, state: state as unknown as FsrsCard["state"] }, 3, now),
			/state/,
			`state ${String(state)}`,
		);
	}
	assert.throws(
		() => rateFsrs(null as unknown as FsrsCard, 3, now),
		/state/,
	);

	for (const badDate of [
		"2026-02-30",
		"2023-02-29",
		"2026-13-01",
		"2026-00-10",
		"2026-01-00",
		"2026-01-32",
		"2026-1-1",
		"2026-01-01T00:00:00",
		" 2026-01-01",
		"not-a-date",
		"",
	]) {
		assert.throws(() => createFsrsCard(badDate), /date/, `create ${JSON.stringify(badDate)}`);
		assert.throws(() => localMidnight(badDate), /date/, `localMidnight ${JSON.stringify(badDate)}`);
		assert.throws(() => addDays(badDate, 1), /date/, `addDays ${JSON.stringify(badDate)}`);
		assert.throws(() => isFsrsDue(card, badDate), /date/, `isFsrsDue today ${JSON.stringify(badDate)}`);
	}
	assert.throws(() => isFsrsDue({ ...card, dueDay: "2026-02-30" }, "2026-03-01"), /date/);
	for (const badDays of [1.5, NaN, Infinity, "1"]) {
		assert.throws(
			() => addDays("2026-01-01", badDays as unknown as number),
			/integer/,
			`days ${String(badDays)}`,
		);
	}
	// Out-of-range civil-date arithmetic fails instead of rolling the year.
	assert.throws(() => addDays("9999-12-31", 1), /outside/);
	assert.throws(() => addDays("0000-01-01", -1), /outside/);
});

// ---------------------------------------------------------------------------
// Timezone independence of the shared vectors
// ---------------------------------------------------------------------------

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function runTimezoneProbe(tz: string): string {
	const fsrsUrl = new URL("../src/review/fsrs.ts", import.meta.url).href;
	const script = [
		'import assert from "node:assert/strict";',
		'import fs from "node:fs";',
		`import * as fsrs from ${JSON.stringify(fsrsUrl)};`,
		// fs.readFileSync treats a string as a path, not a URL: pass the OS path.
		`const fixture = JSON.parse(fs.readFileSync(${JSON.stringify(fileURLToPath(fixtureUrl))}, "utf8"));`,
		"const pad = (v, n = 2) => String(v).padStart(n, '0');",
		"function localMs(text) {",
		"  const m = /^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})$/.exec(text);",
		'  if (!m) throw new Error("bad local datetime " + text);',
		"  const d = new Date(0); d.setFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));",
		"  d.setHours(Number(m[4]), Number(m[5]), Number(m[6]), 0); return +d;",
		"}",
		"function formatLocal(ms) {",
		"  const d = new Date(ms);",
		"  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;",
		"}",
		"function check(actual, expected, label) {",
		'  assert.equal(actual.dueDay, expected.dueDay, label + " dueDay");',
		'  assert.equal(actual.stability, expected.stability, label + " stability");',
		'  assert.equal(actual.difficulty, expected.difficulty, label + " difficulty");',
		'  assert.equal(actual.elapsed_days, expected.elapsed_days, label + " elapsed_days");',
		'  assert.equal(actual.scheduled_days, expected.scheduled_days, label + " scheduled_days");',
		'  assert.equal(actual.reps, expected.reps, label + " reps");',
		'  assert.equal(actual.lapses, expected.lapses, label + " lapses");',
		'  assert.equal(actual.learning_steps, expected.learning_steps, label + " learning_steps");',
		'  assert.equal(actual.state, expected.state, label + " state");',
		'  assert.equal(actual.due, fsrs.localMidnight(expected.dueDay), label + " due");',
		'  assert.equal(fsrs.studyDay(actual.due), expected.dueDay, label + " studyDay(due)");',
		'  assert.equal(actual.last_review === null ? null : formatLocal(actual.last_review), expected.last_review, label + " last_review");',
		"}",
		"for (const vector of fixture.vectors) {",
		"  let card = fsrs.createFsrsCard(vector.create);",
		"  const initial = JSON.stringify(card);",
		"  for (const step of vector.setup) {",
		"    card = fsrs.rateFsrs(card, step.rating, localMs(step.at));",
		'    assert.notEqual(JSON.stringify(card), initial, vector.name + " setup must change the card");',
		"  }",
		'  check(card, vector.card, vector.name + " base");',
		"  const snapshot = JSON.stringify(card);",
		"  const now = localMs(vector.now);",
		"  const preview = fsrs.previewFsrs(card, now);",
		"  for (const rating of [1, 2, 3, 4]) {",
		"    const expected = vector.outcomes[String(rating)];",
		'    check(preview[rating], expected, vector.name + "/" + rating);',
		"    assert.deepEqual(fsrs.rateFsrs(card, rating, now), preview[rating]);",
		"  }",
		'  assert.equal(JSON.stringify(card), snapshot, vector.name + " mutated");',
		"}",
		'assert.equal(fsrs.studyDay(fsrs.localMidnight("2026-03-08") - 1), "2026-03-07");',
		'assert.equal(fsrs.studyDay(fsrs.localMidnight("2026-11-01") - 1), "2026-10-31");',
		'assert.equal(fsrs.studyDay(fsrs.localMidnight("2026-11-01") + 86400000 - 1), "2026-11-01");',
		'console.log("ok offset=" + new Date(2026, 0, 1).getTimezoneOffset());',
	].join("\n");
	return execFileSync(
		process.execPath,
		["--import", "tsx", "--input-type=module", "-e", script],
		{ cwd: repoRoot, env: { ...process.env, TZ: tz }, encoding: "utf8" },
	).trim();
}

test("shared vectors hold under UTC and America/New_York (no fixed UTC timezone)", () => {
	// The probe proves the TZ override took effect (Jan 1 2026 is EST, UTC-5).
	assert.equal(runTimezoneProbe("UTC"), "ok offset=0");
	assert.equal(runTimezoneProbe("America/New_York"), "ok offset=300");
	assert.equal(runTimezoneProbe("Asia/Shanghai"), "ok offset=-480");
});
