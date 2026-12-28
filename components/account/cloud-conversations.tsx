"use client";

/**
 * Qingxue account cloud — read-only "Cloud conversations" list + reader.
 *
 * Shows every `shared.conversation` record in the account (sessions synced
 * from this computer and from Android), labelled by source, and renders each
 * canonical conversation as Markdown. Strictly read-only: nothing here writes
 * to the other platform's native sessions. The reader is one of the few places
 * remote content becomes Markdown, so it uses the app's passive renderer
 * (no raw HTML, images, embeds or rich fences; only explicit https links).
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowLeftIcon, ChevronLeftIcon, MessagesSquareIcon, MonitorIcon, RefreshCwIcon, SmartphoneIcon } from "lucide-react";
import { PassiveMarkdown } from "@/components/passive-markdown";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/react.tsx";
import { useAccount } from "./account-context.tsx";
import { accountErrorText, formatWhen } from "./account-copy.ts";
import type { CloudConversationEntry, ConversationMode, ConversationSourcePlatform } from "@/lib/account/types.ts";

function modeLabel(t: ReturnType<typeof useT>, mode: ConversationMode): string {
	if (mode === "learn") return t("Learning session");
	if (mode === "practice") return t("Practice session");
	return t("Other session");
}

function SourceBadge({ platform, t }: { platform: ConversationSourcePlatform; t: ReturnType<typeof useT> }) {
	return (
		<span className="inline-flex items-center gap-1 rounded-sm border border-border px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">
			{platform === "desktop" ? <MonitorIcon className="size-3" aria-hidden /> : <SmartphoneIcon className="size-3" aria-hidden />}
			{platform === "desktop" ? t("Computer") : t("Phone")}
		</span>
	);
}

export function CloudConversations({ onBack }: { onBack: () => void }) {
	const { state, actions } = useAccount();
	const t = useT();
	const [selected, setSelected] = useState<CloudConversationEntry | null>(null);
	const [filter, setFilter] = useState<"all" | ConversationSourcePlatform>("all");

	useEffect(() => {
		void actions.loadCloudConversations();
		// Load once when the reader opens; the sync loop keeps the list fresh.
	}, []);

	const entries = useMemo(() => {
		const all = state.cloudConversations ?? [];
		return filter === "all" ? all : all.filter(entry => entry.conversation.sourcePlatform === filter);
	}, [state.cloudConversations, filter]);

	if (selected) {
		return <CloudConversationReader entry={selected} onBack={() => setSelected(null)} />;
	}

	return (
		<div data-testid="cloud-conversations" className="flex flex-col">
			<div className="flex items-center gap-2 border-b border-border px-6 py-3">
				<Button type="button" variant="ghost" size="xs" onClick={onBack} data-testid="cloud-conversations-back">
					<ArrowLeftIcon className="size-3" aria-hidden />
					{t("Back to account")}
				</Button>
				<h2 className="ml-1 text-sm uppercase tracking-widest">{t("Cloud conversations")}</h2>
				<Button
					type="button"
					variant="ghost"
					size="xs"
					className="ml-auto"
					disabled={state.cloudBusy}
					onClick={() => void actions.loadCloudConversations()}
					data-testid="cloud-conversations-refresh"
				>
					<RefreshCwIcon className={state.cloudBusy ? "size-3 animate-spin" : "size-3"} aria-hidden />
					{t("Refresh")}
				</Button>
			</div>
			<div className="flex flex-col gap-3 px-6 py-4">
				<p className="text-xs text-muted-foreground">
					{t("Read-only copies of sessions synced from your computers and phones. Nothing here changes the original session on the other device.")}
				</p>
				<div className="flex items-center gap-1" role="group" aria-label={t("Filter by source")}>
					{(["all", "desktop", "android"] as const).map(value => (
						<button
							key={value}
							type="button"
							aria-pressed={filter === value}
							onClick={() => setFilter(value)}
							className={`rounded-sm px-2 py-1 text-[11px] transition-colors ${filter === value ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"}`}
						>
							{value === "all" ? t("All") : value === "desktop" ? t("Computer") : t("Phone")}
						</button>
					))}
				</div>
				{state.cloudError && (
					<div role="alert" className="flex items-start gap-2 rounded-sm border border-error/40 px-3 py-2 text-xs text-error" data-testid="cloud-conversations-error">
						<span className="min-w-0 flex-1">{accountErrorText(t, state.cloudError)}</span>
						<button type="button" className="shrink-0 underline" onClick={() => void actions.loadCloudConversations()}>{t("Retry")}</button>
					</div>
				)}
				{state.cloudBusy && entries.length === 0 && (
					<p className="text-xs text-muted-foreground" data-testid="cloud-conversations-loading">{t("Loading cloud conversations…")}</p>
				)}
				{!state.cloudBusy && !state.cloudError && entries.length === 0 && (
					<div className="flex flex-col items-center gap-2 rounded-md border border-dashed border-border px-4 py-8 text-center" data-testid="cloud-conversations-empty">
						<MessagesSquareIcon className="size-5 text-muted-foreground" aria-hidden />
						<p className="text-xs text-muted-foreground">
							{state.cloudConversations === null ? t("Cloud conversations have not been loaded yet.") : t("No conversations in the cloud yet. Sessions sync here after you sign in on a computer or phone.")}
						</p>
					</div>
				)}
				{entries.length > 0 && (
					<ul className="flex flex-col gap-1" data-testid="cloud-conversation-list">
						{entries.map((entry, index) => (
							<li key={entry.recordId}>
								<button
									type="button"
									data-testid={`cloud-conversation-${index}`}
									onClick={() => setSelected(entry)}
									className="flex w-full flex-col gap-1 rounded-md border border-border/60 px-3 py-2 text-left transition-colors hover:bg-accent"
								>
									<span className="flex items-center gap-2">
										<span className="min-w-0 flex-1 truncate text-sm">{entry.conversation.title}</span>
										<SourceBadge platform={entry.conversation.sourcePlatform} t={t} />
									</span>
									<span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
										<span>{modeLabel(t, entry.conversation.mode)}</span>
										<span aria-hidden>·</span>
										<span>{t("Updated {when}", { when: formatWhen(entry.conversation.updatedAt) })}</span>
										<span aria-hidden>·</span>
										<span>{t("{n} messages", { n: entry.conversation.messages.length })}</span>
									</span>
								</button>
							</li>
						))}
					</ul>
				)}
			</div>
		</div>
	);
}

/** The read-only detail pane. Exported separately so it can be rendered in
 *  tests without a click sequence; `renderMarkdown` is an injection seam only
 *  (production uses the app's passive Markdown renderer). */
export function CloudConversationReader({ entry, onBack, renderMarkdown }: { entry: CloudConversationEntry; onBack: () => void; renderMarkdown?: (markdown: string) => ReactNode }) {
	const t = useT();
	const conversation = entry.conversation;
	const render = renderMarkdown ?? ((markdown: string) => <PassiveMarkdown markdown={markdown} />);
	return (
		<div data-testid="cloud-conversation-reader" className="flex flex-col">
			<div className="flex items-center gap-2 border-b border-border px-6 py-3">
				<Button type="button" variant="ghost" size="xs" onClick={onBack} data-testid="cloud-conversation-back">
					<ChevronLeftIcon className="size-3" aria-hidden />
					{t("Back to list")}
				</Button>
				<span className="ml-auto inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
					<SourceBadge platform={conversation.sourcePlatform} t={t} />
					<span>{modeLabel(t, conversation.mode)}</span>
					<span aria-hidden>·</span>
					<span>{t("Updated {when}", { when: formatWhen(conversation.updatedAt) })}</span>
				</span>
			</div>
			<div className="px-6 py-5">
				<h2 className="font-title text-2xl tracking-tight" data-testid="cloud-conversation-title">{conversation.title}</h2>
				<p className="mt-1 text-[11px] text-muted-foreground">
					{t("Read-only cloud copy · {n} messages", { n: conversation.messages.length })}
				</p>
				{conversation.messages.length === 0 && (
					<p className="mt-6 text-xs text-muted-foreground">{t("This conversation has no readable messages yet.")}</p>
				)}
				<div className="mt-5 flex flex-col gap-5" data-testid="cloud-conversation-messages">
					{conversation.messages.map((message, index) => (
						<article key={`${message.id}-${index}`} className="rounded-md border border-border/60 bg-background/40 px-4 py-3">
							<header className="mb-2 flex items-center gap-2 text-[10px] uppercase tracking-widest text-muted-foreground">
								<span className={message.role === "user" ? "text-foreground" : "text-muted-foreground"}>{message.role === "user" ? t("You") : t("Tutor")}</span>
								<span aria-hidden>·</span>
								<span>{formatWhen(message.createdAt)}</span>
							</header>
							<div className="text-sm leading-relaxed">{render(message.markdown)}</div>
						</article>
					))}
				</div>
			</div>
		</div>
	);
}
