import { chainsForSelection, formatChainLine } from "@/src/core";
import { isPluginSessionKindId, newGraphContextMessage, type ChatListItem, type GraphContextPick } from "@/src/core";
import { compactionInFlight, createBoundPluginSession, createChat, currentUiLocale, isTurnRunning, listChats, readSettingsRecord, reconcileReviewAfterChat, resolveStudyForChat, stores, studyPicksFromGraphContext, titleFromPrompt } from "@/src/server";
import { translate } from "@/lib/i18n/translate.ts";

/** The session picker's list: record-derived summaries (phase, pending
 *  question) + live liveness — a running turn marks the session busy
 *  (contracts.ts ChatListItem; the store can't see liveness, the route is
 *  the merge point). Owner, minimal-color round: background jobs NO LONGER
 *  count — the sidebar's Background agents section is their channel now
 *  (a running spinner per row would double-signal them), so busy means
 *  exactly "a teach turn is in flight". */
export async function GET() {
	const chats: ChatListItem[] = listChats().map((c) => ({
		...c,
		busy: isTurnRunning(c.id),
		compacting: compactionInFlight(c.id),
	}));
	return Response.json({ chats });
}

export async function POST(req: Request) {
	const locale = currentUiLocale();
	const body = (await req.json().catch(() => ({}))) as { title?: unknown; kind?: unknown; graphContext?: unknown; studyOverrides?: unknown } | null;
	if (body === null) return Response.json({ error: translate(locale, "Invalid JSON body") }, { status: 400 });
	const title = typeof body.title === "string" ? body.title : "";
	// Practice sessions (owner, 2026-10-04): kind "practice" marks the
	// record — the practice agent + its tools from turn 1, no extraction.
	// Session kinds (stage B): absent/"teach" → teach, "practice", or an
	// ACTIVE plugin session kind's full id; anything else is refused.
	const sessionUnavailable = () => Response.json({ error: translate(locale, "Unknown or unavailable session kind"), code: "session-kind-unavailable" }, { status: 400 });
	const chatTitle = titleFromPrompt(title || translate(locale, "Untitled session"));
	let chat;
	if (body.kind === undefined || body.kind === "teach" || body.kind === "practice") {
		chat = createChat(chatTitle, body.kind === "practice" ? "practice" : undefined);
	} else {
		if (!isPluginSessionKindId(body.kind)) return sessionUnavailable();
		chat = await createBoundPluginSession(body.kind, (kind, binding) => createChat(chatTitle, kind, binding));
		if (!chat) return sessionUnavailable();
	}
	// PER-SESSION MODELS (owner, 2026-09-28): a session owns its model +
	// thinking level from birth — stamped verbatim from the STRONG slot,
	// the new-session default. From here the strong slot never reaches
	// this session again: in-session picks write the session's own record
	// (PUT /api/chats/:id/settings). No strong slot configured (fresh BYOK
	// boot) → no stamp; the turn gate's 503 models_not_configured envelope
	// refuses honestly until the setup flow fills the slot.
	const strong = readSettingsRecord()?.models?.strong;
	if (strong?.model) {
		stores.chatStore.saveSettings(chat.id, {
			model: { provider: strong.model.provider, id: strong.model.id },
			thinkingLevel: strong.thinkingLevel,
		});
	}
	// The session's map context (owner, 2026-10-04): the picked
	// propositions ride the CREATION — message[0] is a graph-context
	// marker (a separate custom message BEFORE the learner's first user
	// message), carrying the picks plus the reasoning chains among them.
	// The picks carry their own name/statement (what the learner saw at
	// pick time); the chains derive from the CURRENT graph snapshot.
	const rawPicks = (body.graphContext as { propositions?: unknown } | undefined)?.propositions;
	const picks: GraphContextPick[] = Array.isArray(rawPicks)
		? rawPicks
				.filter(
						(p): p is GraphContextPick =>
							typeof p === "object" &&
							p !== null &&
							typeof (p as GraphContextPick).id === "string" &&
							typeof (p as GraphContextPick).name === "string" &&
							typeof (p as GraphContextPick).statement === "string",
					)
					.slice(0, 64)
			: [];
	if (picks.length > 0) {
		const byId = new Map(stores.graphStore.readNodes().map((n) => [n.id, n]));
		const pickedNodes = picks.map((p) => byId.get(p.id)).filter((n) => n !== undefined);
		const chainLines = chainsForSelection(pickedNodes, stores.graphStore.readChains()).map((c) =>
			formatChainLine(c, Object.fromEntries(byId)),
		);
		stores.chatStore.saveMessages(chat.id, [newGraphContextMessage(picks, chainLines)]);
	}
	// STUDY CONFIG (review feature, SPEC §5.1): frozen at creation from the
	// saved review settings + per-point overrides + this session's temporary
	// studyOverrides. Learn and practice chats get one; plugin kinds do not.
	// PATCH never modifies study. The reconcile after creation enrolls any
	// newly learned knowledge points for review.
	if (body.kind === undefined || body.kind === "teach" || body.kind === "practice") {
		const study = resolveStudyForChat({
			kind: body.kind === "practice" ? "practice" : "teach",
			picks: studyPicksFromGraphContext(picks),
			studyOverrides: body.studyOverrides,
		});
		stores.chatStore.saveStudy(chat.id, study);
		reconcileReviewAfterChat();
	}
	return Response.json({ id: chat.id, title: chat.title });
}
