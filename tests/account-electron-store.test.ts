/**
 * Electron main account-session store: safeStorage-encrypted file in userData,
 * narrow IPC surface, trusted-window/origin checks, corrupt/unavailable
 * degradation (signed out, never a crash). Uses stubbed Electron objects.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { after, describe, it } from "node:test";

const require = createRequire(import.meta.url);
const { registerAccountStorage, FILE_NAME } = require("../electron/account-store.cjs") as {
	registerAccountStorage: (deps: Record<string, unknown>) => void;
	FILE_NAME: string;
};

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "qingxue-account-electron-"));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const ORIGIN = "http://127.0.0.1:43210";
const SESSION = JSON.stringify({ v: 1, accessToken: "SECRET_ACCESS_TOKEN", refreshToken: "SECRET_REFRESH_TOKEN", expiresAt: 123, user: { id: "u1", email: "a@example.com", displayName: "Lin" } });

function harness(options: { available?: boolean; decryptFails?: boolean; userData?: string } = {}) {
	const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
	const ipcMain = { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => { handlers.set(channel, handler); } };
	const app = { getPath: (name: string) => { assert.equal(name, "userData"); return options.userData ?? ROOT; } };
	const safeStorage = {
		isEncryptionAvailable: () => options.available !== false,
		// Fake "encryption": reverse the base64 form so the plaintext token never
		// appears verbatim in the file (the real thing is OS DPAPI/Keychain).
		encryptString: (value: string) => Buffer.from(`ENC:${Buffer.from(value, "utf8").toString("base64").split("").reverse().join("")}`, "utf8"),
		decryptString: (buffer: Buffer) => {
			if (options.decryptFails) throw new Error("DPAPI failure");
			const text = buffer.toString("utf8");
			if (!text.startsWith("ENC:")) throw new Error("bad ciphertext");
			return Buffer.from(text.slice(4).split("").reverse().join(""), "base64").toString("utf8");
		},
	};
	const windows = new Set<object>();
	const win = { id: "trusted-window" };
	windows.add(win);
	const mainFrame = { url: `${ORIGIN}/chat/new` };
	const trustedSender = { window: win, mainFrame, senderFrame: mainFrame };
	const trustedEvent = { sender: trustedSender, senderFrame: mainFrame };
	const otherWindow = { id: "other-window" };
	const BrowserWindow = {
		fromWebContents: (sender: { window?: unknown } | null | undefined) => (sender && sender.window === win ? win : sender && sender.window === otherWindow ? otherWindow : null),
	};
	registerAccountStorage({ ipcMain, app, safeStorage, BrowserWindow, trustedAppWindows: windows, origin: ORIGIN });
	const invoke = (channel: string, event: unknown, ...args: unknown[]) => {
		const handler = handlers.get(channel);
		assert.ok(handler, `handler ${channel} registered`);
		return Promise.resolve(handler(event, ...args));
	};
	const call = (channel: string, ...args: unknown[]) => invoke(channel, trustedEvent, ...args);
	return {
		call,
		invoke,
		file: () => path.join(options.userData ?? ROOT, FILE_NAME),
		trustedEvent,
		untrustedWindowEvent: { sender: { window: otherWindow, mainFrame }, senderFrame: mainFrame },
		untrustedOriginEvent: { sender: trustedSender, senderFrame: { url: "https://evil.example/chat" } },
		subframeEvent: { sender: trustedSender, senderFrame: { url: `${ORIGIN}/chat/new` } },
		nullWindowEvent: { sender: { window: null }, senderFrame: mainFrame },
	};
}

describe("account-store IPC", () => {
	it("round-trips the session encrypted at rest; the plaintext token never appears in the file", async () => {
		const h = harness();
		fs.rmSync(h.file(), { force: true });
		assert.equal(await h.call("lh:account-storage:available"), true);
		assert.equal(await h.call("lh:account-storage:get"), null, "absent = signed out");
		assert.deepEqual(await h.call("lh:account-storage:set", SESSION), { ok: true });
		const raw = fs.readFileSync(h.file(), "utf8");
		assert.ok(!raw.includes("SECRET_ACCESS_TOKEN") && !raw.includes("SECRET_REFRESH_TOKEN"), "file is ciphertext, not plaintext JSON");
		assert.equal(raw.startsWith("ENC:"), true);
		assert.equal(await h.call("lh:account-storage:get"), SESSION);
		assert.deepEqual(await h.call("lh:account-storage:clear"), true);
		assert.equal(fs.existsSync(h.file()), false);
		assert.equal(await h.call("lh:account-storage:get"), null);
	});

	it("rejects malformed/oversized session payloads without writing", async () => {
		const h = harness();
		fs.rmSync(h.file(), { force: true });
		for (const bad of ["", "x".repeat(70 * 1024), 42, null, undefined]) {
			const result = await h.call("lh:account-storage:set", bad) as { ok: boolean };
			assert.equal(result.ok, false, `rejects ${String(bad).slice(0, 20)}`);
		}
		assert.equal(fs.existsSync(h.file()), false);
		// A written file that is not a JSON object reads as absent (signed out).
		fs.writeFileSync(h.file(), "ENC:[1,2,3]");
		assert.equal(await h.call("lh:account-storage:get"), null);
		fs.writeFileSync(h.file(), "ENC:not-json");
		assert.equal(await h.call("lh:account-storage:get"), null);
	});

	it("treats undecryptable files as signed out and unavailable OS storage as unsupported (never crashes)", async () => {
		const broken = harness({ decryptFails: true });
		fs.writeFileSync(broken.file(), "ENC:anything");
		assert.equal(await broken.call("lh:account-storage:get"), null);

		const unavailable = harness({ available: false, userData: fs.mkdtempSync(path.join(ROOT, "unavailable-")) });
		assert.equal(await unavailable.call("lh:account-storage:available"), false);
		assert.equal(await unavailable.call("lh:account-storage:get"), null);
		const refused = await unavailable.call("lh:account-storage:set", SESSION) as { ok: boolean; reason?: string };
		assert.equal(refused.ok, false);
		assert.match(refused.reason ?? "", /unavailable/);
		fs.rmSync(unavailable.file(), { force: true });
	});

	it("only the trusted window's main frame at the app origin may call any channel", async () => {
		const h = harness({ userData: fs.mkdtempSync(path.join(ROOT, "untrusted-")) });
		await h.call("lh:account-storage:set", SESSION);
		const events = [h.untrustedWindowEvent, h.untrustedOriginEvent, h.subframeEvent, h.nullWindowEvent];
		for (const channel of ["lh:account-storage:available", "lh:account-storage:get", "lh:account-storage:set", "lh:account-storage:clear"]) {
			for (const event of events) {
				await assert.rejects(
					() => Promise.resolve().then(() => h.invoke(channel, event, SESSION)),
					(error: unknown) => error instanceof Error && /Untrusted desktop request/.test(error.message),
					`${channel} must reject untrusted senders`,
				);
			}
		}
		// The session survived every rejected attempt.
		assert.equal(await h.call("lh:account-storage:get"), SESSION);
	});
});
