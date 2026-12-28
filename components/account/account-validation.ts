/**
 * Qingxue account cloud — client-side form validation (pure, browser-safe).
 * Returns stable codes; the UI maps them to localized copy with static t()
 * calls (lib/i18n/zh-CN/account.json). Server-side rules remain authoritative.
 */
import type { TranslateFunction } from "@/lib/i18n/react.tsx";

export type AccountFormError =
	| "invalid_email"
	| "password_too_short"
	| "nickname_required"
	| "nickname_too_long"
	| "passphrase_required"
	| "passphrase_too_short"
	| "passphrase_mismatch"
	| "reset_ack_required";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateSignIn(email: string, password: string): AccountFormError | null {
	if (!EMAIL.test(email.trim())) return "invalid_email";
	if (password.length < 6) return "password_too_short";
	return null;
}

export function validateSignUp(email: string, password: string, nickname: string): AccountFormError | null {
	const base = validateSignIn(email, password);
	if (base) return base;
	const name = nickname.trim();
	if (!name) return "nickname_required";
	if (name.length > 60) return "nickname_too_long";
	return null;
}

export function validateUnlockPassphrase(passphrase: string): AccountFormError | null {
	if (!passphrase) return "passphrase_required";
	return null;
}

export function validateNewPassphrase(passphrase: string, confirm: string, options: { reset: boolean; acknowledged: boolean }): AccountFormError | null {
	if (passphrase.length < 8) return "passphrase_too_short";
	if (passphrase !== confirm) return "passphrase_mismatch";
	if (options.reset && !options.acknowledged) return "reset_ack_required";
	return null;
}

export function accountFormErrorText(t: TranslateFunction, error: AccountFormError): string {
	switch (error) {
		case "invalid_email": return t("Please enter a valid email address.");
		case "password_too_short": return t("Password must be at least 6 characters.");
		case "nickname_required": return t("Please enter a nickname.");
		case "nickname_too_long": return t("Nickname must be at most 60 characters.");
		case "passphrase_required": return t("Enter your sync passphrase.");
		case "passphrase_too_short": return t("The sync passphrase must be at least 8 characters.");
		case "passphrase_mismatch": return t("The passphrases do not match.");
		case "reset_ack_required": return t("Please confirm that the old cloud vault will be replaced.");
	}
}
