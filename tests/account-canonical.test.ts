/**
 * Desktop → canonical read-only conversation. Pinned against the shared
 * learner-visible projection: only visible prose/cards; no reasoning, raw tool
 * arguments, side-thread content, side questions, image payloads or hidden
 * answers. Unanswered questions reveal nothing; desktop-only content becomes a
 * short placeholder.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LhMessage } from "../src/core/native-messages.ts";
import { newAnswerResult } from "../src/core/native-messages.ts";
import { buildAnswer, questionDisplayOptions, resolveCorrect, type QuestionData } from "../src/core/question-core.ts";
import { buildDesktopCanonical, canonicalIdForChat, canonicalModeOf, parseCanonicalConversation, planMarkdown } from "../lib/account/canonical.ts";
import { hashPayload } from "../lib/account/hash.ts";
import type { ChatRecord } from "../src/core/contracts/chat.ts";

const T0 = Date.parse("2026-12-27T10:00:00.000Z");

function user(id: string, text: string, timestamp = T0 + 1000): LhMessage {
	return { id, role: "user", content: text, timestamp } as never;
}
function teacher(id: string, text: string, timestamp = T0 + 2000): LhMessage {
	return {
		id, role: "assistant", content: [{ type: "text", text }],
		api: "openai-completions", provider: "openrouter", model: "test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop", timestamp,
	} as never;
}
function callMsg(id: string, callId: string, name: string, args: unknown, timestamp = T0 + 3000): LhMessage {
	return {
		id, role: "assistant", content: [{ type: "toolCall", id: callId, name, arguments: args }],
		api: "openai-completions", provider: "openrouter", model: "test",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop", timestamp,
	} as never;
}
function record(messages: LhMessage[], extra: Partial<ChatRecord> = {}): ChatRecord {
	return {
		id: "chat_test_1",
		title: "Derivatives lesson",
		createdAt: "2026-12-27T09:00:00.000Z",
		updatedAt: "2026-12-27T10:05:00.000Z",
		messages,
		version: 2,
		...extra,
	};
}

function quizFixture() {
	const authored = [{ label: "Mercury", value: "m" }, { label: "Venus", value: "v" }, { label: "Earth", value: "e" }];
	const args = { question: "Which planet is hottest?", options: authored, correctAnswer: "v", explanation: "Venus has a runaway greenhouse effect." };
	const displayed = questionDisplayOptions(authored, "quiz", false, "q1");
	const q: QuestionData = {
		id: "q1", kind: "quiz", question: args.question, mode: "single-select",
		...displayed, correctIndices: resolveCorrect(args.correctAnswer, displayed.options).indices,
		explanation: args.explanation, createdAt: "2026-01-01",
	};
	const call = callMsg("a_call", "q1", "quiz", args);
	const answered = newAnswerResult("q1", "quiz", buildAnswer(q, { values: ["m"] }, "quiz")) as LhMessage;
	return { call, answered, args };
}

describe("desktop canonical projection", () => {
	it("builds the strict v1 object with ISO UTC times, mode and stable ids", async () => {
		const { call, answered } = quizFixture();
		const canonical = buildDesktopCanonical(record([user("u1", "Which planet is hottest?"), teacher("a1", "Let us check."), call, answered]));
		assert.equal(canonical.schemaVersion, 1);
		assert.equal(canonical.id, "desktop:chat_test_1");
		assert.equal(canonical.id, canonicalIdForChat("chat_test_1"));
		assert.equal(canonical.sourcePlatform, "desktop");
		assert.equal(canonical.sourceSessionId, "chat_test_1");
		assert.equal(canonical.title, "Derivatives lesson");
		assert.equal(canonical.mode, "learn");
		assert.equal(canonical.createdAt, "2026-12-27T09:00:00.000Z");
		assert.equal(canonical.updatedAt, "2026-12-27T10:05:00.000Z");
		for (const message of canonical.messages) {
			assert.ok(["user", "assistant"].includes(message.role));
			assert.match(message.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, "ISO-8601 UTC");
			assert.equal(typeof message.markdown, "string");
			assert.ok(message.markdown.trim().length > 0);
			assert.equal(message.id.length > 0, true);
		}
		const roles = canonical.messages.map(message => message.role);
		assert.equal(roles[0], "user", "learner message first");
		const card = canonical.messages.find(message => message.markdown.startsWith("### Quiz"))!;
		assert.equal(card.role, "assistant");
		assert.match(card.markdown, /\*\*Q:\*\* Which planet is hottest\?/);
		assert.match(card.markdown, /\*\(chosen\)\* Mercury/);
		assert.match(card.markdown, /\*\(correct\)\* Venus/);
		assert.match(card.markdown, /The learner answered incorrectly\./);
		assert.match(card.markdown, /\*\*Explanation:\*\*/);
		assert.match(card.markdown, /runaway greenhouse effect/);
		assert.ok(!card.markdown.includes("|"), "renders Markdown, never a JSON dump");
		// Deterministic: the same record always produces the same hash.
		assert.equal(await hashPayload(canonical), await hashPayload(buildDesktopCanonical(record([user("u1", "Which planet is hottest?"), teacher("a1", "Let us check."), call, answered]))));
	});

	it("excludes model reasoning, raw tool arguments/values and failed output calls", () => {
		const { call, answered } = quizFixture();
		const reasoning = teacher("a_secret", "Visible teaching only");
		if (reasoning.role === "assistant") reasoning.content.unshift({ type: "thinking", thinking: "PRIVATE_CHAIN_OF_THOUGHT_MARKER" });
		const failed = callMsg("a_failed", "f1", "send_to_user", { text: "FAILED_PRIVATE_ARGUMENT" });
		const failedResult = { id: "r_failed", role: "toolResult", toolCallId: "f1", toolName: "send_to_user", content: [{ type: "text", text: "FAILED_PRIVATE_OUTPUT" }], details: {}, isError: true, timestamp: T0 + 3500 } as never;
		const canonical = buildDesktopCanonical(record([user("u1", "Which planet is hottest?"), reasoning, call, answered, failed, failedResult]));
		const text = JSON.stringify(canonical);
		for (const secret of ["PRIVATE_CHAIN_OF_THOUGHT_MARKER", "FAILED_PRIVATE_ARGUMENT", "FAILED_PRIVATE_OUTPUT", "\"correctAnswer\"", "\"options\"", "\"value\":\"m\"", "\"value\":\"v\""]) {
			assert.ok(!text.includes(secret), `canonical must not contain ${secret}`);
		}
		assert.ok(canonical.messages.some(message => message.markdown.includes("Visible teaching only")));
		// A raw toolCall message with no visible text/card contributes no message.
		assert.ok(!canonical.messages.some(message => message.id === "a_call"));
	});

	it("an UNANSWERED question reveals no options, correct answer, explanation or reference answer", () => {
		const { call, args } = quizFixture();
		const unanswered = buildDesktopCanonical(record([user("u1", "Which planet is hottest?"), teacher("a1", "Think about it."), call]));
		const text = JSON.stringify(unanswered);
		for (const secret of ["Mercury", "Venus", "Earth", "runaway greenhouse", "correctAnswer", "*(correct)*", "*(chosen)*", "**Explanation:**"]) {
			assert.ok(!text.includes(secret), `unanswered canonical must not contain ${secret}`);
		}
		// The answered version (same call + answer) does show the learner-visible card.
		const answeredCanonical = buildDesktopCanonical(record([user("u1", "Which planet is hottest?"), teacher("a1", "Think about it."), call, quizFixture().answered]));
		assert.ok(JSON.stringify(answeredCanonical).includes("runaway greenhouse effect"));
		assert.ok(args.explanation.length > 0);
		// An open recall/reference answer without a learner answer also stays hidden.
		const reference = "THE_REFERENCE_ANSWER_MARKER";
		const recallCall = callMsg("a_recall", "r1", "explain", { question: "Why?", correctAnswer: reference, explanation: "HIDDEN_EXPLANATION" });
		const openRecall = buildDesktopCanonical(record([user("u1", "Why?"), recallCall]));
		assert.ok(!JSON.stringify(openRecall).includes(reference));
		assert.ok(!JSON.stringify(openRecall).includes("HIDDEN_EXPLANATION"));
	});

	it("excludes side threads, side-question markers and private image snapshots; adds a short placeholder instead", () => {
		const canonical = buildDesktopCanonical(record(
			[
				user("u1", "Visible learner message"),
				teacher("a1", "Visible teacher reply"),
				{ id: "m_side", role: "custom", customType: "side-question", content: "SIDE_QUESTION_PRIVATE_CONTENT", display: true, details: { secret: "SIDE_QUESTION_DETAILS" }, timestamp: T0 + 4000 } as never,
				{ id: "m_graph", role: "custom", customType: "graph-context", content: "GRAPH_CONTEXT_PRIVATE_CONTENT", display: false, details: {}, timestamp: T0 + 4100 } as never,
				{ id: "m_img", role: "user", content: [{ type: "text", text: "See attached" }, { type: "image", data: "BASE64_IMAGE_SECRET_PAYLOAD", mimeType: "image/png" }], timestamp: T0 + 4200 } as never,
			],
			{
				imageSnapshots: { snap1: { data: "BASE64_SNAPSHOT_SECRET", mimeType: "image/png", mediaType: "image/png", width: 1, height: 1 } as never },
				sideChats: [{ id: "side1", title: "Private side thread", messages: [user("s1", "SIDE_THREAD_PRIVATE_TEXT")], createdAt: "2026-12-27T09:30:00.000Z", updatedAt: "2026-12-27T09:40:00.000Z" } as never],
				turns: [{ requestId: "req", at: "2026-12-27T10:00:00.000Z" } as never],
			},
		));
		const text = JSON.stringify(canonical);
		for (const secret of ["SIDE_QUESTION_PRIVATE_CONTENT", "SIDE_QUESTION_DETAILS", "GRAPH_CONTEXT_PRIVATE_CONTENT", "BASE64_IMAGE_SECRET_PAYLOAD", "BASE64_SNAPSHOT_SECRET", "SIDE_THREAD_PRIVATE_TEXT", "Private side thread"]) {
			assert.ok(!text.includes(secret), `canonical must not contain ${secret}`);
		}
		assert.ok(canonical.messages.some(message => message.markdown.includes("Visible learner message")));
		assert.ok(canonical.messages.some(message => message.markdown.includes("See attached")));
		const placeholder = canonical.messages.find(message => message.id === "chat_test_1:attachments");
		assert.ok(placeholder);
		assert.match(placeholder!.markdown, /Attachments or images in this session are not included in the read-only cloud copy/);
		assert.match(placeholder!.markdown, /Open the session in LearnHarness 非官方二创版 on the computer/);
	});

	it("renders the session plan tree as a readable plan block (nodes + prerequisites)", () => {
		const tree = {
			version: 2,
			nodes: [
				{ id: "limits", title: "Limits", summary: "Intuition first" },
				{ id: "derivatives", title: "Derivatives", summary: "Rates of change" },
				{ id: "chain", title: "Chain rule" },
			],
			edges: [{ from: "limits", to: "derivatives" }, { from: "derivatives", to: "chain" }],
		};
		const canonical = buildDesktopCanonical(record([user("u1", "Hi")], { tree }));
		assert.equal(canonical.messages[0]!.id, "chat_test_1:plan");
		assert.equal(canonical.messages[0]!.role, "assistant");
		assert.match(canonical.messages[0]!.markdown, /^### Learning plan/);
		assert.match(canonical.messages[0]!.markdown, /- \*\*Limits\*\* — Intuition first/);
		assert.match(canonical.messages[0]!.markdown, /- \*\*Derivatives\*\* — Rates of change \*\(after: Limits\)\*/);
		assert.match(canonical.messages[0]!.markdown, /- \*\*Chain rule\*\* \*\(after: Derivatives\)\*/);
		assert.equal(planMarkdown({ tree: { version: 1, nodes: [], edges: [] } }), null);
	});

	it("mode mapping: teach/absent → learn, practice → practice, plugin session kinds → unknown with a placeholder", () => {
		assert.equal(canonicalModeOf({ kind: undefined }), "learn");
		assert.equal(canonicalModeOf({ kind: "teach" }), "learn");
		assert.equal(canonicalModeOf({ kind: "practice" }), "practice");
		assert.equal(canonicalModeOf({ kind: "flashcards:deck" }), "unknown");
		const plugin = buildDesktopCanonical(record([user("u1", "Review my cards")], { kind: "flashcards:deck", title: "Flashcards" }));
		assert.equal(plugin.mode, "unknown");
		const placeholder = plugin.messages.find(message => message.id === "chat_test_1:plugin-placeholder");
		assert.ok(placeholder);
		assert.match(placeholder!.markdown, /desktop-only plugin session/);
		assert.match(placeholder!.markdown, /not included in the read-only cloud copy/);
		assert.match(placeholder!.markdown, /Open it in LearnHarness 非官方二创版 on the computer/);
		const practice = buildDesktopCanonical(record([user("u1", "Practice")], { kind: "practice" }));
		assert.equal(practice.mode, "practice");
		assert.equal(practice.messages.some(message => message.id.endsWith(":plugin-placeholder")), false);
	});

	it("survives malformed/empty records without throwing", () => {
		const empty = buildDesktopCanonical({ id: "c0", title: "  ", createdAt: "bad", updatedAt: "bad", messages: [] } as never);
		assert.equal(empty.title, "Untitled session");
		assert.deepEqual(empty.messages, []);
		assert.equal(empty.mode, "learn");
		assert.match(empty.createdAt, /^\d{4}-\d{2}-\d{2}T/);
		const junk = buildDesktopCanonical({ id: "c1", title: "x", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", messages: [null, {}, { id: "m", role: "assistant", content: "plain" }, { id: "u", role: "user", content: "hi" }] } as never);
		assert.ok(junk.messages.length >= 1);
		assert.match(junk.messages.find(message => message.id === "m")?.markdown ?? "", /### Teacher\n\nplain/);
	});
});

describe("canonical reader validation", () => {
	const valid = buildDesktopCanonical(record([user("u1", "hello"), teacher("a1", "hi")], { kind: "practice" }));

	it("round-trips a valid payload and ignores unknown fields", () => {
		const parsed = parseCanonicalConversation({ ...valid, notePoints: [{ title: "x", content: "y" }], futureField: 1 });
		assert.deepEqual(parsed, valid);
	});

	it("rejects malformed or future payloads instead of partially rendering them", () => {
		assert.equal(parseCanonicalConversation(null), null);
		assert.equal(parseCanonicalConversation("x"), null);
		assert.equal(parseCanonicalConversation({ ...valid, schemaVersion: 2 }), null);
		assert.equal(parseCanonicalConversation({ ...valid, sourcePlatform: "web" }), null);
		assert.equal(parseCanonicalConversation({ ...valid, mode: "quiz" }), null);
		assert.equal(parseCanonicalConversation({ ...valid, messages: "nope" }), null);
		assert.equal(parseCanonicalConversation({ ...valid, id: 1 }), null);
		const filtered = parseCanonicalConversation({ ...valid, messages: [null, { id: "a", role: "system", markdown: "x", createdAt: "x" }, { id: "b", role: "user", markdown: "visible", createdAt: "2026-01-01T00:00:00.000Z" }] });
		assert.ok(filtered);
		assert.deepEqual(filtered!.messages.map(message => message.id), ["b"]);
		// Canonical ids are derived from platform + session id (record ids must match).
		assert.equal(parseCanonicalConversation({ ...valid, id: "desktop:other" })!.id, "desktop:chat_test_1");
	});

	it("android canonical records parse with the same schema", () => {
		const android = parseCanonicalConversation({
			schemaVersion: 1, id: "android:s1", sourcePlatform: "android", sourceSessionId: "s1",
			title: "Phone chat", mode: "practice",
			createdAt: "2026-12-27T09:00:00.000Z", updatedAt: "2026-12-27T09:30:00.000Z",
			messages: [{ id: "m1", role: "user", createdAt: "2026-12-27T09:01:00.000Z", markdown: "Question from phone" }],
			notePoints: [{ title: "n", content: "c" }],
		});
		assert.ok(android);
		assert.equal(android!.id, "android:s1");
		assert.equal(android!.messages[0]!.markdown, "Question from phone");
	});
});
