"use client";

/**
 * Qingxue account cloud — sidebar account entry (always visible, easy to find).
 *
 * Signed out it reads "Account" and opens Settings → Account & sync. Signed in
 * it shows the nickname (or email) with a small sync-state dot and opens the
 * same section. The settings entry right below stays unchanged.
 */
import { CloudIcon } from "lucide-react";
import { useT } from "@/lib/i18n/react.tsx";
import { useSettingsDialog } from "@/components/settings/settings-dialog.tsx";
import { useAccount } from "./account-context.tsx";

export function AccountSidebarEntry() {
	const { state, actions } = useAccount();
	const { open } = useSettingsDialog();
	const t = useT();
	const user = state.user;
	const pending = state.pendingChoice !== null;
	const sync = state.sync.status;
	const label = user ? (user.displayName || user.email) : t("Account");
	const title = pending
		? t("Finish signing in")
		: !user
			? t("Account & sync")
			: state.config.configured === false
				? t("Account & sync")
				: state.reloadRecommended
					? t("Reload recommended")
					: t("Account & sync");
	const dotClass = sync === "syncing"
		? "bg-warning animate-pulse"
		: sync === "error"
			? "bg-error"
			: sync === "offline"
				? "bg-muted-foreground"
				: "bg-success";
	return (
		<div className="px-3 pt-1">
			<button
				type="button"
				onClick={() => { if (state.config.configured === false && user) actions.reloadApp(); open("account"); }}
				data-testid="account-entry"
				title={title}
				aria-label={t("Account & sync")}
				className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
			>
				<CloudIcon className="size-3 shrink-0" aria-hidden />
				<span className="min-w-0 flex-1 truncate text-left">{label}</span>
				{user && <span className={`size-1.5 shrink-0 rounded-full ${pending ? "bg-warning" : dotClass}`} aria-hidden data-testid="account-sync-dot" />}
			</button>
		</div>
	);
}
