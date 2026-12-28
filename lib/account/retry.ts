/**
 * Qingxue account cloud — bounded retry helper for sync network calls.
 *
 * Retries only transient failures (network, 5xx, 429). Auth/validation/vault
 * errors are never retried here. A 429's Retry-After (capped) is honoured.
 */
import { AccountError, isRetryableAccountError } from "./errors.ts";

export interface RetryOptions {
	attempts: number;
	baseDelayMs: number;
	maxDelayMs: number;
	sleep: (ms: number) => Promise<void>;
	isRetryable: (error: unknown) => boolean;
}

export const DEFAULT_RETRY: RetryOptions = {
	attempts: 3,
	baseDelayMs: 500,
	maxDelayMs: 4000,
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	isRetryable: isRetryableAccountError,
};

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, options: Partial<RetryOptions> = {}): Promise<T> {
	const opts: RetryOptions = { ...DEFAULT_RETRY, ...options };
	const attempts = Math.max(1, Math.floor(opts.attempts));
	let lastError: unknown;
	for (let attempt = 0; attempt < attempts; attempt++) {
		try {
			return await fn(attempt);
		} catch (error) {
			lastError = error;
			if (attempt === attempts - 1 || !opts.isRetryable(error)) break;
			let delay = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** attempt);
			if (error instanceof AccountError && typeof error.retryAfterMs === "number") delay = Math.max(delay, Math.min(error.retryAfterMs, 60_000));
			await opts.sleep(delay);
		}
	}
	throw lastError;
}
