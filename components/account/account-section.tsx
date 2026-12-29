"use client";

/**
 * Account cloud — "Account & sync" settings section.
 *
 * Local-first and optional: signed out, everything local keeps working and
 * no account UI blocks the app. Signed in, this surface offers profile
 * (nickname/email), sync status + "Sync now", the separate E2E API-key vault
 * (set / unlock / reset passphrase), the read-only cloud-conversation reader,
 * account data/privacy notes and sign-out.
 *
 * All copy is English source text passed through useT(); zh-CN lives in
 * lib/i18n/zh-CN/account.json. Error messages come from stable error codes
 * via accountErrorText, never from raw server/network text.
 */
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { AlertTriangleIcon, CloudIcon, KeyRoundIcon, LockIcon, LogOutIcon, MessagesSquareIcon, RefreshCwIcon, ShieldCheckIcon, UserRoundIcon } from "lucide-react";
import { SettingsSection } from "@/components/settings/controls.tsx";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useT } from "@/lib/i18n/react.tsx";
import { useAccount } from "./account-context.tsx";
import { accountErrorText, formatWhen } from "./account-copy.ts";
import { accountFormErrorText, validateNewPassphrase, validateSignIn, validateSignUp, validateUnlockPassphrase, type AccountFormError } from "./account-validation.ts";
import { CloudConversations } from "./cloud-conversations.tsx";

function Card({ children, testid, tone = "default" }: { children: ReactNode; testid?: string; tone?: "default" | "danger" }) {
	return (
		<div
			data-testid={testid}
			className={`rounded-md border px-4 py-3 ${tone === "danger" ? "border-error/40 bg-error/5" : "border-border/70 bg-background/40"}`}
		>
			{children}
		</div>
	);
}

function Notice({ tone, children, testid }: { tone: "info" | "error" | "warning"; children: ReactNode; testid?: string }) {
	const classes = tone === "error"
		? "border-error/40 text-error bg-error/5"
		: tone === "warning"
			? "border-warning/50 text-warning bg-warning/5"
			: "border-border/70 text-muted-foreground bg-muted/30";
	return (
		<div role={tone === "info" ? "status" : "alert"} data-testid={testid} className={`flex items-start gap-2 rounded-sm border px-3 py-2 text-xs ${classes}`}>
			{tone !== "info" && <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />}
			<div className="min-w-0 flex-1">{children}</div>
		</div>
	);
}

export function AccountSection() {
	const { state, actions } = useAccount();
	const t = useT();
	const [view, setView] = useState<"account" | "conversations">("account");

	if (view === "conversations") {
		return (
			<div data-testid="section-account-conversations">
				<CloudConversations onBack={() => setView("account")} />
			</div>
		);
	}

	return (
		<SettingsSection title={t("Account & sync")} testid="section-account">
			{!state.ready && (
				<p className="text-xs text-muted-foreground" data-testid="account-loading">{t("Loading account…")}</p>
			)}
			{state.ready && !state.config.configured && (
				<Card testid="account-not-configured">
					<p className="text-xs text-foreground">{accountErrorText(t, "not_configured")}</p>
					<p className="mt-2 text-[11px] text-muted-foreground">
						{t("Set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY (or NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) when building, or run `node scripts/account-config.mjs --from-env` before the build so the public config is embedded. Use only the anon or publishable key — never a service_role key. Local features keep working without an account.")}
					</p>
				</Card>
			)}
			{state.ready && state.config.configured && state.pendingChoice && <PendingChoicePanel />}
			{state.ready && state.config.configured && !state.pendingChoice && !state.user && <SignedOutPanel />}
			{state.ready && state.config.configured && !state.pendingChoice && state.user && (
				<>
					<ProfileCard />
					<SyncCard />
					<VaultCard />
					<Card>
						<button
							type="button"
							data-testid="account-open-conversations"
							onClick={() => setView("conversations")}
							className="flex w-full items-center justify-between gap-2 rounded-sm text-left text-sm transition-colors hover:text-foreground"
						>
							<span className="flex items-center gap-2">
								<MessagesSquareIcon className="size-3.5 text-muted-foreground" aria-hidden />
								{t("Cloud conversations")}
							</span>
							<span className="text-[11px] text-muted-foreground">
								{state.cloudConversations ? t("{n} conversations", { n: state.cloudConversations.length }) : t("Read-only")}
							</span>
						</button>
						<p className="mt-2 text-[11px] text-muted-foreground">
							{t("Read-only copies of sessions synced from your computers and phones. Nothing here changes the original session on the other device.")}
						</p>
					</Card>
					<SecurityNote />
					<div className="flex items-center gap-2">
						<Button type="button" variant="outline" size="sm" onClick={() => void actions.signOut()} data-testid="account-sign-out">
							<LogOutIcon className="size-3.5" aria-hidden />
							{t("Sign out")}
						</Button>
						<span className="text-[11px] text-muted-foreground">{t("Local data stays on this device and remains bound to this account.")}</span>
					</div>
				</>
			)}
		</SettingsSection>
	);
}

// ── Not-yet-bound session: first-login merge / account-switch confirmation ──

function PendingChoicePanel() {
	const { state, actions } = useAccount();
	const t = useT();
	const choice = state.pendingChoice!;
	const busy = state.choiceBusy;
	const counts = (
		<ul className="mt-2 grid grid-cols-1 gap-0.5 text-[11px] text-muted-foreground">
			<li>{t("Sessions: {n}", { n: choice.local.chats })}</li>
			<li>{t("Graph files: {n}", { n: choice.local.graphFiles })}</li>
			{choice.local.reviewItems > 0 && <li data-testid="account-local-review-items">{t("Review items: {n}", { n: choice.local.reviewItems })}</li>}
			{choice.local.hasReviewSettings && <li data-testid="account-local-review-settings">{t("Saved review settings")}</li>}
			{choice.local.reviewUnreadable && (
				<li data-testid="account-local-review-unreadable" className="text-error">
					{t("Review data on this device could not be read. It is kept untouched and will not be merged.")}
				</li>
			)}
			{choice.local.hasSettings && <li>{t("Saved settings")}</li>}
			{choice.local.hasSecrets && <li>{t("API keys on this device")}</li>}
		</ul>
	);

	if (choice.kind === "switch-account") {
		return (
			<Card testid="account-pending-choice" tone="danger">
				<h3 className="flex items-center gap-2 text-sm">
					<AlertTriangleIcon className="size-4 text-error" aria-hidden />
					{t("This device already holds another account's local data")}
				</h3>
				<p className="mt-2 text-xs text-muted-foreground">
					{t("This device's local data belongs to {email}.", { email: choice.boundEmail ?? t("another account") })}
				</p>
				<p className="mt-2 text-xs text-muted-foreground">
					{t("To sign in as {email}, the previous account's local data on this device must be cleared first: sessions, graph files, settings, API keys, review items, review settings and sync state. Data already in the previous account's cloud is not affected, and the old local data will never be uploaded to the new account.", { email: choice.user.email })}
				</p>
				<div className="mt-3 flex flex-wrap items-center gap-2">
					<Button type="button" variant="destructive" size="sm" disabled={busy} onClick={() => void actions.confirmPendingChoice("clear")} data-testid="account-choice-confirm">
						{t("Clear local data and continue")}
					</Button>
					<Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void actions.cancelPendingChoice()} data-testid="account-choice-cancel">
						{t("Cancel sign-in")}
					</Button>
				</div>
				{state.authError && (
					<p role="alert" className="mt-2 text-xs text-error" data-testid="account-choice-error">{accountErrorText(t, state.authError)}</p>
				)}
			</Card>
		);
	}

	return (
		<Card testid="account-pending-choice">
			<h3 className="text-sm">{t("Merge this device's data into your account?")}</h3>
			<p className="mt-2 text-xs text-muted-foreground">
				{t("Signed in as {email}. This computer already has local data that is not bound to an account yet:", { email: choice.user.email })}
			</p>
			{counts}
			<p className="mt-2 text-xs text-muted-foreground">
				{t("Merging keeps both this device's data and anything already in the account's cloud. Older and newer copies are reconciled per record, so newer work on either side wins. This is the recommended choice.")}
			</p>
			<div className="mt-3 flex flex-wrap items-center gap-2">
				<Button type="button" size="sm" disabled={busy} onClick={() => void actions.confirmPendingChoice("merge")} data-testid="account-choice-merge">
					{t("Merge local data")}
				</Button>
				<Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void actions.confirmPendingChoice("clear")} data-testid="account-choice-clear">
					{t("Clear local data and use the cloud copy only")}
				</Button>
				<Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void actions.cancelPendingChoice()} data-testid="account-choice-cancel">
					{t("Cancel sign-in")}
				</Button>
			</div>
			<p className="mt-2 text-[11px] text-muted-foreground">
				{t("Clearing deletes this device's sessions, graph files, settings, API keys, review items and review settings before pulling the cloud copy. The cloud copy stays intact.")}
			</p>
			{state.authError && (
				<p role="alert" className="mt-2 text-xs text-error" data-testid="account-choice-error">{accountErrorText(t, state.authError)}</p>
			)}
		</Card>
	);
}

// ── Signed out: login / register ───────────────────────────────────────────

function SignedOutPanel() {
	const { state, actions } = useAccount();
	const t = useT();
	const [mode, setMode] = useState<"signin" | "signup">("signin");
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const [nickname, setNickname] = useState("");
	const [formError, setFormError] = useState<AccountFormError | null>(null);
	const busy = state.authBusy;

	function switchMode(next: "signin" | "signup"): void {
		setMode(next);
		setFormError(null);
		actions.clearAuthError();
	}

	function submit(event: FormEvent): void {
		event.preventDefault();
		setFormError(null);
		const trimmedEmail = email.trim();
		if (mode === "signup") {
			const error = validateSignUp(trimmedEmail, password, nickname);
			if (error) { setFormError(error); return; }
			void actions.signUp({ email: trimmedEmail, password, displayName: nickname.trim() });
			return;
		}
		const error = validateSignIn(trimmedEmail, password);
		if (error) { setFormError(error); return; }
		void actions.signIn(trimmedEmail, password);
	}

	const errorText = formError ? accountFormErrorText(t, formError) : state.authError ? accountErrorText(t, state.authError) : null;

	return (
		<Card testid="account-signed-out">
			<p className="text-xs text-muted-foreground">
				{t("Sign in to sync sessions, settings, the knowledge graph and end-to-end encrypted API keys across your computer and phone. Local features keep working without an account.")}
			</p>
			{state.authNotice === "confirmation_required" && (
				<Notice tone="info" testid="account-confirmation-notice">
					{t("Check your email to confirm your account, then sign in here. If the project has “Confirm email” turned off, you can sign in right away.")}
				</Notice>
			)}
			{state.authNotice === "session_expired" && (
				<Notice tone="warning" testid="account-session-expired">{accountErrorText(t, "session_expired")}</Notice>
			)}
			<div className="mt-1 flex gap-1" role="tablist" aria-label={t("Account")}>
				{(["signin", "signup"] as const).map(value => (
					<button
						key={value}
						type="button"
						role="tab"
						aria-selected={mode === value}
						data-testid={`account-tab-${value}`}
						onClick={() => switchMode(value)}
						className={`rounded-sm px-2.5 py-1 text-xs transition-colors ${mode === value ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"}`}
					>
						{value === "signin" ? t("Sign in") : t("Create account")}
					</button>
				))}
			</div>
			<form onSubmit={submit} className="flex flex-col gap-2" data-testid="account-form" noValidate>
				<label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
					{t("Email")}
					<Input type="email" value={email} onChange={event => setEmail(event.target.value)} placeholder={t("you@example.com")} autoComplete="email" data-testid="account-email" disabled={busy} />
				</label>
				{mode === "signup" && (
					<label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
						{t("Nickname")}
						<Input type="text" value={nickname} onChange={event => setNickname(event.target.value)} placeholder={t("How should we call you?")} autoComplete="nickname" maxLength={60} data-testid="account-nickname" disabled={busy} />
					</label>
				)}
				<label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
					{t("Password")}
					<Input
						type="password"
						value={password}
						onChange={event => setPassword(event.target.value)}
						placeholder={mode === "signup" ? t("At least 6 characters") : t("Your password")}
						autoComplete={mode === "signup" ? "new-password" : "current-password"}
						data-testid="account-password"
						disabled={busy}
					/>
				</label>
				{errorText && <p role="alert" className="text-xs text-error" data-testid="account-auth-error">{errorText}</p>}
				<div className="mt-1 flex flex-wrap items-center gap-2">
					<Button type="submit" size="sm" disabled={busy} data-testid="account-submit">
						{busy ? t("Please wait…") : mode === "signup" ? t("Create account") : t("Sign in")}
					</Button>
					<span className="text-[11px] text-muted-foreground">{t("Forgot your password? Ask the project owner to reset it in Supabase.")}</span>
				</div>
			</form>
			{mode === "signup" && (
				<p className="text-[11px] text-muted-foreground">
					{t("If “Confirm email” is enabled in the Supabase project, you will need to confirm your email before signing in. Turning it off is recommended for a personal project.")}
				</p>
			)}
			<p className="text-[11px] text-muted-foreground">
				{t("Your account lives in the Supabase project configured for this build. Local data stays on this device until you sign in and choose to merge it. The account password is only sent to Supabase Auth — it is never stored or used as the API-key sync passphrase.")}
			</p>
		</Card>
	);
}

// ── Profile ────────────────────────────────────────────────────────────────

function ProfileCard() {
	const { state, actions } = useAccount();
	const t = useT();
	const user = state.user!;
	const [name, setName] = useState(user.displayName);
	useEffect(() => { setName(user.displayName); }, [user.id, user.displayName]);
	const trimmed = name.trim();
	const dirty = trimmed !== user.displayName.trim();
	const initial = (user.displayName || user.email || "?").trim().slice(0, 1).toUpperCase();

	function submit(event: FormEvent): void {
		event.preventDefault();
		if (!trimmed || !dirty || state.profileBusy) return;
		void actions.updateDisplayName(trimmed);
	}

	return (
		<Card testid="account-profile">
			<div className="flex items-start gap-3">
				<div aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent text-sm font-medium text-foreground">{initial || <UserRoundIcon className="size-4" />}</div>
				<div className="min-w-0 flex-1">
					<p className="truncate text-sm" data-testid="account-display-name">{user.displayName || t("(no nickname)")}</p>
					<p className="truncate text-xs text-muted-foreground" data-testid="account-email-display">{user.email}</p>
				</div>
			</div>
			<form onSubmit={submit} className="mt-3 flex flex-wrap items-end gap-2">
				<label className="flex min-w-40 flex-1 flex-col gap-1 text-[11px] text-muted-foreground">
					{t("Nickname")}
					<Input
						type="text"
						value={name}
						onChange={event => { setName(event.target.value); actions.clearProfileStatus(); }}
						maxLength={60}
						data-testid="account-nickname-input"
						disabled={state.profileBusy}
					/>
				</label>
				<Button type="submit" size="sm" variant="outline" disabled={state.profileBusy || !dirty || !trimmed} data-testid="account-save-nickname">
					{state.profileBusy ? t("Saving…") : t("Save")}
				</Button>
			</form>
			{state.profileError && <p role="alert" className="mt-1 text-xs text-error" data-testid="account-profile-error">{accountErrorText(t, state.profileError)}</p>}
			{state.profileSaved && !dirty && <p role="status" className="mt-1 text-xs text-success" data-testid="account-profile-saved">{t("Nickname saved.")}</p>}
		</Card>
	);
}

// ── Sync status ────────────────────────────────────────────────────────────

function SyncCard() {
	const { state, actions } = useAccount();
	const t = useT();
	const { sync } = state;
	const syncing = sync.status === "syncing";
	const statusText = sync.status === "syncing"
		? t("Syncing…")
		: sync.status === "success"
			? t("Synced")
			: sync.status === "offline"
				? t("Offline")
				: sync.status === "error"
					? t("Sync failed")
					: sync.status === "disabled"
						? t("Sync unavailable")
						: t("Not synced yet");
	const errorText = sync.errorCode ? accountErrorText(t, sync.errorCode) : null;
	const result = sync.lastResult;
	// Sessions/graph/conversations keep the original summary line; review
	// items + review settings get their own lines so an existing summary's
	// wording stays unchanged when the review queue was not involved.
	const legacyActivity = result !== null && (result.chatsPulled + result.chatsPushed + result.graphPulled + result.graphPushed + result.conversationsPushed) > 0;
	const reviewItemsActivity = result !== null && (result.reviewItemsPulled + result.reviewItemsPushed) > 0;
	const reviewActivity = result !== null && (reviewItemsActivity || result.reviewSettingsPulled);
	const hasResult = legacyActivity || reviewActivity;

	return (
		<Card testid="account-sync">
			<div className="flex flex-wrap items-center gap-2">
				<CloudIcon className="size-3.5 text-muted-foreground" aria-hidden />
				<span className="text-sm" data-testid="account-sync-status" data-status={sync.status}>{statusText}</span>
				<span className="ml-auto text-[11px] text-muted-foreground" data-testid="account-last-synced">
					{sync.lastSyncedAt ? t("Last synced: {when}", { when: formatWhen(sync.lastSyncedAt) }) : t("Never synced")}
				</span>
				<Button
					type="button"
					size="sm"
					variant="outline"
					disabled={syncing || sync.pending}
					onClick={() => void actions.syncNow()}
					data-testid="account-sync-now"
				>
					<RefreshCwIcon className={syncing ? "size-3.5 animate-spin" : "size-3.5"} aria-hidden />
					{syncing ? t("Syncing…") : t("Sync now")}
				</Button>
			</div>
			{errorText && (
				<Notice tone={sync.status === "offline" ? "warning" : "error"} testid="account-sync-error">
					<span className="min-w-0 flex-1">{errorText}</span>
					{sync.status !== "offline" && (
						<button type="button" className="ml-2 shrink-0 underline" onClick={() => void actions.syncNow()} data-testid="account-sync-retry">{t("Retry")}</button>
					)}
				</Notice>
			)}
			{sync.pending && <p className="text-[11px] text-muted-foreground">{t("Another sync is queued and will run right after this one.")}</p>}
			{hasResult && result && (
				<div className="flex flex-col gap-0.5 text-[11px] text-muted-foreground" data-testid="account-sync-result">
					{legacyActivity && (
						<p>
							{t("Last sync: {chatsPulled} sessions pulled, {chatsPushed} pushed, {graphPulled} graph files pulled, {conversationsPushed} conversations uploaded.", {
								chatsPulled: result.chatsPulled,
								chatsPushed: result.chatsPushed,
								graphPulled: result.graphPulled,
								conversationsPushed: result.conversationsPushed,
							})}
						</p>
					)}
					{reviewItemsActivity && (
						<p data-testid="account-sync-result-review">
							{t("Review items: {pulled} pulled, {pushed} pushed.", { pulled: result.reviewItemsPulled, pushed: result.reviewItemsPushed })}
						</p>
					)}
					{result.reviewSettingsPulled && (
						<p data-testid="account-sync-result-review-settings">{t("Review settings updated from the cloud.")}</p>
					)}
				</div>
			)}
			{result !== null && result.conflicts > 0 && (
				<Notice tone="warning" testid="account-sync-conflicts">
					<span>{t("Some records could not be applied in this pass. Your local data is kept and they will be retried on the next sync.")}</span>
				</Notice>
			)}
			{sync.appliedSettings && (
				<Notice tone="info" testid="account-settings-applied">
					<span>{t("Cloud settings were applied. Reload the app to make language, appearance and other settings effective.")}</span>
					<Button type="button" size="xs" variant="outline" className="ml-2" onClick={() => actions.reloadApp()} data-testid="account-reload">
						{t("Reload")}
					</Button>
				</Notice>
			)}
			{state.reloadRecommended && (
				<Notice tone="warning" testid="account-reload-recommended">
					<span>{t("Local data was cleared for the account switch. Reload the app to refresh every view.")}</span>
					<Button type="button" size="xs" variant="outline" className="ml-2" onClick={() => actions.reloadApp()} data-testid="account-reload-after-switch">
						{t("Reload")}
					</Button>
				</Notice>
			)}
			<p className="text-[11px] text-muted-foreground">
				{t("Synced: this device's sessions, non-sensitive settings (device paths and API keys excluded), knowledge-graph text files (local source paths excluded), and the review queue with quiz defaults and per-knowledge-point overrides. Settings changed on another device are reconciled per record; newer work wins.")}
			</p>
			<p className="text-[11px] text-muted-foreground">
				{t("Automatic sync runs after sign-in, shortly after local changes, every 45 seconds while the window is visible, and when you click Sync now.")}
			</p>
		</Card>
	);
}

// ── E2E API-key vault ──────────────────────────────────────────────────────

function VaultCard() {
	const { state, actions } = useAccount();
	const t = useT();
	const vault = state.vault;
	const [mode, setMode] = useState<"idle" | "reset">("idle");
	const [passphrase, setPassphrase] = useState("");
	const [confirm, setConfirm] = useState("");
	const [ack, setAck] = useState(false);
	const [localError, setLocalError] = useState<AccountFormError | null>(null);
	const statusKey = vault?.status ?? "none";

	useEffect(() => {
		setMode("idle");
		setPassphrase("");
		setConfirm("");
		setAck(false);
		setLocalError(null);
	}, [state.user?.id, statusKey]);

	function submitUnlock(event: FormEvent): void {
		event.preventDefault();
		setLocalError(null);
		const error = validateUnlockPassphrase(passphrase);
		if (error) { setLocalError(error); return; }
		void actions.unlockVault(passphrase).then(ok => {
			setPassphrase("");
			setConfirm("");
			setAck(false);
			if (ok) { setMode("idle"); setLocalError(null); }
		});
	}

	function submitNew(event: FormEvent, kind: "set" | "reset"): void {
		event.preventDefault();
		setLocalError(null);
		const error = validateNewPassphrase(passphrase, confirm, { reset: kind === "reset", acknowledged: ack });
		if (error) { setLocalError(error); return; }
		const run = kind === "set" ? actions.setVaultPassphrase(passphrase) : actions.resetVaultPassphrase(passphrase);
		void run.then(ok => {
			setPassphrase("");
			setConfirm("");
			setAck(false);
			if (ok) { setMode("idle"); setLocalError(null); }
		});
	}

	const errorText = localError ? accountFormErrorText(t, localError) : state.vaultError ? accountErrorText(t, state.vaultError) : null;
	const busy = state.vaultBusy;
	const status = vault?.status ?? null;

	if (!vault) {
		return (
			<Card testid="account-vault">
				<div className="flex items-center gap-2">
					<KeyRoundIcon className="size-3.5 text-muted-foreground" aria-hidden />
					<span className="text-sm">{t("API-key vault")}</span>
					<Button type="button" size="xs" variant="ghost" className="ml-auto" disabled={busy} onClick={() => void actions.refreshVault()} data-testid="account-vault-refresh">
						<RefreshCwIcon className="size-3" aria-hidden />
						{t("Refresh")}
					</Button>
				</div>
				<p className="text-[11px] text-muted-foreground" data-testid="account-vault-status">{t("Checking API-key vault status…")}</p>
				{errorText && <Notice tone="error" testid="account-vault-error">{errorText}</Notice>}
			</Card>
		);
	}

	const unlocked = status === "unlocked";
	const locked = status === "locked";
	const showReset = mode === "reset" && !unlocked;
	const busyLabel = busy ? t("Please wait…") : null;

	return (
		<Card testid="account-vault">
			<div className="flex flex-wrap items-center gap-2">
				<KeyRoundIcon className="size-3.5 text-muted-foreground" aria-hidden />
				<span className="text-sm">{t("API-key vault")}</span>
				<span className="ml-auto text-[11px] text-muted-foreground" data-testid="account-vault-status" data-vault-status={vault.status}>
					{status === "unlocked" ? t("Unlocked") : status === "locked" ? t("Locked") : status === "unsupported" ? t("Unsupported format") : t("Not set")}
				</span>
			</div>
			<p className="text-[11px] text-muted-foreground">
				{t("API keys are encrypted on this device with a sync passphrase that is separate from your login password. Only ciphertext is uploaded; the passphrase and plaintext keys are never sent to Supabase.")}
			</p>

			{status === "unsupported" && (
				<Notice tone="error" testid="account-vault-unsupported">
					{accountErrorText(t, vault.problem === "corrupt" ? "vault_corrupt" : "vault_unsupported")}
				</Notice>
			)}

			{status === "unlocked" && (
				<>
					<Notice tone="info" testid="account-vault-unlocked">
						<span>{t("API keys sync end-to-end encrypted. {n} API keys on this device.", { n: vault.localKeyCount })}</span>
					</Notice>
					{mode !== "reset" && (
						<div className="flex flex-wrap items-center gap-2">
							<Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void actions.lockVault()} data-testid="account-vault-lock">
								<LockIcon className="size-3" aria-hidden />
								{t("Lock")}
							</Button>
							<Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => setMode("reset")} data-testid="account-vault-change">
								{t("Change sync passphrase")}
							</Button>
							<span className="text-[11px] text-muted-foreground">{t("Locking clears the derived key from memory until you enter the passphrase again.")}</span>
						</div>
					)}
					{mode === "reset" && (
						<form onSubmit={event => submitNew(event, "reset")} className="flex flex-col gap-2" data-testid="account-vault-reset-form">
							<Notice tone="warning">{t("Changing the sync passphrase re-encrypts the API keys on this device under a new key and replaces the cloud vault. The old encrypted vault cannot be recovered, and other devices will need the new passphrase. Other data is not affected.")}</Notice>
							<PassphraseFields mode="new" passphrase={passphrase} confirm={confirm} onPassphrase={setPassphrase} onConfirm={setConfirm} disabled={busy} />
							<label className="flex items-start gap-2 text-[11px] text-muted-foreground">
								<input type="checkbox" checked={ack} onChange={event => setAck(event.target.checked)} data-testid="account-vault-ack" disabled={busy} className="mt-0.5" />
								<span>{t("I understand the old encrypted vault cannot be recovered.")}</span>
							</label>
							<div className="flex items-center gap-2">
								<Button type="submit" size="sm" disabled={busy || vault.localKeyCount === 0} data-testid="account-vault-submit-reset">{busyLabel ?? t("Reset sync passphrase")}</Button>
								<Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setMode("idle")}>{t("Cancel")}</Button>
							</div>
							{vault.localKeyCount === 0 && <p className="text-[11px] text-error">{accountErrorText(t, "vault_no_local_keys")}</p>}
						</form>
					)}
				</>
			)}

			{status === "not_configured" && (
				<>
					<Notice tone="info" testid="account-vault-not-configured">
						<span>{t("API keys are not synced yet. Set a sync passphrase to encrypt them end to end — the passphrase is separate from your login password and cannot be recovered if forgotten.")}</span>
					</Notice>
					{vault.localKeyCount === 0 && (
						<p className="text-[11px] text-muted-foreground">{t("No API keys on this device yet. You can set the passphrase now; keys added later sync once the vault is unlocked.")}</p>
					)}
					<form onSubmit={event => submitNew(event, "set")} className="flex flex-col gap-2" data-testid="account-vault-set-form">
						<PassphraseFields mode="new" passphrase={passphrase} confirm={confirm} onPassphrase={setPassphrase} onConfirm={setConfirm} disabled={busy} />
						<div className="flex items-center gap-2">
							<Button type="submit" size="sm" disabled={busy} data-testid="account-vault-submit-set">{busyLabel ?? t("Set sync passphrase")}</Button>
							<span className="text-[11px] text-muted-foreground">{t("You will need this passphrase on each new device to recover API keys.")}</span>
						</div>
					</form>
				</>
			)}

			{status === "locked" && (
				<>
					{vault.saltChanged && (
						<Notice tone="warning" testid="account-vault-salt-changed">{accountErrorText(t, "vault_salt_changed")}</Notice>
					)}
					<Notice tone="info" testid="account-vault-locked">
						<span>{t("API keys are end-to-end encrypted and currently locked on this device. Conversations, settings and the knowledge graph still sync normally. Enter the sync passphrase to sync API keys.")}</span>
					</Notice>
					{showReset ? (
						<form onSubmit={event => submitNew(event, "reset")} className="flex flex-col gap-2" data-testid="account-vault-reset-form">
							<Notice tone="warning">{t("Resetting replaces the cloud vault with a new one encrypted using the API keys on this device. The old encrypted vault cannot be recovered, and other devices will need the new passphrase. Other data is not affected.")}</Notice>
							<PassphraseFields mode="new" passphrase={passphrase} confirm={confirm} onPassphrase={setPassphrase} onConfirm={setConfirm} disabled={busy} />
							<label className="flex items-start gap-2 text-[11px] text-muted-foreground">
								<input type="checkbox" checked={ack} onChange={event => setAck(event.target.checked)} data-testid="account-vault-ack" disabled={busy} className="mt-0.5" />
								<span>{t("I understand the old encrypted vault cannot be recovered.")}</span>
							</label>
							<div className="flex items-center gap-2">
								<Button type="submit" size="sm" variant="destructive" disabled={busy || vault.localKeyCount === 0} data-testid="account-vault-submit-reset">{busyLabel ?? t("Reset sync passphrase")}</Button>
								<Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setMode("idle")}>{t("Cancel")}</Button>
							</div>
							{vault.localKeyCount === 0 && <p className="text-[11px] text-error">{accountErrorText(t, "vault_no_local_keys")}</p>}
						</form>
					) : (
						<form onSubmit={submitUnlock} className="flex flex-col gap-2" data-testid="account-vault-unlock-form">
							<PassphraseFields mode="unlock" passphrase={passphrase} confirm={confirm} onPassphrase={setPassphrase} onConfirm={setConfirm} disabled={busy} />
							<div className="flex flex-wrap items-center gap-2">
								<Button type="submit" size="sm" disabled={busy} data-testid="account-vault-unlock">{busyLabel ?? t("Unlock")}</Button>
								<Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setMode("reset")} data-testid="account-vault-forgot">{t("Forgot passphrase? Reset…")}</Button>
								<span className="text-[11px] text-muted-foreground">{t("Forgotten passphrase only affects API-key sync. To reset, this device needs its own API keys; otherwise unlock on a device that has them and add the new keys here.")}</span>
							</div>
						</form>
					)}
				</>
			)}

			{errorText && <Notice tone="error" testid="account-vault-error">{errorText}</Notice>}
			<p className="text-[11px] text-muted-foreground">
				{t("Envelope: PBKDF2-HMAC-SHA256 (600,000 iterations) + AES-256-GCM, with a fixed AAD — byte-compatible with the Android app. Within one passphrase, writes keep the salt and use a fresh IV; changing or resetting the passphrase generates a new salt.")}
			</p>
		</Card>
	);
}

function PassphraseFields({
	mode,
	passphrase,
	confirm,
	onPassphrase,
	onConfirm,
	disabled,
}: {
	mode: "new" | "unlock";
	passphrase: string;
	confirm: string;
	onPassphrase: (value: string) => void;
	onConfirm: (value: string) => void;
	disabled: boolean;
}) {
	const t = useT();
	return (
		<>
			<label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
				{mode === "new" ? t("New sync passphrase") : t("Sync passphrase")}
				<Input
					type="password"
					value={passphrase}
					onChange={event => onPassphrase(event.target.value)}
					placeholder={mode === "new" ? t("At least 8 characters") : t("Your sync passphrase")}
					autoComplete={mode === "new" ? "new-password" : "current-password"}
					data-testid="account-vault-passphrase"
					disabled={disabled}
				/>
			</label>
			{mode === "new" && (
				<label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
					{t("Confirm sync passphrase")}
					<Input type="password" value={confirm} onChange={event => onConfirm(event.target.value)} autoComplete="new-password" data-testid="account-vault-confirm" disabled={disabled} />
				</label>
			)}
		</>
	);
}

// ── Data / privacy / secure storage notes ──────────────────────────────────

function SecurityNote() {
	const { state } = useAccount();
	const t = useT();
	const storageNote = state.storageKind === "safeStorage"
		? t("Session tokens are protected by the operating system's secure storage (Electron safeStorage / Windows DPAPI).")
		: state.storageKind === "localStorage"
			? t("Browser mode: the sign-in session is kept in this browser's localStorage. On a Web deployment hosted on a remote server, that server could observe the sync passphrase and API keys while the vault is unlocked — prefer the Windows desktop or Android app for end-to-end API-key sync.")
			: t("Session tokens are kept in memory only for this tab.");
	return (
		<Card testid="account-security-note">
			<h3 className="flex items-center gap-2 text-xs uppercase tracking-widest text-muted-foreground">
				<ShieldCheckIcon className="size-3.5" aria-hidden />
				{t("Data and privacy")}
			</h3>
			<p className="mt-2 text-[11px] text-muted-foreground">
				{t("What leaves this device: selected sessions, sanitized settings, knowledge-graph text files (local source paths excluded), the review queue (knowledge points, FSRS state, review history, quiz/review defaults and per-knowledge-point overrides) and read-only cloud conversation copies. API keys are uploaded only as end-to-end encrypted ciphertext while the vault is unlocked. Local file paths, custom prompt overrides, OAuth credentials, device-only reminder marks and your login password are never uploaded.")}
			</p>
			<p className="mt-1 text-[11px] text-muted-foreground" data-testid="account-storage-note">{storageNote}</p>
			{state.persistFailed && (
				<Notice tone="warning" testid="account-persist-warning">{t("The sign-in session could not be saved to secure storage, so you may need to sign in again next time.")}</Notice>
			)}
			<p className="mt-1 text-[11px] text-muted-foreground">
				{t("A Web deployment hosted on a remote server can see the page's code and, while the vault is unlocked, the sync passphrase and plaintext keys. End-to-end API-key sync is designed for the Windows desktop app and the Android app, where the passphrase and keys stay on your devices.")}
			</p>
		</Card>
	);
}
