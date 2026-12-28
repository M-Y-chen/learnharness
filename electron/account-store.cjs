"use strict";

/**
 * Qingxue account cloud — secure account-session storage (Electron main).
 *
 * The renderer's Supabase access/refresh tokens are persisted ONLY through
 * this narrow IPC surface. Main encrypts the session JSON with Electron
 * `safeStorage` (Windows DPAPI; Keychain on macOS; libsecret/kwallet on Linux)
 * and writes `userData/account-session.bin` with mode 0600. The renderer never
 * receives the OS key, and no token is ever logged. When the OS secure store is
 * unavailable the renderer is told so and falls back to localStorage (documented).
 *
 * Channel names are mirrored in electron/preload.cjs — keep them in sync.
 */
const fs = require("node:fs");
const path = require("node:path");

const FILE_NAME = "account-session.bin";
const MAX_SESSION_BYTES = 64 * 1024;

/** Sender must be the trusted window's main frame at its exact app origin
 *  (same rule as the other desktop IPC surfaces; kept local so this module has
 *  no dependency on the ChatGPT bridge). */
function trustedSender(event, origin, BrowserWindow) {
	try {
		const win = BrowserWindow.fromWebContents(event.sender);
		return !!win && event.senderFrame === event.sender.mainFrame && new URL(event.senderFrame.url).origin === origin;
	} catch {
		return false;
	}
}

/**
 * Register the lh:account-storage:* IPC handlers. Only the trusted app window
 * (same window set and main-frame origin checks as other desktop IPC) may
 * call them; the renderer supplies no path — the file location is host-owned.
 */
function registerAccountStorage({ ipcMain, app, safeStorage, BrowserWindow, trustedAppWindows, origin }) {
	const file = () => path.join(app.getPath("userData"), FILE_NAME);

	function available() {
		try {
			return !!safeStorage && typeof safeStorage.isEncryptionAvailable === "function" && safeStorage.isEncryptionAvailable() === true;
		} catch {
			return false;
		}
	}

	function trusted(event) {
		return trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) && trustedSender(event, origin, BrowserWindow);
	}

	function cleanupTemp() {
		try {
			const dir = path.dirname(file());
			for (const name of fs.readdirSync(dir)) {
				if (name.startsWith(`${FILE_NAME}.tmp-`)) {
					try { fs.rmSync(path.join(dir, name), { force: true }); } catch { /* best effort */ }
				}
			}
		} catch { /* userData may not exist yet */ }
	}

	ipcMain.handle("lh:account-storage:available", (event) => {
		if (!trusted(event)) throw new Error("Untrusted desktop request.");
		return available();
	});

	ipcMain.handle("lh:account-storage:get", async (event) => {
		if (!trusted(event)) throw new Error("Untrusted desktop request.");
		if (!available()) return null;
		try {
			const encrypted = await fs.promises.readFile(file());
			if (encrypted.length === 0 || encrypted.length > MAX_SESSION_BYTES) return null;
			const text = safeStorage.decryptString(encrypted);
			if (typeof text !== "string" || text.length === 0 || text.length > MAX_SESSION_BYTES) return null;
			// Only a JSON object session is ever handed back; garbage is treated as absent.
			const parsed = JSON.parse(text);
			return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? text : null;
		} catch {
			// Missing / undecryptable (e.g. another OS user) = signed out.
			return null;
		}
	});

	ipcMain.handle("lh:account-storage:set", async (event, value) => {
		if (!trusted(event)) throw new Error("Untrusted desktop request.");
		if (!available()) return { ok: false, reason: "secure storage unavailable" };
		if (typeof value !== "string" || value.length === 0 || value.length > MAX_SESSION_BYTES) return { ok: false, reason: "invalid session payload" };
		try {
			const encrypted = safeStorage.encryptString(value);
			const target = file();
			await fs.promises.mkdir(path.dirname(target), { recursive: true });
			const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
			await fs.promises.writeFile(temp, encrypted, { mode: 0o600 });
			await fs.promises.rename(temp, target);
			cleanupTemp();
			return { ok: true };
		} catch {
			return { ok: false, reason: "secure storage write failed" };
		}
	});

	ipcMain.handle("lh:account-storage:clear", async (event) => {
		if (!trusted(event)) throw new Error("Untrusted desktop request.");
		try { await fs.promises.rm(file(), { force: true }); } catch { /* best effort */ }
		cleanupTemp();
		return true;
	});
}

module.exports = { registerAccountStorage, FILE_NAME };
