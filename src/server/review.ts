/**
 * Review feature — server composition seam.
 *
 * The app-router routes under app/api/review/** import ONLY from "@/src/server";
 * this module re-exports the review store operations and adds the small
 * server-only helpers chat creation needs (settings + StudyConfig resolution).
 * Agent code never imports here: chat-handler passes the frozen ChatRecord.study
 * into AgentBuildOptions instead.
 */
import { graphStore } from "../store/graph.ts";
import {
	loadReviewState,
	reconcileDesktopSourcesFromStore,
	ReviewError,
	getReviewStateSnapshot,
} from "../store/review.ts";
import {
	mergeReviewGraphNodes,
	resolveLearnStudyConfig,
	resolvePracticeStudyConfig,
	type StudyConfig,
} from "../core/review.ts";
import { sourceTitleFromContent } from "../core/review.ts";

export {
	addReviewItem,
	buildReviewInitialPrompt,
	createReviewSession,
	getReviewIcs,
	getReviewSession,
	getReviewStateSnapshot,
	patchReviewItem,
	rateReviewItem,
	readReviewStateStrict,
	reconcileDesktopSourcesFromStore,
	removeReviewItem,
	reviewStateFile,
	saveReviewSettings,
	writeReviewState,
	ReviewError,
	ReviewStateUnreadableError,
} from "../store/review.ts";
export type {
	AddReviewItemInput,
	CreateReviewSessionInput,
	CreateReviewSessionResult,
	PatchReviewItemInput,
	PatchReviewItemResult,
	RateReviewInput,
	RateReviewResult,
	RemoveReviewItemResult,
	ReviewChatPort,
	ReviewChatRecord,
	ReviewCounts,
	ReviewSessionView,
	ReviewSourceView,
	ReviewStateSnapshot,
	ReviewStoreOptions,
	SaveReviewSettingsResult,
} from "../store/review.ts";

/** Local settings as the chat-creation resolver sees them (never writes). */
export function readReviewSettingsForChat(): ReturnType<typeof loadReviewState>["state"]["settings"] {
	return loadReviewState().state.settings;
}

export interface ChatStudyPick {
	/** Graph node id (becomes desktop:graph:<nodeId>). */
	nodeId: string;
	title: string;
}

/** Build the frozen StudyConfig for a newly created learn/practice chat
 *  (SPEC §5.1): global review settings + per-point overrides + this
 *  session's temporary overrides. Plugin-kind chats get no StudyConfig. */
export function resolveStudyForChat(input: {
	kind: "teach" | "practice";
	picks?: readonly ChatStudyPick[];
	studyOverrides?: unknown;
}): StudyConfig {
	const settings = readReviewSettingsForChat();
	if (input.kind === "practice") {
		const picks = (input.picks ?? []).map(pick => ({ id: `desktop:graph:${pick.nodeId}`, title: pick.title }));
		return resolvePracticeStudyConfig(settings, picks, input.studyOverrides);
	}
	return resolveLearnStudyConfig(settings, input.studyOverrides);
}

/** Graph picks from the chat body resolved against the CURRENT graph: ids
 *  that no longer exist are skipped (they still ride the graph-context
 *  message, but cannot carry per-point overrides). */
export function studyPicksFromGraphContext(picks: readonly { id: string; name: string; statement: string }[]): ChatStudyPick[] {
	// Canonical derived nodes (first ledger line defines name/statement), the
	// same view the graph UI and review sources use.
	const nodes = new Map(mergeReviewGraphNodes(graphStore.readNodes()).map(node => [node.id, node]));
	const out: ChatStudyPick[] = [];
	for (const pick of picks) {
		const node = nodes.get(pick.id);
		if (!node) continue;
		const title = (typeof node.name === "string" && node.name.trim()) || sourceTitleFromContent(node.statement ?? "") || node.id;
		out.push({ nodeId: node.id, title });
	}
	return out;
}

/** Reconcile desktop graph sources after a session-creating event; never
 *  throws (the chat creation itself must not fail because review state is
 *  unwritable — GET state will retry + report). */
export function reconcileReviewAfterChat(): void {
	try {
		reconcileDesktopSourcesFromStore();
	} catch (error) {
		console.error("[review] reconcile after chat creation failed:", error);
	}
}

/** Uniform route error envelope: { error, code } with the ReviewError status. */
export function reviewErrorResponse(error: unknown): Response {
	if (error instanceof ReviewError) return Response.json({ error: error.message, code: error.code }, { status: error.status });
	console.error("[review] request failed:", error);
	return Response.json({ error: "Review request failed", code: "internal_error" }, { status: 500 });
}

export function reviewJson(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export { getReviewStateSnapshot as readReviewStateSnapshot };
