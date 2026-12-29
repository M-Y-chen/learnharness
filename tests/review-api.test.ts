/**
 * Review API + POST /api/chats study resolution (SPEC §5.1, §6.1) through the
 * REAL route handlers against an isolated LH_DATA_DIR: state/settings/items/
 * sessions/rate/export.ics, ChatRecord.study freezing, review session reuse,
 * answer counting from the saved chat and duplicate-rating refusal.
 * All app-module imports are dynamic AFTER the data-dir seam is set.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-review-api-"));
process.env.LH_DATA_DIR = TMP;

const { POST: postChats } = await import("../app/api/chats/route.ts");
const { GET: getState } = await import("../app/api/review/state/route.ts");
const { PUT: putSettings } = await import("../app/api/review/settings/route.ts");
const { POST: postItem } = await import("../app/api/review/items/route.ts");
const { PATCH: patchItem, DELETE: deleteItem } = await import("../app/api/review/items/[id]/route.ts");
const { POST: postRate } = await import("../app/api/review/items/[id]/rate/route.ts");
const { POST: postSession, GET: getSession } = await import("../app/api/review/sessions/route.ts");
const { GET: getIcs } = await import("../app/api/review/export.ics/route.ts");
const { GET: getChatRoute } = await import("../app/api/chats/[id]/route.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { readReviewStateStrict } = await import("../src/store/review.ts");

after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

// ── seed the knowledge graph ledger (desktop sources) ───────────────────────
const SEEDED_AT = new Date().toISOString();
const graphDir = path.join(TMP, "graph");
fs.mkdirSync(graphDir, { recursive: true });
const nodes = [1, 2, 3].map(n => ({
	id: `n_${n}`,
	name: `Point ${n}`,
	statement: `Statement for point ${n}.`,
	aliases: [],
	createdAt: SEEDED_AT,
	provenance: [{ chatId: "chat_seed", messageId: `m_${n}` }],
}));
fs.writeFileSync(path.join(graphDir, "nodes.jsonl"), `${nodes.map(n => JSON.stringify(n)).join("\n")}\n`);

function req(method: string, url: string, body?: unknown): Request {
	const init: RequestInit = { method };
	if (body !== undefined) {
		init.headers = { "content-type": "application/json" };
		init.body = typeof body === "string" ? body : JSON.stringify(body);
	}
	return new Request(`http://localhost${url}`, init);
}

async function call(response: Response | Promise<Response>): Promise<{ status: number; body: any }> {
	const res = await response;
	const text = await res.text();
	let body: unknown = null;
	try { body = text ? JSON.parse(text) : null; } catch { body = text; }
	return { status: res.status, body };
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const today = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

describe("review API routes + chat study resolution", () => {
	let teachChatId = "";
	let practiceChatId = "";
	let reviewChatId = "";
	let itemDueDay = "";

	it("GET state reconciles the seeded graph: 3 stock items, sources listed, today local", async () => {
		const { status, body } = await call(getState());
		assert.equal(status, 200);
		assert.equal(body.today, today);
		assert.equal(body.items.length, 3);
		assert.equal(body.counts.new, 3);
		assert.equal(body.counts.unenrolled, 0);
		assert.equal(body.reconcileInitialized, true);
		assert.equal(body.changed, true);
		assert.deepEqual(body.settings, {
			schemaVersion: 1,
			quiz: { difficulty: "adaptive", probeCount: 3, checkCount: 1, perPointCount: 2, practiceCount: 5 },
			review: { autoEnroll: true, reminderEnabled: true, reminderTime: "20:00", dailyNewLimit: 20 },
			overrides: {},
		});
		assert.deepEqual(body.sources.map((s: any) => [s.id, s.title, s.enrolled]), [
			["desktop:graph:n_1", "Point 1", true],
			["desktop:graph:n_2", "Point 2", true],
			["desktop:graph:n_3", "Point 3", true],
		]);
		assert.ok(body.items.every((i: any) => i.origin === "desktop" && i.sourceSessionId === "chat_seed"));
		itemDueDay = body.items.find((i: any) => i.id === "desktop:graph:n_1").fsrs.dueDay;
		// Second GET: no further writes.
		const second = await call(getState());
		assert.equal(second.body.changed, false);

		// A later link-append line (restated name/statement + new provenance) must
		// NOT rewrite the enrolled item: review titles/content follow the derived
		// graph's FIRST line (name never changes; provenance[0] stays chat_seed).
		const before = second.body.items.find((i: any) => i.id === "desktop:graph:n_1");
		fs.appendFileSync(path.join(graphDir, "nodes.jsonl"), `${JSON.stringify({
			id: "n_1", name: "Point 1 (restated)", statement: "Restated statement for point 1.",
			aliases: [], createdAt: SEEDED_AT, provenance: [{ chatId: "chat_later", messageId: "m_later" }],
		})}\n`);
		const afterAppend = await call(getState());
		const afterItem = afterAppend.body.items.find((i: any) => i.id === "desktop:graph:n_1");
		assert.equal(afterAppend.body.changed, false, "link-append is not a source update");
		assert.equal(afterAppend.body.sources[0].title, "Point 1");
		assert.equal(afterAppend.body.sources[0].content, "Statement for point 1.");
		assert.deepEqual(afterItem, before, "item title/content/sourceSessionId/updatedAt unchanged after link-append");
		assert.equal(afterItem.sourceSessionId, "chat_seed");
	});

	it("PUT settings validates, persists savedAt, returns normalized settings", async () => {
		const { status, body } = await call(putSettings(req("PUT", "/api/review/settings", {
			settings: {
				quiz: { difficulty: "challenge", probeCount: 4, checkCount: 2, perPointCount: 3, practiceCount: 6 },
				review: { dailyNewLimit: 10 },
				overrides: { "desktop:graph:n_1": { questionCount: 6, difficulty: "basic" }, "bogus": { questionCount: 3 }, "desktop:graph:n_2": { questionCount: 99 } },
			},
		})));
		assert.equal(status, 200);
		assert.equal(body.today, today);
		assert.ok(body.settingsSavedAt > 0);
		assert.deepEqual(body.settings.quiz, { difficulty: "challenge", probeCount: 4, checkCount: 2, perPointCount: 3, practiceCount: 6 });
		assert.deepEqual(body.settings.review, { autoEnroll: true, reminderEnabled: true, reminderTime: "20:00", dailyNewLimit: 10 });
		assert.deepEqual(body.settings.overrides, { "desktop:graph:n_1": { questionCount: 6, difficulty: "basic" } });
		const saved = readReviewStateStrict({ stateFile: path.join(TMP, "review", "state.json") });
		assert.equal(saved.settingsSavedAt, body.settingsSavedAt);
		assert.deepEqual(saved.settings, body.settings);
		// Invalid body / invalid values fall back to defaults.
		const bad = await call(putSettings(req("PUT", "/api/review/settings", "{not json")));
		assert.equal(bad.status, 400);
		assert.equal(bad.body.code, "invalid_body");
		const fallback = await call(putSettings(req("PUT", "/api/review/settings", { quiz: { probeCount: 50 }, review: { reminderTime: "99:99" } })));
		assert.equal(fallback.status, 200);
		assert.equal(fallback.body.settings.quiz.probeCount, 3, "invalid → default (not current)");
		assert.equal(fallback.body.settings.review.reminderTime, "20:00");
		assert.equal(fallback.body.settings.quiz.perPointCount, 3, "unspecified fields keep current values");
		assert.equal(fallback.body.settings.quiz.difficulty, "challenge", "unspecified difficulty keeps the current value");
		// A present-but-invalid difficulty falls back to the default (adaptive), not the current value.
		const invalidDifficulty = await call(putSettings(req("PUT", "/api/review/settings", { quiz: { difficulty: "nope" } })));
		assert.equal(invalidDifficulty.body.settings.quiz.difficulty, "adaptive");
		await call(putSettings(req("PUT", "/api/review/settings", { quiz: { difficulty: "challenge", probeCount: 3 } })));
	});

	it("POST /api/chats teach: freezes a learn StudyConfig from global settings + studyOverrides", async () => {
		const res = await call(postChats(req("POST", "/api/chats", { title: "Learn session", kind: "teach" })));
		assert.equal(res.status, 200);
		teachChatId = res.body.id;
		const chat = chatStore.getChat(teachChatId)!;
		assert.deepEqual(chat.study, { schemaVersion: 1, kind: "learn", difficulty: "challenge", probeCount: 3, checkCount: 2, points: [] });

		const overridden = await call(postChats(req("POST", "/api/chats", {
			title: "Learn overridden", studyOverrides: { probeCount: 7, checkCount: 1, difficulty: "standard", perPointCount: 9, practiceCount: 3 },
		})));
		assert.equal(overridden.status, 200);
		const chat2 = chatStore.getChat(overridden.body.id)!;
		assert.deepEqual(chat2.study, { schemaVersion: 1, kind: "learn", difficulty: "standard", probeCount: 7, checkCount: 1, points: [] });

		const invalid = await call(postChats(req("POST", "/api/chats", { title: "Learn invalid", studyOverrides: { probeCount: 99, checkCount: 0, difficulty: "nope" } })));
		assert.equal(invalid.status, 200);
		const chat3 = chatStore.getChat(invalid.body.id)!;
		assert.deepEqual(chat3.study, { schemaVersion: 1, kind: "learn", difficulty: "challenge", probeCount: 3, checkCount: 2, points: [] }, "invalid overrides ignored → global");
	});

	it("POST /api/chats practice: picks resolve per-point overrides; session overrides win; missing graph picks skipped", async () => {
		const picks = [
			{ id: "n_1", name: "Point 1", statement: "Statement for point 1." },
			{ id: "n_2", name: "Point 2", statement: "Statement for point 2." },
			{ id: "n_missing", name: "Gone", statement: "No longer in the graph." },
		];
		const res = await call(postChats(req("POST", "/api/chats", { title: "Practice session", kind: "practice", graphContext: { propositions: picks } })));
		assert.equal(res.status, 200);
		practiceChatId = res.body.id;
		const chat = chatStore.getChat(practiceChatId)!;
		assert.equal(chat.kind, "practice");
		assert.deepEqual(chat.study, {
			schemaVersion: 1,
			kind: "practice",
			difficulty: "challenge",
			practiceCount: 6,
			points: [
				{ id: "desktop:graph:n_1", title: "Point 1", count: 6, difficulty: "basic" },
				{ id: "desktop:graph:n_2", title: "Point 2", count: 3, difficulty: "challenge" },
			],
		});
		// The graph-context marker still rides message[0] with all picks.
		assert.equal(chat.messages[0]?.role, "custom");
		assert.equal((chat.messages[0] as any).customType, "graph-context");

		const session = await call(postChats(req("POST", "/api/chats", {
			title: "Practice overridden", kind: "practice", graphContext: { propositions: picks.slice(0, 2) },
			studyOverrides: { perPointCount: 5, difficulty: "standard", practiceCount: 8, probeCount: 2 },
		})));
		const chat2 = chatStore.getChat(session.body.id)!;
		assert.deepEqual(chat2.study, {
			schemaVersion: 1, kind: "practice", difficulty: "standard", practiceCount: 8,
			points: [
				{ id: "desktop:graph:n_1", title: "Point 1", count: 5, difficulty: "standard" },
				{ id: "desktop:graph:n_2", title: "Point 2", count: 5, difficulty: "standard" },
			],
		});

		const noPicks = await call(postChats(req("POST", "/api/chats", { title: "Free practice", kind: "practice" })));
		const chat3 = chatStore.getChat(noPicks.body.id)!;
		assert.deepEqual(chat3.study, { schemaVersion: 1, kind: "practice", difficulty: "challenge", practiceCount: 6, points: [] });
	});

	it("GET /api/chats/[id] projects study; PUT rename never modifies study", async () => {
		const { status, body } = await call(getChatRoute(req("GET", `/api/chats/${teachChatId}`), params(teachChatId)));
		assert.equal(status, 200);
		assert.equal(body.study.kind, "learn");
		assert.equal(body.study.probeCount, 3);
		const rename = await call((await import("../app/api/chats/[id]/route.ts")).PUT(req("PUT", `/api/chats/${teachChatId}`, { title: "Renamed" }), params(teachChatId)));
		assert.equal(rename.status, 200);
		assert.deepEqual(chatStore.getChat(teachChatId)!.study, { schemaVersion: 1, kind: "learn", difficulty: "challenge", probeCount: 3, checkCount: 2, points: [] });
	});

	it("POST /api/review/sessions creates a review practice chat + mapping + initial prompt; GET returns mapping/previews/answers", async () => {
		const res = await call(postSession(req("POST", "/api/review/sessions", { itemId: "desktop:graph:n_1" })));
		assert.equal(res.status, 200);
		reviewChatId = res.body.chatId;
		assert.equal(res.body.itemId, "desktop:graph:n_1");
		assert.equal(res.body.reused, false);
		assert.equal(res.body.targetCount, 6, "item override.questionCount wins over global perPointCount");
		assert.equal(res.body.difficulty, "basic", "item override.difficulty wins");
		assert.equal(res.body.completedAt, null);
		assert.equal(res.body.title, "复习：Point 1");
		assert.equal(res.body.study.kind, "review");
		assert.deepEqual(res.body.study.review, { itemId: "desktop:graph:n_1", targetCount: 6 });
		assert.deepEqual(res.body.study.points, [{ id: "desktop:graph:n_1", title: "Point 1", count: 6, difficulty: "basic" }]);
		assert.match(res.body.initialPrompt, /开始复习知识点「Point 1」/);
		assert.match(res.body.initialPrompt, /Statement for point 1\./);
		assert.match(res.body.initialPrompt, /本次共 6 题，难度：基础/);
		const chat = chatStore.getChat(reviewChatId)!;
		assert.equal(chat.kind, "practice");
		assert.equal(chat.title, "复习：Point 1");
		assert.deepEqual(chat.study, res.body.study);
		assert.equal(chat.messages.length, 0, "the initial prompt is returned to the UI, not stored");
		const state = readReviewStateStrict({ stateFile: path.join(TMP, "review", "state.json") });
		assert.equal(state.sessions[reviewChatId]!.itemId, "desktop:graph:n_1");
		assert.equal(state.sessions[reviewChatId]!.targetCount, 6);

		// Reuse: same chat, opening prompt still owed while the chat is empty; overrides ignored on reuse.
		const reused = await call(postSession(req("POST", "/api/review/sessions", { itemId: "desktop:graph:n_1", studyOverrides: { perPointCount: 9, difficulty: "challenge" } })));
		assert.equal(reused.body.reused, true);
		assert.equal(reused.body.chatId, reviewChatId);
		assert.equal(reused.body.targetCount, 6);
		assert.equal(reused.body.difficulty, "basic");
		assert.equal(reused.body.initialPrompt, res.body.initialPrompt);

		// Before any answered problem: no suggestion.
		let view = await call(getSession(req("GET", `/api/review/sessions?chatId=${reviewChatId}`)));
		assert.equal(view.status, 200);
		assert.equal(view.body.session.itemId, "desktop:graph:n_1");
		assert.equal(view.body.item.id, "desktop:graph:n_1");
		assert.equal(view.body.title, "复习：Point 1");
		assert.equal(view.body.targetCount, 6);
		assert.equal(view.body.difficulty, "basic");
		assert.equal(view.body.completedAt, null);
		assert.equal(view.body.nextDueDay, itemDueDay);
		assert.deepEqual(Object.keys(view.body.previewDates).sort(), ["1", "2", "3", "4"]);
		assert.deepEqual(view.body.answers, { posed: 0, answered: 0, correct: 0, unknown: 0 });
		assert.equal(view.body.suggestion, null);

		// A non-review chat reports session: null.
		const plain = await call(getSession(req("GET", `/api/review/sessions?chatId=${practiceChatId}`)));
		assert.equal(plain.status, 200);
		assert.equal(plain.body.session, null);
		assert.equal(plain.body.item, null);
	});

	it("answers are counted from the saved chat: GET sessions reports answered/correct/suggestion; rate completes the mapping (409 on repeat)", async () => {
		// Simulate the UI sending the opening prompt and the practice agent posing/grading problems.
		const file = path.join(TMP, "chats", `${reviewChatId}.json`);
		const record = JSON.parse(fs.readFileSync(file, "utf8"));
		const stamps = { api: "faux", provider: "test", model: "test" };
		const pose = (n: number) => [
			{ id: `a_${n}`, role: "assistant", content: [{ type: "toolCall", id: `p_${n}`, name: "problem", arguments: { statement: "s", mode: "recall", modelSolution: "m" } }], ...stamps, timestamp: 10 + n },
			{ id: `r_${n}`, role: "toolResult", toolCallId: `p_${n}`, toolName: "problem", content: [{ type: "text", text: "ok" }], details: null, isError: false, timestamp: 11 + n },
		];
		const conclude = (n: number, outcome: string) => [
			{ id: `ca_${n}`, role: "assistant", content: [{ type: "toolCall", id: `k_${n}`, name: "conclude", arguments: { outcome, verdict: "v", rung: null, missClass: null, retest: false } }], ...stamps, timestamp: 20 + n },
			{ id: `cr_${n}`, role: "toolResult", toolCallId: `k_${n}`, toolName: "conclude", content: [{ type: "text", text: "ok" }], details: null, isError: false, timestamp: 21 + n },
		];
		record.messages = [
			{ id: "u0", role: "user", content: "开始复习知识点「Point 1」。", timestamp: 1 },
			...pose(1), ...conclude(1, "solved"),
			...pose(2), ...conclude(2, "movedOn"),
		];
		fs.writeFileSync(file, JSON.stringify(record, null, "\t"));

		const view = await call(getSession(req("GET", `/api/review/sessions?chatId=${reviewChatId}`)));
		assert.deepEqual(view.body.answers, { posed: 2, answered: 2, correct: 1, unknown: 0 });
		assert.equal(view.body.suggestion, 1, "1 correct vs 1 incorrect → 1");
		assert.equal(view.body.completedAt, null);

		// Once messages exist, a reuse returns no opening prompt.
		const reused = await call(postSession(req("POST", "/api/review/sessions", { itemId: "desktop:graph:n_1" })));
		assert.equal(reused.body.reused, true);
		assert.equal(reused.body.initialPrompt, null);

		const rate = await call(postRate(req("POST", "/api/review/items/desktop:graph:n_1/rate", { rating: 3, questionCount: 2, correctCount: 1, sessionId: reviewChatId }), params("desktop:graph:n_1")));
		assert.equal(rate.status, 200);
		assert.equal(rate.body.item.id, "desktop:graph:n_1");
		assert.equal(rate.body.item.fsrs.reps, 1);
		assert.equal(rate.body.item.fsrs.state, 2);
		assert.equal(rate.body.item.history.length, 1);
		assert.equal(rate.body.item.history[0].rating, 3);
		assert.equal(rate.body.item.history[0].questionCount, 2);
		assert.equal(rate.body.item.history[0].correctCount, 1);
		assert.equal(rate.body.item.history[0].sessionId, reviewChatId);
		assert.equal(rate.body.item.history[0].dueBefore, itemDueDay);
		assert.equal(rate.body.item.history[0].dueAfter, rate.body.item.fsrs.dueDay);
		assert.equal(rate.body.session.completedAt !== null, true);
		assert.deepEqual(Object.keys(rate.body.preview).sort(), ["1", "2", "3", "4"]);
		assert.ok(rate.body.previewDates["3"]);

		// Duplicate rating for the same session is refused with 409 already_rated.
		const dup = await call(postRate(req("POST", "/api/review/items/desktop:graph:n_1/rate", { rating: 1, questionCount: 2, correctCount: 1, sessionId: reviewChatId }), params("desktop:graph:n_1")));
		assert.equal(dup.status, 409);
		assert.equal(dup.body.code, "already_rated");
		assert.equal(readReviewStateStrict({ stateFile: path.join(TMP, "review", "state.json") }).items["desktop:graph:n_1"]!.history.length, 1);

		// Completed mapping: GET reports completion + next due day.
		const afterView = await call(getSession(req("GET", `/api/review/sessions?chatId=${reviewChatId}`)));
		assert.equal(afterView.body.completedAt, rate.body.session.completedAt);
		assert.equal(afterView.body.nextDueDay, rate.body.item.fsrs.dueDay);
		assert.equal(afterView.body.answers.correct, 1);
		assert.equal(afterView.body.suggestion, 1);

		// After completion the same item starts a NEW chat (mapping completed → no reuse).
		const next = await call(postSession(req("POST", "/api/review/sessions", { itemId: "desktop:graph:n_1" })));
		assert.equal(next.body.reused, false);
		assert.notEqual(next.body.chatId, reviewChatId);
		assert.ok(next.body.initialPrompt);

		// Bad inputs.
		const badRate = await call(postRate(req("POST", "/api/review/items/desktop:graph:n_1/rate", { rating: 9, questionCount: 1, correctCount: 1 }), params("desktop:graph:n_1")));
		assert.equal(badRate.status, 400);
		assert.equal(badRate.body.code, "invalid_rating");
		const badCounts = await call(postRate(req("POST", "/api/review/items/desktop:graph:n_1/rate", { rating: 3, questionCount: 1, correctCount: 2 }), params("desktop:graph:n_1")));
		assert.equal(badCounts.status, 400);
		assert.equal(badCounts.body.code, "invalid_correct_count");
		const missingItem = await call(postRate(req("POST", "/api/review/items/desktop:graph:nope/rate", { rating: 3, questionCount: 1, correctCount: 1 }), params("desktop:graph:nope")));
		assert.equal(missingItem.status, 404);
		const missingSession = await call(postSession(req("POST", "/api/review/sessions", { itemId: "desktop:graph:nope" })));
		assert.equal(missingSession.status, 404);
		const badSessionQuery = await call(getSession(req("GET", "/api/review/sessions")));
		assert.equal(badSessionQuery.status, 400);
		assert.equal(badSessionQuery.body.code, "invalid_chat_id");
	});

	it("items: DELETE suppresses, POST re-adds with a fresh item, PATCH pause/snooze/remindTomorrow; errors map to 400/404", async () => {
		const stateBefore = (await call(getState())).body;
		assert.equal(stateBefore.items.length, 3);
		const del = await call(deleteItem(req("DELETE", "/api/review/items/desktop:graph:n_3"), params("desktop:graph:n_3")));
		assert.equal(del.status, 200);
		assert.deepEqual(del.body, { ok: true, id: "desktop:graph:n_3", today });
		let state = (await call(getState())).body;
		assert.equal(state.items.length, 2);
		assert.equal(state.sources.find((s: any) => s.id === "desktop:graph:n_3").enrolled, false);
		assert.equal(state.counts.unenrolled, 1);
		assert.equal(state.changed, false, "deletion already persisted; GET's own reconcile changes nothing");
		const readd = await call(postItem(req("POST", "/api/review/items", { sourceId: "n_3", origin: "desktop" })));
		assert.equal(readd.status, 200);
		assert.equal(readd.body.item.id, "desktop:graph:n_3");
		assert.equal(readd.body.item.fsrs.reps, 0);
		assert.equal(readd.body.item.history.length, 0);
		assert.equal(readd.body.item.suspended, false);
		const readdById = await call(postItem(req("POST", "/api/review/items", { itemId: "desktop:graph:n_3" })));
		assert.equal(readdById.status, 200);
		assert.equal(readdById.body.item.updatedAt, readd.body.item.updatedAt, "existing item = no-op");

		const pause = await call(patchItem(req("PATCH", "/api/review/items/desktop:graph:n_2", { suspended: true }), params("desktop:graph:n_2")));
		assert.equal(pause.status, 200);
		assert.equal(pause.body.item.suspended, true);
		assert.equal(pause.body.today, today);
		assert.equal(typeof pause.body.nextReviewDay, "string");
		assert.equal(typeof pause.body.nextReviewAt, "number");
		state = (await call(getState())).body;
		assert.equal(state.counts.suspended, 1);
		const snooze = await call(patchItem(req("PATCH", "/api/review/items/desktop:graph:n_2", { snoozeMinutes: 10 }), params("desktop:graph:n_2")));
		assert.equal(snooze.status, 200);
		assert.equal(typeof snooze.body.item.snoozeUntil, "string");
		const remind = await call(patchItem(req("PATCH", "/api/review/items/desktop:graph:n_2", { remindTomorrow: true }), params("desktop:graph:n_2")));
		assert.equal(remind.status, 200);
		assert.equal(remind.body.item.snoozeUntil, null);
		assert.equal(remind.body.nextReviewDay, remind.body.today === today ? (() => { const d = new Date(); d.setDate(d.getDate() + 1); return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(d); })() : "");

		const badId = await call(patchItem(req("PATCH", "/api/review/items/not-an-id", { suspended: true }), params("not-an-id")));
		assert.equal(badId.status, 400);
		assert.equal(badId.body.code, "invalid_item_id");
		const unknown = await call(patchItem(req("PATCH", "/api/review/items/desktop:graph:zzz", { suspended: true }), params("desktop:graph:zzz")));
		assert.equal(unknown.status, 404);
		assert.equal(unknown.body.code, "item_not_found");
		const badPatch = await call(patchItem(req("PATCH", "/api/review/items/desktop:graph:n_2", { snoozeMinutes: 0 }), params("desktop:graph:n_2")));
		assert.equal(badPatch.status, 400);
		assert.equal(badPatch.body.code, "invalid_snooze");
		const badBody = await call(patchItem(req("PATCH", "/api/review/items/desktop:graph:n_2", "{oops"), params("desktop:graph:n_2")));
		assert.equal(badBody.status, 400);
		assert.equal(badBody.body.code, "invalid_body");
		const addUnknown = await call(postItem(req("POST", "/api/review/items", { sourceId: "n_missing" })));
		assert.equal(addUnknown.status, 404);
		assert.equal(addUnknown.body.code, "source_not_found");
		const delUnknown = await call(deleteItem(req("DELETE", "/api/review/items/desktop:graph:zzz"), params("desktop:graph:zzz")));
		assert.equal(delUnknown.status, 404);
	});

	it("GET /api/review/export.ics returns a text/calendar attachment with UID/alarms, locale via query", async () => {
		const res = await getIcs(req("GET", "/api/review/export.ics?locale=zh-CN"));
		assert.equal(res.status, 200);
		assert.match(res.headers.get("content-type") ?? "", /^text\/calendar; charset=utf-8/);
		assert.equal(res.headers.get("content-disposition"), 'attachment; filename="review-plan.ics"');
		assert.equal(res.headers.get("cache-control"), "no-store");
		const body = await res.text();
		assert.ok(body.endsWith("\r\n"));
		assert.ok(body.includes("UID:desktop:graph:n_1@learnharness"));
		assert.equal(body.includes("UID:desktop:graph:n_2@learnharness"), false, "suspended n_2 is excluded from the snapshot");
		assert.ok(body.includes("UID:desktop:graph:n_3@learnharness"), "re-added n_3 is included");
		assert.ok(body.includes("BEGIN:VALARM"));
		assert.ok(body.includes("TRIGGER;RELATED=START:PT20H0M0S"));
		assert.ok(body.includes("X-WR-CALNAME:复习计划"));
		assert.equal(body.replace(/\r\n/g, "").includes("\n"), false);
		const en = await (await getIcs(req("GET", "/api/review/export.ics?locale=en"))).text();
		assert.ok(en.includes("SUMMARY:Review: Point 1"));
		assert.ok(en.includes("X-WR-CALNAME:Review plan"));
	});

	it("POST /api/chats rejects invalid JSON; review sessions reject invalid bodies", async () => {
		// Existing POST /api/chats tolerance is unchanged: unreadable JSON reads as {} and creates a default chat.
		const res = await call(postChats(req("POST", "/api/chats", "{broken")));
		assert.equal(res.status, 200);
		assert.equal(typeof res.body.id, "string");
		const badSession = await call(postSession(req("POST", "/api/review/sessions", "{broken")));
		assert.equal(badSession.status, 400);
		assert.equal(badSession.body.code, "invalid_body");
		const badItem = await call(postItem(req("POST", "/api/review/items", "{broken")));
		assert.equal(badItem.status, 400);
		assert.equal(badItem.body.code, "invalid_body");
	});
});
