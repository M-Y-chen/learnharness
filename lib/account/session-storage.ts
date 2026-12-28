/**
 * Qingxue account cloud — session storage adapters (renderer).
 *
 * Electron: the refresh/access tokens are persisted by the MAIN process,
 * encrypted with Electron `safeStorage` (DPAPI on Windows), through the
 * narrow `window.lh.accountStorage` preload bridge. The renderer never writes
 * tokens to disk itself.
 *
 * Web fallback: localStorage (documented security trade-off; remote Web
 * deployments keep tokens in the browser only). Tests/SSR use memory.
 */
import { AccountError } from "./errors.ts";
import type { AuthSession } from "./types.ts";

export type SessionStorageKind = "safeStorage" | "localStorage" | "memory";

export interface SessionStorage {
	readonly kind: SessionStorageKind;
	read(): Promise<AuthSession | null>;
	write(session: AuthSession): Promise<void>;
	clear(): Promise<void>;
}

export const SESSION_STORAGE_KEY = "qingxue:account-session:v1";

interface AccountStorageBridge {
	available(): Promise<boolean>;
	get(): Promise<string | null>;
	set(value: string): Promise<{ ok: boolean; reason?: string }>;
	clear(): Promise<void>;
}

function bridge(): AccountStorageBridge | undefined {
	const host = globalThis as unknown as { lh?: { accountStorage?: AccountStorageBridge } };
	const candidate = host.lh?.accountStorage;
	if (!candidate || typeof candidate.get !== "function" || typeof candidate.set !== "function") return undefined;
	return candidate;
}

export function parseStoredSession(text: string | null | undefined): AuthSession | null {
	if (!text) return null;
	let parsed: unknown;
	try { parsed = JSON.parse(text); } catch { return null; }
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const raw = parsed as Record<string, unknown>;
	const v = raw.v === undefined ? 1 : raw.v;
	if (v !== 1) return null;
	if (typeof raw.accessToken !== "string" || typeof raw.refreshToken !== "string") return null;
	if (typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt)) return null;
	const user = raw.user;
	if (!user || typeof user !== "object" || Array.isArray(user)) return null;
	const u = user as Record<string, unknown>;
	if (typeof u.id !== "string" || !u.id || typeof u.email !== "string") return null;
	return {
		accessToken: raw.accessToken,
		refreshToken: raw.refreshToken,
		expiresAt: raw.expiresAt,
		user: { id: u.id, email: u.email, displayName: typeof u.displayName === "string" ? u.displayName : "" },
	};
}

function serializeSession(session: AuthSession): string {
	return JSON.stringify({ v: 1, ...session });
}

export function createMemorySessionStorage(initial: AuthSession | null = null): SessionStorage {
	let current = initial;
	return {
		kind: "memory",
		async read() { return current; },
		async write(session) { current = session; },
		async clear() { current = null; },
	};
}

export function createElectronSessionStorage(adapter: AccountStorageBridge): SessionStorage {
	return {
		kind: "safeStorage",
		async read() {
			try { return parseStoredSession(await adapter.get()); }
			catch { return null; }
		},
		async write(session) {
			const result = await adapter.set(serializeSession(session));
			if (!result || result.ok !== true) throw new AccountError("local_io", result?.reason ?? "secure storage write failed");
		},
		async clear() {
			try { await adapter.clear(); } catch { /* clearing is best effort */ }
		},
	};
}

function browserStorage(): Storage | undefined {
	try {
		if (typeof window === "undefined" || !window.localStorage) return undefined;
		return window.localStorage;
	} catch { return undefined; }
}

export function createLocalStorageSessionStorage(storage: Storage): SessionStorage {
	return {
		kind: "localStorage",
		async read() {
			try { return parseStoredSession(storage.getItem(SESSION_STORAGE_KEY)); }
			catch { return null; }
		},
		async write(session) {
			try { storage.setItem(SESSION_STORAGE_KEY, serializeSession(session)); }
			catch (error) { throw new AccountError("local_io", "localStorage unavailable", { cause: error }); }
		},
		async clear() {
			try { storage.removeItem(SESSION_STORAGE_KEY); } catch { /* best effort */ }
		},
	};
}

/** Pick the strongest available storage for this renderer. Electron's
 * safeStorage wins; a browser falls back to localStorage; SSR/tests to memory. */
export async function createRendererSessionStorage(): Promise<SessionStorage> {
	const adapter = bridge();
	if (adapter) {
		let available = false;
		try { available = await adapter.available(); } catch { available = false; }
		if (available) return createElectronSessionStorage(adapter);
	}
	const storage = browserStorage();
	return storage ? createLocalStorageSessionStorage(storage) : createMemorySessionStorage();
}
