/**
 * Qingxue account cloud — error vocabulary (browser-safe).
 *
 * Transport, engine, vault and routes all speak these stable codes. User-facing
 * copy lives in the i18n catalogs and is chosen by the UI from the code, so no
 * account error message is ever rendered as raw English (or raw server text).
 */

export type AccountErrorCode =
	// configuration
	| "not_configured"
	// transport / sync
	| "network"
	| "rate_limited"
	| "server_error"
	| "request_failed"
	| "sync_failed"
	| "local_io"
	| "local_conflict"
	| "isolated_account"
	| "not_bound"
	// auth
	| "invalid_credentials"
	| "email_not_confirmed"
	| "email_already_registered"
	| "weak_password"
	| "invalid_email"
	| "signup_disabled"
	| "email_rate_limited"
	| "session_expired"
	| "not_authenticated"
	| "auth_failed"
	// profile
	| "profile_update_failed"
	// vault
	| "vault_missing"
	| "vault_wrong_passphrase"
	| "vault_unsupported"
	| "vault_corrupt"
	| "vault_no_local_keys"
	| "vault_cloud_rejected"
	| "vault_already_exists"
	| "vault_salt_changed"
	| "vault_not_configured"
	| "vault_weak_passphrase"
	// generic
	| "unknown";

const ACCOUNT_ERROR_CODES: ReadonlySet<string> = new Set<AccountErrorCode>([
	"not_configured", "network", "rate_limited", "server_error", "request_failed", "sync_failed", "local_io", "local_conflict",
	"isolated_account", "not_bound", "invalid_credentials", "email_not_confirmed", "email_already_registered", "weak_password",
	"invalid_email", "signup_disabled", "email_rate_limited", "session_expired", "not_authenticated", "auth_failed",
	"profile_update_failed", "vault_missing", "vault_wrong_passphrase", "vault_unsupported", "vault_corrupt", "vault_no_local_keys",
	"vault_cloud_rejected", "vault_already_exists", "vault_salt_changed", "vault_not_configured", "vault_weak_passphrase", "unknown",
]);

export function isAccountErrorCode(value: unknown): value is AccountErrorCode {
	return typeof value === "string" && ACCOUNT_ERROR_CODES.has(value);
}

export interface AccountErrorOptions {
	status?: number;
	retryAfterMs?: number;
	/** Internal debugging detail. Never shown to users as the primary message. */
	detail?: string;
	cause?: unknown;
}

export class AccountError extends Error {
	readonly code: AccountErrorCode;
	readonly status?: number;
	readonly retryAfterMs?: number;
	readonly detail?: string;
	constructor(code: AccountErrorCode, message?: string, options: AccountErrorOptions = {}) {
		super(message ?? code, options.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "AccountError";
		this.code = code;
		this.status = options.status;
		this.retryAfterMs = options.retryAfterMs;
		this.detail = options.detail;
	}
}

export function accountErrorCode(error: unknown): AccountErrorCode {
	if (error instanceof AccountError) return error.code;
	return "unknown";
}

export function isAccountError(error: unknown, ...codes: AccountErrorCode[]): error is AccountError {
	return error instanceof AccountError && (codes.length === 0 || codes.includes(error.code));
}

/** Whether an operation is worth retrying automatically. Auth failures,
 * validation failures and vault failures are not. */
export function isRetryableAccountError(error: unknown): boolean {
	if (!(error instanceof AccountError)) {
		// A bare fetch TypeError ("Failed to fetch") is a network failure.
		return error instanceof TypeError;
	}
	if (error.code === "network" || error.code === "server_error" || error.code === "rate_limited" || error.code === "request_failed") return true;
	if (error.status !== undefined && error.status >= 500) return true;
	return false;
}

export function toAccountError(error: unknown, fallback: AccountErrorCode = "unknown"): AccountError {
	if (error instanceof AccountError) return error;
	if (error instanceof TypeError) return new AccountError("network", error.message, { cause: error });
	return new AccountError(fallback, error instanceof Error ? error.message : String(error), { cause: error });
}
