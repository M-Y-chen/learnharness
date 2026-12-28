/**
 * Account cloud — user-facing error copy (English source → zh-CN in
 * lib/i18n/zh-CN/account.json). Every account error is rendered from its
 * stable code; raw server/network text is never shown as the primary message.
 */
import type { TranslateFunction } from "@/lib/i18n/react.tsx";

/** Deterministic local-time stamp `YYYY-MM-DD HH:mm` (no locale-dependent
 *  words, so English mode never shows Chinese and SSR/hydration cannot drift
 *  on translated month names). Returns "" for missing/invalid input. */
export function formatWhen(iso: string | null | undefined): string {
	if (!iso) return "";
	const date = new Date(iso);
	if (!Number.isFinite(date.getTime())) return "";
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function accountErrorText(t: TranslateFunction, code: string | null | undefined): string {
	switch (code) {
		case "not_configured":
			return t("Account service is not configured in this build.");
		case "network":
			return t("Cannot reach the account service. Check your network connection and try again.");
		case "rate_limited":
			return t("Too many requests. Please wait a moment and try again.");
		case "server_error":
			return t("The account service is temporarily unavailable. Please try again later.");
		case "request_failed":
			return t("The request was rejected. Please check your input and try again.");
		case "sync_failed":
			return t("Sync failed. Your local data is safe — please try again.");
		case "local_io":
			return t("Local data could not be read or written. Check disk permissions and try again.");
		case "local_conflict":
			return t("Local data changed while syncing. Please try again.");
		case "isolated_account":
			return t("This device holds local data from another account. Sign in again and confirm the switch.");
		case "not_bound":
			return t("Local data on this device is not bound to an account yet. Sign in again and choose how to proceed.");
		case "invalid_credentials":
			return t("Incorrect email or password.");
		case "email_not_confirmed":
			return t("Email is not confirmed. Confirm your email first, or ask the project owner to turn off “Confirm email” in Supabase.");
		case "email_already_registered":
			return t("This email is already registered. Try signing in instead.");
		case "weak_password":
			return t("That password is too weak. Use at least 6 characters.");
		case "invalid_email":
			return t("Please enter a valid email address.");
		case "signup_disabled":
			return t("Sign-up is disabled for this project.");
		case "email_rate_limited":
			return t("Too many emails requested. Please wait and try again.");
		case "session_expired":
			return t("Your session has expired. Please sign in again.");
		case "not_authenticated":
			return t("Please sign in again.");
		case "auth_failed":
			return t("Sign-in failed. Please try again.");
		case "profile_update_failed":
			return t("Could not update the nickname. Please try again.");
		case "vault_missing":
			return t("There is no cloud API-key vault to unlock yet.");
		case "vault_wrong_passphrase":
			return t("Incorrect sync passphrase. Your local keys and other data were not changed.");
		case "vault_unsupported":
			return t("The cloud API-key vault uses a newer format this version cannot read. Update this unofficial build before unlocking or resetting it.");
		case "vault_corrupt":
			return t("The cloud API-key vault is damaged and cannot be read. Other data is unaffected.");
		case "vault_no_local_keys":
			return t("There are no API keys on this device to re-encrypt. Add an API key under Providers first.");
		case "vault_cloud_rejected":
			return t("The cloud API-key vault kept changing during the update. Please try again.");
		case "vault_already_exists":
			return t("A cloud API-key vault already exists for this account. Unlock it with the sync passphrase, or reset the passphrase.");
		case "vault_salt_changed":
			return t("The sync passphrase was changed on another device. Enter the new passphrase to unlock the vault.");
		case "vault_not_configured":
			return t("Account service is not configured in this build.");
		case "vault_weak_passphrase":
			return t("The sync passphrase must be at least 8 characters.");
		default:
			return t("Something went wrong. Please try again.");
	}
}
