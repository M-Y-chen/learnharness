/**
 * Account cloud — desktop → canonical read-only conversation.
 *
 * A canonical conversation is the cross-platform, strictly read-only view of
 * a session that both Windows and Android can render as Markdown. It is built
 * ONLY from the same conservative learner-visible projection as the existing
 * "Export as Markdown" feature (`readableTranscriptBlocks` in
 * src/core/session-markdown.ts):
 *
 *  - model reasoning / thinking, raw tool calls and private tool arguments,
 *    failed output calls, side-conversation content and other hidden markers
 *    are never read into the projection;
 *  - an unanswered question contributes only its question text — never the
 *    correct options, explanation or reference answer;
 *  - things that cannot be reliably extracted (attachments/images, plugin
 *    canvases/code workspaces/PDF annotations, other desktop-only plugin
 *    content) are replaced by a short placeholder sentence, never by raw data.
 *
 * The session's plan tree (record.tree) is rendered as a readable plan block
 * because plan-block custom messages are UI-only and the shared transcript
 * projection intentionally hides them.
 */
import type { ChatRecord } from "../../src/core/contracts/chat.ts";
import { readableTranscriptBlocks } from "../../src/core/session-markdown.ts";
import type { LhMessage } from "../../src/core/native-messages.ts";
import type { CanonicalConversation, CanonicalMessage, ConversationMode } from "./types.ts";

const EPOCH = "1970-01-01T00:00:00.000Z";

function isoOr(value: unknown, fallback: string): string {
	if (typeof value !== "string" && typeof value !== "number") return fallback;
	const date = new Date(value);
	return Number.isFinite(date.getTime()) ? date.toISOString() : fallback;
}

function cleanTitle(value: unknown): string {
	if (typeof value !== "string") return "Untitled session";
	const title = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
	return title.length > 0 ? title.slice(0, 200) : "Untitled session";
}

export function canonicalIdForChat(chatId: string): string {
	return `desktop:${chatId}`;
}

export function canonicalModeOf(record: Pick<ChatRecord, "kind">): ConversationMode {
	if (record.kind === undefined || record.kind === "teach") return "learn";
	if (record.kind === "practice") return "practice";
	return "unknown";
}

/** A readable outline of the session's plan tree (nodes + prerequisites). */
export function planMarkdown(record: Pick<ChatRecord, "tree">): string | null {
	const nodes = Array.isArray(record.tree?.nodes) ? record.tree.nodes : [];
	const usable = nodes.filter(node => node && typeof node.id === "string" && typeof node.title === "string" && node.title.trim());
	if (usable.length === 0) return null;
	const titles = new Map(usable.map(node => [node.id, node.title.trim()]));
	const prerequisites = new Map<string, string[]>();
	for (const edge of Array.isArray(record.tree?.edges) ? record.tree.edges : []) {
		if (!edge || typeof edge.from !== "string" || typeof edge.to !== "string") continue;
		const from = titles.get(edge.from);
		const to = titles.get(edge.to);
		if (!from || !to || edge.from === edge.to) continue;
		const list = prerequisites.get(edge.to) ?? [];
		if (!list.includes(from)) list.push(from);
		prerequisites.set(edge.to, list);
	}
	const lines = ["### Learning plan", ""];
	for (const node of usable) {
		const summary = typeof node.summary === "string" && node.summary.trim() ? ` — ${node.summary.trim()}` : "";
		const after = prerequisites.get(node.id);
		const afterText = after && after.length > 0 ? ` *(after: ${after.join(", ")})*` : "";
		lines.push(`- **${node.title.trim()}**${summary}${afterText}`);
	}
	return lines.join("\n");
}

function hasImageContent(record: Pick<ChatRecord, "messages" | "imageSnapshots">): boolean {
	if (record.imageSnapshots && typeof record.imageSnapshots === "object" && Object.keys(record.imageSnapshots).length > 0) return true;
	for (const message of Array.isArray(record.messages) ? record.messages : []) {
		if (!message || typeof message !== "object") continue;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		if (content.some(block => block && typeof block === "object" && (block as { type?: unknown }).type === "image")) return true;
	}
	return false;
}

/**
 * Build the canonical object for one desktop chat. Pure and deterministic:
 * the same chat record always produces the same object, so the content hash
 * is a reliable change detector and tombstones stay stable.
 */
export function buildDesktopCanonical(record: ChatRecord): CanonicalConversation {
	const chatId = typeof record.id === "string" && record.id ? record.id : "unknown";
	const updatedAt = isoOr(record.updatedAt, isoOr(record.createdAt, EPOCH));
	const createdAt = isoOr(record.createdAt, updatedAt);
	const messages: CanonicalMessage[] = [];
	const seen = new Set<string>();

	// Plan first: the tree is session-owned structure, not a transcript entry.
	const plan = planMarkdown(record);
	if (plan !== null) {
		messages.push({ id: `${chatId}:plan`, role: "assistant", createdAt, markdown: plan });
		seen.add(`${chatId}:plan`);
	}

	// Corrupt/hand-edited records may contain non-message entries; the shared
	// projection assumes message objects, so filter before handing them over.
	const safeMessages = (Array.isArray(record.messages) ? record.messages : []).filter(
		(message): message is LhMessage => message !== null && typeof message === "object" && typeof (message as { role?: unknown }).role === "string",
	);
	const blocks = readableTranscriptBlocks(safeMessages);
	for (const [index, block] of blocks.entries()) {
		const markdown = block.markdown.trim();
		if (!markdown) continue;
		let id = block.id && block.id !== "message-" + index ? block.id : `${chatId}:${index}`;
		if (seen.has(id)) id = `${id}:${index}`;
		seen.add(id);
		messages.push({
			id,
			role: block.role,
			createdAt: isoOr(Number.isFinite(block.timestamp) ? block.timestamp : undefined, createdAt),
			markdown,
		});
	}

	// Placeholders for desktop-only content that the projection cannot carry.
	if (hasImageContent(record)) {
		messages.push({
			id: `${chatId}:attachments`,
			role: "assistant",
			createdAt: updatedAt,
			markdown: "> Attachments or images in this session are not included in the read-only cloud copy. Open the session in LearnHarness 非官方二创版 on the computer to view them.",
		});
	}
	if (canonicalModeOf(record) === "unknown") {
		messages.push({
			id: `${chatId}:plugin-placeholder`,
			role: "assistant",
			createdAt: updatedAt,
			markdown: "> This desktop-only plugin session may contain interactive content (canvas, code workspace, PDF annotations, or plugin UI) that is not included in the read-only cloud copy. Open it in LearnHarness 非官方二创版 on the computer to see everything.",
		});
	}

	return {
		schemaVersion: 1,
		id: canonicalIdForChat(chatId),
		sourcePlatform: "desktop",
		sourceSessionId: chatId,
		title: cleanTitle(record.title),
		mode: canonicalModeOf(record),
		createdAt,
		updatedAt,
		messages,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validate a canonical payload arriving from the cloud. Unknown fields are
 * ignored; malformed objects are rejected (and simply skipped by the reader)
 * rather than partially rendered. */
export function parseCanonicalConversation(value: unknown): CanonicalConversation | null {
	if (!isRecord(value)) return null;
	if (value.schemaVersion !== 1) return null;
	const id = value.id;
	const sourcePlatform = value.sourcePlatform;
	const sourceSessionId = value.sourceSessionId;
	const title = value.title;
	const mode = value.mode;
	const createdAt = value.createdAt;
	const updatedAt = value.updatedAt;
	const rawMessages = value.messages;
	if (typeof id !== "string" || !id) return null;
	if (sourcePlatform !== "desktop" && sourcePlatform !== "android") return null;
	if (typeof sourceSessionId !== "string" || !sourceSessionId) return null;
	if (typeof title !== "string") return null;
	if (mode !== "learn" && mode !== "practice" && mode !== "unknown") return null;
	if (typeof createdAt !== "string" || typeof updatedAt !== "string") return null;
	if (!Array.isArray(rawMessages)) return null;
	const messages: CanonicalMessage[] = [];
	for (const raw of rawMessages) {
		if (!isRecord(raw)) continue;
		if (typeof raw.id !== "string" || typeof raw.markdown !== "string" || typeof raw.createdAt !== "string") continue;
		if (raw.role !== "user" && raw.role !== "assistant") continue;
		messages.push({ id: raw.id, role: raw.role, createdAt: raw.createdAt, markdown: raw.markdown });
	}
	const canonicalId = sourcePlatform === "desktop" ? `desktop:${sourceSessionId}` : `android:${sourceSessionId}`;
	return {
		schemaVersion: 1,
		id: canonicalId,
		sourcePlatform,
		sourceSessionId,
		title: title || "Untitled session",
		mode,
		createdAt,
		updatedAt,
		messages,
	};
}

/** Stable, URL-safe key for one canonical record (the sync record_id). */
export function conversationRecordId(conversation: Pick<CanonicalConversation, "id">): string {
	return conversation.id;
}
