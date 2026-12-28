/**
 * Qingxue account cloud — auth manager (renderer).
 *
 * Owns the access/refresh session, persists it through the chosen storage
 * adapter (safeStorage in Electron, localStorage in a browser), refreshes
 * access tokens before expiry and on a REST 401, and exposes stable
 * AccountError codes for the UI.
 *
 * The account password is only ever passed to Supabase Auth; it is never
 * stored, hashed or logged. The sync passphrase is a completely separate
 * secret handled by the vault module.
 */
import { AccountError } from "./errors.ts";
import type { AuthSession, AccountUser, ProfileRow } from "./types.ts";
import type { SupabaseTransport } from "./supabase-rest.ts";
import type { SessionStorage, SessionStorageKind } from "./session-storage.ts";

export interface AuthManagerDeps {
	transport: SupabaseTransport;
	storage: SessionStorage;
	now?: () => number;
	/** Refresh this long before the access token expires. */
	refreshWindowMs?: number;
}

export type SignUpResult =
	| { status: "signed_in"; user: AccountUser }
	| { status: "confirmation_required"; user: AccountUser | null };

export const DISPLAY_NAME_MAX = 60;

export class AuthManager {
	private readonly transport: SupabaseTransport;
	private readonly storage: SessionStorage;
	private readonly now: () => number;
	private readonly refreshWindowMs: number;
	private session: AuthSession | null = null;
	private inflightRefresh: Promise<AccountUser> | null = null;
	/** True when a token was obtained but could not be persisted (e.g. the OS
	 *  secure store failed): the session works for this run only. */
	persistFailed = false;

	constructor(deps: AuthManagerDeps) {
		this.transport = deps.transport;
		this.storage = deps.storage;
		this.now = deps.now ?? (() => Date.now());
		this.refreshWindowMs = deps.refreshWindowMs ?? 60_000;
	}

	get storageKind(): SessionStorageKind {
		return this.storage.kind;
	}

	getUser(): AccountUser | null {
		return this.session?.user ?? null;
	}

	getSession(): AuthSession | null {
		return this.session;
	}

	private async persist(): Promise<void> {
		if (!this.session) return;
		try {
			await this.storage.write(this.session);
			this.persistFailed = false;
		} catch {
			// Never fail a successful sign-in because the persistence layer
			// hiccuped; the UI surfaces the warning via `persistFailed`.
			this.persistFailed = true;
		}
	}

	private async adopt(session: AuthSession): Promise<AccountUser> {
		this.session = session;
		await this.persist();
		return session.user;
	}

	/** Read the stored session; refresh if it is at/near expiry. A network
	 *  failure keeps the stored session (offline, still "signed in"); a
	 *  rejected refresh token clears it and returns null. */
	async restore(): Promise<AccountUser | null> {
		let stored: AuthSession | null = null;
		try { stored = await this.storage.read(); } catch { stored = null; }
		if (!stored) return null;
		this.session = stored;
		if (this.now() + this.refreshWindowMs >= stored.expiresAt) {
			try {
				return await this.refresh();
			} catch (error) {
				if (error instanceof AccountError && error.code === "session_expired") return null;
				if (error instanceof AccountError && (error.code === "not_configured" || error.code === "network" || error.code === "server_error" || error.code === "rate_limited")) return stored.user;
				return stored.user;
			}
		}
		return stored.user;
	}

	async signUp(input: { email: string; password: string; displayName: string }): Promise<SignUpResult> {
		const displayName = input.displayName.trim();
		if (displayName.length > DISPLAY_NAME_MAX) throw new AccountError("request_failed", "display name too long");
		const result = await this.transport.signUp({ email: input.email.trim(), password: input.password, displayName });
		if (result.session) {
			const user = await this.adopt(result.session);
			return { status: "signed_in", user };
		}
		return { status: "confirmation_required", user: result.user };
	}

	async signIn(email: string, password: string): Promise<AccountUser> {
		const session = await this.transport.signInWithPassword(email.trim(), password);
		return this.adopt(session);
	}

	/** Single-flight refresh. A rejected refresh token is terminal (clears the
	 *  session); transient network/server errors keep the session intact. */
	async refresh(): Promise<AccountUser> {
		if (this.inflightRefresh) return this.inflightRefresh;
		const run = (async (): Promise<AccountUser> => {
			const current = this.session;
			if (!current) throw new AccountError("session_expired");
			try {
				const next = await this.transport.refresh(current.refreshToken);
				this.session = next;
				await this.persist();
				return next.user;
			} catch (error) {
				if (error instanceof AccountError && (error.code === "session_expired" || error.code === "invalid_credentials")) {
					await this.clearSession();
					throw new AccountError("session_expired", "refresh token rejected", { status: error.status, cause: error });
				}
				throw error;
			}
		})();
		this.inflightRefresh = run;
		try {
			return await run;
		} finally {
			if (this.inflightRefresh === run) this.inflightRefresh = null;
		}
	}

	/** A valid access token, refreshing first when it is about to expire. */
	async getAccessToken(): Promise<string> {
		const current = this.session;
		if (!current) throw new AccountError("not_authenticated");
		if (this.now() + this.refreshWindowMs >= current.expiresAt) {
			await this.refresh();
			const refreshed = this.session;
			if (!refreshed) throw new AccountError("session_expired");
			return refreshed.accessToken;
		}
		return current.accessToken;
	}

	/** Run a REST call with the current access token; on a 401 refresh once
	 *  and retry. Any still-rejected token becomes `session_expired`. */
	async withAuthRetry<T>(fn: (accessToken: string) => Promise<T>): Promise<T> {
		const token = await this.getAccessToken();
		try {
			return await fn(token);
		} catch (error) {
			if (error instanceof AccountError && error.code === "not_authenticated") {
				try {
					await this.refresh();
				} catch (refreshError) {
					if (refreshError instanceof AccountError && refreshError.code === "session_expired") throw refreshError;
					throw error;
				}
				const fresh = this.session?.accessToken;
				if (!fresh) throw new AccountError("session_expired");
				try {
					return await fn(fresh);
				} catch (retryError) {
					if (retryError instanceof AccountError && retryError.code === "not_authenticated") throw new AccountError("session_expired", "access token rejected after refresh", { cause: retryError });
					throw retryError;
				}
			}
			throw error;
		}
	}

	/** Refresh the profile row (display name) from the server; best effort. */
	async refreshProfile(): Promise<AccountUser> {
		const current = this.session;
		if (!current) throw new AccountError("not_authenticated");
		let profile: ProfileRow | null = null;
		try {
			profile = await this.withAuthRetry(token => this.transport.getProfile(token, current.user.id));
		} catch (error) {
			if (!(error instanceof AccountError) || error.code !== "request_failed") throw error;
		}
		let user: AccountUser | null = profile ? {
			id: current.user.id,
			email: profile.email || current.user.email,
			displayName: (profile.display_name ?? "").trim() || current.user.displayName || (profile.email || current.user.email).split("@")[0] || "",
		} : null;
		if (!user) {
			// Profile row missing: fall back to the auth user (metadata has the signup nickname).
			user = await this.withAuthRetry(token => this.transport.getUser(token));
		}
		const merged = { ...current.user, email: user.email || current.user.email, displayName: user.displayName || current.user.displayName };
		this.session = { ...current, user: merged };
		await this.persist();
		return merged;
	}

	async updateDisplayName(rawName: string): Promise<AccountUser> {
		const current = this.session;
		if (!current) throw new AccountError("not_authenticated");
		const displayName = rawName.replace(/\s+/g, " ").trim();
		if (!displayName) throw new AccountError("request_failed", "display name cannot be empty");
		if (displayName.length > DISPLAY_NAME_MAX) throw new AccountError("request_failed", "display name too long");
		try {
			await this.withAuthRetry(token => this.transport.updateDisplayName(token, current.user.id, displayName, current.user.email));
		} catch (error) {
			if (error instanceof AccountError && error.code === "not_authenticated") throw new AccountError("session_expired", "access token rejected", { cause: error });
			throw new AccountError("profile_update_failed", error instanceof Error ? error.message : String(error), { status: error instanceof AccountError ? error.status : undefined, cause: error });
		}
		const user = { ...current.user, displayName };
		this.session = { ...current, user };
		await this.persist();
		return user;
	}

	/** End the session. The server logout is best effort; local tokens are
	 *  always removed (including from safeStorage/localStorage). */
	async signOut(): Promise<void> {
		const current = this.session;
		if (current?.accessToken) {
			try { await this.transport.signOut(current.accessToken); } catch { /* local sign-out still proceeds */ }
		}
		await this.clearSession();
	}

	/** Forget all local auth state without calling the server. */
	async clearSession(): Promise<void> {
		this.session = null;
		this.inflightRefresh = null;
		try { await this.storage.clear(); } catch { /* best effort */ }
	}
}
