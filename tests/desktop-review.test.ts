/**
 * Review reminders — Electron shell (SPEC §1.3 / §3.3 / §6.1).
 *
 * No Electron binary is launched here: the device-prefs store is exercised
 * directly, preload runs in a VM with a recording ipcRenderer, and the REAL
 * electron/main.cjs boot path runs in a VM with a stubbed Electron API so the
 * tray menu, close-to-tray boundary, notification click and review IPC trust
 * rules are asserted against production code (same approach as
 * desktop-platform.test.ts / desktop-dev-startup.test.ts).
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mainFile = path.join(root, "electron", "main.cjs");
const mainSource = readFileSync(mainFile, "utf8");
const mainRequire = createRequire(mainFile);
const preloadSource = readFileSync(path.join(root, "electron", "preload.cjs"), "utf8");
const device = mainRequire("./review-device.cjs") as {
	FILE_NAME: string;
	DEFAULT_PREFS: { closeToTray: boolean; launchAtLogin: boolean };
	normalizeDevicePrefs(value: unknown): { closeToTray: boolean; launchAtLogin: boolean };
	parseDevicePrefsPatch(patch: unknown): Record<string, boolean>;
	parseNotifyPayload(payload: unknown): { title: string; body: string; kind: string };
	normalizeDueCount(value: unknown): number | null;
	createDevicePrefsStore(dir: string, options?: Record<string, unknown>): {
		file: string;
		read(): { closeToTray: boolean; launchAtLogin: boolean };
		write(prefs: unknown): { closeToTray: boolean; launchAtLogin: boolean };
	};
};

function withTempDir<T>(fn: (dir: string) => T): T {
	const dir = mkdtempSync(path.join(os.tmpdir(), "lh-review-device-"));
	try {
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** VM-realm objects/arrays have foreign prototypes; normalize before deepEqual. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("review device preferences store (userData/review-device.json)", () => {
	it("defaults to closeToTray true / launchAtLogin false when the file is absent", () => {
		withTempDir((dir) => {
			const store = device.createDevicePrefsStore(dir);
			assert.equal(store.file, path.join(dir, "review-device.json"));
			assert.equal(device.FILE_NAME, "review-device.json");
			assert.deepEqual(store.read(), { closeToTray: true, launchAtLogin: false });
			assert.deepEqual(device.DEFAULT_PREFS, { closeToTray: true, launchAtLogin: false });
			assert.deepEqual(readdirSync(dir), [], "reading must not create files");
		});
	});

	it("writes an atomic versioned JSON file and reads the settings back", () => {
		withTempDir((dir) => {
			const store = device.createDevicePrefsStore(dir);
			assert.deepEqual(store.write({ closeToTray: false, launchAtLogin: true }), { closeToTray: false, launchAtLogin: true });
			const raw = readFileSync(store.file, "utf8");
			assert.equal(raw, '{"version":1,"closeToTray":false,"launchAtLogin":true}\n');
			assert.deepEqual(JSON.parse(raw), { version: 1, closeToTray: false, launchAtLogin: true });
			assert.deepEqual(store.read(), { closeToTray: false, launchAtLogin: true });
			assert.deepEqual(readdirSync(dir), ["review-device.json"], "owned temp file is renamed, never left behind");
			// A second write replaces atomically and keeps only the two switches.
			store.write({ closeToTray: true, launchAtLogin: false });
			assert.deepEqual(store.read(), { closeToTray: true, launchAtLogin: false });
		});
	});

	it("falls back to per-field defaults for corrupt, oversized, non-object or wrongly typed files", () => {
		withTempDir((dir) => {
			const file = path.join(dir, "review-device.json");
			const warnings: string[] = [];
			const store = device.createDevicePrefsStore(dir, { log: (line: string) => warnings.push(line) });
			writeFileSync(file, "{broken");
			assert.deepEqual(store.read(), { closeToTray: true, launchAtLogin: false });
			assert.ok(warnings.some((line) => line.includes("unreadable")), "corruption is reported (without payloads)");
			writeFileSync(file, "[]");
			assert.deepEqual(store.read(), { closeToTray: true, launchAtLogin: false });
			writeFileSync(file, JSON.stringify({ closeToTray: "false", launchAtLogin: 1, unrelated: true }));
			assert.deepEqual(store.read(), { closeToTray: true, launchAtLogin: false }, "non-booleans never coerce, unknown fields are dropped");
			writeFileSync(file, JSON.stringify({ closeToTray: false }));
			assert.deepEqual(store.read(), { closeToTray: false, launchAtLogin: false });
			writeFileSync(file, JSON.stringify({ closeToTray: true, launchAtLogin: true }));
			assert.deepEqual(store.read(), { closeToTray: true, launchAtLogin: true });
			writeFileSync(file, "x".repeat(5000));
			assert.deepEqual(store.read(), { closeToTray: true, launchAtLogin: false }, "oversized file is ignored");
		});
	});

	it("accepts only the two documented booleans in setDevicePrefs patches", () => {
		assert.deepEqual(device.parseDevicePrefsPatch({}), {});
		assert.deepEqual(device.parseDevicePrefsPatch({ closeToTray: false }), { closeToTray: false });
		assert.deepEqual(device.parseDevicePrefsPatch({ launchAtLogin: true }), { launchAtLogin: true });
		assert.deepEqual(device.parseDevicePrefsPatch({ closeToTray: true, launchAtLogin: false }), { closeToTray: true, launchAtLogin: false });
		for (const bad of [null, undefined, "x", 1, [], { closeToTray: "yes" }, { launchAtLogin: 1 }, { closeToTray: null }, { autoStart: true }, { closeToTray: true, extra: false }]) {
			assert.throws(() => device.parseDevicePrefsPatch(bad), /Invalid|Unknown|boolean/, JSON.stringify(bad));
		}
	});

	it("normalizes stray values to the documented defaults", () => {
		assert.deepEqual(device.normalizeDevicePrefs(null), { closeToTray: true, launchAtLogin: false });
		assert.deepEqual(device.normalizeDevicePrefs({ closeToTray: false, launchAtLogin: true, extra: "x" }), { closeToTray: false, launchAtLogin: true });
		assert.deepEqual(device.normalizeDevicePrefs({ closeToTray: 0, launchAtLogin: "true" }), { closeToTray: true, launchAtLogin: false });
	});
});

describe("review notification payload validation", () => {
	it("accepts digest/snooze with bounded text and normalizes whitespace", () => {
		assert.deepEqual(device.parseNotifyPayload({ title: " 该复习了 · 3 个知识点 ", body: " 标题一\r\n标题二 ", kind: "digest" }), {
			title: "该复习了 · 3 个知识点", body: "标题一\r\n标题二", kind: "digest",
		});
		assert.deepEqual(device.parseNotifyPayload({ title: "Line one\nline two", body: "", kind: "snooze" }), {
			title: "Line one line two", body: "", kind: "snooze",
		});
		assert.equal(device.parseNotifyPayload({ title: "t", body: "b", kind: "digest", extra: { ignored: true } }).title, "t", "unknown payload keys are dropped");
	});

	it("rejects wrong types, empty titles and unknown kinds", () => {
		const bad: unknown[] = [
			null, undefined, "x", [], {},
			{ title: "", body: "b", kind: "digest" },
			{ title: "   ", body: "b", kind: "digest" },
			{ title: 1, body: "b", kind: "digest" },
			{ title: "t", body: 1, kind: "digest" },
			{ title: "t", kind: "digest" },
			{ title: "t", body: "b", kind: "other" },
			{ title: "t", body: "b" },
			{ title: "t", body: "b", kind: "Digest" },
		];
		for (const payload of bad) assert.throws(() => device.parseNotifyPayload(payload), /Invalid|must/, JSON.stringify(payload));
	});

	it("clips overlong title/body instead of losing the reminder (long knowledge-point titles)", () => {
		// Digest titles come from user content; a huge title must not turn a
		// notify() call into {ok:false} and drop the day's reminder.
		const longTitle = device.parseNotifyPayload({ title: "标".repeat(300), body: "b", kind: "digest" });
		assert.equal(longTitle.title.length, 120);
		assert.ok(longTitle.title.endsWith("…"));
		const longBody = device.parseNotifyPayload({ title: "t", body: "知识点".repeat(1000), kind: "digest" });
		assert.equal(Array.from(longBody.body).length, 2000);
		assert.ok(longBody.body.endsWith("…"));
		assert.equal(device.parseNotifyPayload({ title: "x".repeat(120), body: "y".repeat(2000), kind: "digest" }).body, "y".repeat(2000), "limits are inclusive");
		assert.equal(device.parseNotifyPayload({ title: "😀".repeat(121), body: "b", kind: "digest" }).title, `${"😀".repeat(119)}…`, "surrogate pairs are never split");
	});

	it("normalizes the optional tray due count to an integer in 0..9999", () => {
		assert.equal(device.normalizeDueCount(0), 0);
		assert.equal(device.normalizeDueCount(7.9), 7);
		assert.equal(device.normalizeDueCount(100000), 9999);
		assert.equal(device.normalizeDueCount(-4), 0);
		for (const bad of [NaN, Infinity, -Infinity, "3", null, undefined, {}, []]) assert.equal(device.normalizeDueCount(bad), null);
	});
});

type ReviewBridge = {
	getDevicePrefs(): Promise<unknown>;
	setDevicePrefs(patch: unknown): Promise<unknown>;
	notify(payload: unknown): Promise<unknown>;
	setDueCount(count: unknown): Promise<unknown>;
	onOpenReview(cb: (event: { source: string }) => void): () => void;
};

/** Load the real preload with a recording ipcRenderer. */
function preloadFixture() {
	let bridge: Record<string, any> = {};
	const handlers = new Map<string, (event: unknown, payload?: unknown) => void>();
	const invoked: unknown[][] = [];
	runInNewContext(preloadSource, {
		process: { platform: "win32", argv: [] },
		require: () => ({
			contextBridge: { exposeInMainWorld: (name: string, api: Record<string, any>) => { assert.equal(name, "lh"); bridge = api; } },
			ipcRenderer: {
				on: (channel: string, listener: (event: unknown, payload?: unknown) => void) => { handlers.set(channel, listener); },
				invoke: async (...args: unknown[]) => { invoked.push(args); return { ok: true }; },
				send: (...args: unknown[]) => { invoked.push(args); },
			},
		}),
	});
	return { bridge, handlers, invoked };
}

describe("window.lh.review preload bridge", () => {
	it("exposes exactly the SPEC §6.1 surface mapped to narrow review IPC channels", async () => {
		const { bridge, invoked } = preloadFixture();
		const review = bridge.review as ReviewBridge;
		assert.deepEqual(Object.keys(review).sort(), ["getDevicePrefs", "notify", "onOpenReview", "setDevicePrefs", "setDueCount"]);
		await review.getDevicePrefs();
		await review.setDevicePrefs({ closeToTray: false });
		await review.notify({ title: "t", body: "b", kind: "digest" });
		await review.setDueCount(2);
		assert.deepEqual(invoked, [
			["lh:review:device-prefs:get"],
			["lh:review:device-prefs:set", { closeToTray: false }],
			["lh:review:notify", { title: "t", body: "b", kind: "digest" }],
			["lh:review:due-count", 2],
		]);
	});

	it("buffers open-review before React subscribes, normalizes the source and unsubscribes safely", () => {
		const { bridge, handlers } = preloadFixture();
		const review = bridge.review as ReviewBridge;
		const fire = (payload?: unknown) => handlers.get("lh:open-review")!({}, payload);
		fire({ source: "tray" }); // notification/tray click before the provider mounts
		const seen: { source: string }[] = [];
		const off = review.onOpenReview((event) => seen.push(event));
		assert.deepEqual(plain(seen), [{ source: "tray" }], "pre-subscription event is delivered once");
		fire({ source: "notification" });
		fire({ source: "tray" });
		assert.deepEqual(seen.map((event) => event.source), ["tray", "notification", "tray"]);
		fire({ source: "evil" });
		fire(undefined);
		assert.deepEqual(seen.slice(3).map((event) => event.source), ["unknown", "unknown"], "only tray/notification pass through");
		off();
		fire({ source: "notification" });
		assert.equal(seen.length, 5);
		// With no listener the event is buffered again and handed to the next subscriber once.
		const next: { source: string }[] = [];
		const offNext = review.onOpenReview((event) => next.push(event));
		assert.deepEqual(plain(next), [{ source: "notification" }]);
		off(); // stale cleanup must not detach the newer subscriber
		fire({ source: "notification" });
		assert.deepEqual(plain(next), [{ source: "notification" }, { source: "notification" }]);
		offNext();
		assert.throws(() => review.onOpenReview("nope" as any), /expects a function/);
	});
});

/* ── Real main.cjs boot in a VM with a stubbed Electron API ─────────────── */

type TemplateItem = { label?: string; role?: string; accelerator?: string; type?: string; click?: () => void; submenu?: TemplateItem[] };

function mainFixture({ argv = [] as string[], trayAvailable = true, loginItem = true } = {}) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "lh-review-main-"));
	const origin = "http://127.0.0.1:5999";
	const state: {
		userData: string;
		login: { openAtLogin: boolean; path?: string; args?: string[] }[];
		quits: number;
		sent: { channel: string; payload: unknown }[];
		loaded: string[];
		appMenu: { template: TemplateItem[] } | null;
		trayMenus: TemplateItem[][];
		menus: TemplateItem[][];
	} = { userData: path.join(dir, "profile"), login: [], quits: 0, sent: [], loaded: [], appMenu: null, trayMenus: [], menus: [] };

	class FakeWindow {
		static all: FakeWindow[] = [];
		static originUrl = origin;
		static getAllWindows() { return FakeWindow.all; }
		static fromWebContents(sender: unknown) { return FakeWindow.all.find((win) => win.webContents === sender); }
		static getFocusedWindow() { return null; }
		options: Record<string, any>;
		visible = false;
		shown = 0;
		hidden = 0;
		focused = 0;
		events = new Map<string, (...args: any[]) => void>();
		readyHandlers: (() => void)[] = [];
		webContents: Record<string, any>;
		constructor(options: Record<string, any>) {
			this.options = options;
			FakeWindow.all.push(this);
			this.webContents = {
				on() {}, once() {}, setWindowOpenHandler() {},
				mainFrame: { url: FakeWindow.originUrl },
				send: (channel: string, payload: unknown) => { state.sent.push({ channel, payload }); },
				getZoomFactor: () => 1,
				isLoadingMainFrame: () => false,
				isDestroyed: () => false,
				sendInputEvent() {},
			};
		}
		on(event: string, handler: (...args: any[]) => void) { this.events.set(event, handler); return this; }
		once(event: string, handler: (...args: any[]) => void) {
			if (event === "ready-to-show") this.readyHandlers.push(handler);
			else this.events.set(event, handler);
			return this;
		}
		loadURL(url: string) { state.loaded.push(url); }
		show() { this.visible = true; this.shown++; }
		hide() { this.visible = false; this.hidden++; }
		focus() { this.focused++; }
		restore() { this.visible = true; }
		isMinimized() { return false; }
		isVisible() { return this.visible; }
		isDestroyed() { return false; }
		setBackgroundColor() {}
		setTitleBarOverlay() {}
		emitReady() { for (const handler of this.readyHandlers.splice(0)) handler(); }
		closeEvent() {
			let prevented = false;
			this.events.get("close")?.({ preventDefault: () => { prevented = true; } });
			return prevented;
		}
	}

	class FakeTray {
		static all: FakeTray[] = [];
		icon: string;
		tooltip: string | undefined;
		handlers = new Map<string, () => void>();
		destroyed = false;
		constructor(icon: string) { this.icon = icon; FakeTray.all.push(this); }
		setToolTip(value: string) { this.tooltip = value; }
		setContextMenu(menu: { template: TemplateItem[] }) { state.trayMenus.push(menu.template); }
		on(event: string, handler: () => void) { this.handlers.set(event, handler); }
		isDestroyed() { return this.destroyed; }
		destroy() { this.destroyed = true; }
	}

	class FakeNotification {
		static all: FakeNotification[] = [];
		static isSupported() { return true; }
		options: Record<string, unknown>;
		events = new Map<string, (...args: any[]) => void>();
		shown = 0;
		constructor(options: Record<string, unknown>) { this.options = options; FakeNotification.all.push(this); }
		on(event: string, handler: (...args: any[]) => void) { this.events.set(event, handler); return this; }
		show() { this.shown++; }
	}

	const app = Object.assign(new EventEmitter(), {
		setName() {}, setAppUserModelId() {}, setAboutPanelOptions() {},
		getAppPath: () => path.join(dir, "app"),
		getVersion: () => "0.9.3",
		getPath: (name: string) => name === "userData" ? state.userData : path.join(dir, name),
		setPath: (name: string, value: string) => { if (name === "userData") state.userData = value; },
		requestSingleInstanceLock: () => true,
		whenReady: async () => {},
		quit: () => { state.quits++; },
		isPackaged: false,
		setLoginItemSettings: (settings: { openAtLogin: boolean; path?: string; args?: string[] }) => { state.login.push(settings); },
		getLoginItemSettings: () => ({ openAtLogin: state.login.at(-1)?.openAtLogin ?? false, executableWillLaunchAtLogin: state.login.at(-1)?.openAtLogin ?? false, launchItems: [] }),
	});

	const ipcHandlers = new Map<string, (event: unknown, ...args: any[]) => any>();
	const ipcListeners = new Map<string, (event: unknown, ...args: any[]) => void>();
	const electron: Record<string, any> = {
		app,
		BrowserWindow: FakeWindow,
		Menu: {
			buildFromTemplate: (template: TemplateItem[]) => { state.menus.push(template); return { template }; },
			setApplicationMenu: (menu: { template: TemplateItem[] }) => { state.appMenu = menu; },
		},
		ipcMain: {
			handle: (name: string, fn: (event: unknown, ...args: any[]) => any) => { ipcHandlers.set(name, fn); },
			on: (name: string, fn: (event: unknown, ...args: any[]) => void) => { ipcListeners.set(name, fn); },
		},
		nativeTheme: { themeSource: "system", shouldUseDarkColors: true },
		session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
		safeStorage: { isEncryptionAvailable: () => false },
		nativeImage: { createFromPath: (file: string) => ({ file, isEmpty: () => false }) },
		Notification: FakeNotification,
		dialog: { showMessageBox: async () => ({ response: 0 }) },
		shell: { openExternal: async () => {}, openPath: async () => "" },
	};
	if (trayAvailable) electron.Tray = FakeTray;
	if (!loginItem) {
		const appRecord = app as unknown as Record<string, unknown>;
		delete appRecord.setLoginItemSettings;
		delete appRecord.getLoginItemSettings;
	}

	const shellEnv = process.env as Record<string, string | undefined>;
	const previous = { NODE_ENV: shellEnv.NODE_ENV, LH_DEFAULT_LOCALE: shellEnv.LH_DEFAULT_LOCALE };
	shellEnv.NODE_ENV = "test";
	delete shellEnv.LH_DEFAULT_LOCALE;

	const context = {
		require: (id: string) => {
			if (id === "electron") return electron;
			if (id === "./appearance-chrome.cjs") return { ...mainRequire(id), readAppearance: () => ({ mode: "dark", background: "#141414" }) };
			if (id === "./dev-server-readiness.cjs") return { waitForDevServer: async () => {} };
			return mainRequire(id);
		},
		process: { platform: "win32", argv, env: { LH_DEV_URL: origin, LH_DATA_DIR: path.join(dir, "server-data") }, execPath: "F:\\fake\\electron.exe", resourcesPath: "F:\\fake\\resources", on() {}, exit() {} },
		__dirname: path.dirname(mainFile),
		AbortController, URL,
	};
	runInNewContext(mainSource, context, { filename: mainFile });
	return {
		state, app, context, origin, dir, ipcHandlers, ipcListeners, electron,
		windows: FakeWindow.all, trays: FakeTray.all, notifications: FakeNotification.all,
		run: <T = any>(code: string): T => runInNewContext(code, context) as T,
		async boot() { await runInNewContext("main()", context); },
		trusted(win = FakeWindow.all[0]!) { return { sender: win.webContents, senderFrame: win.webContents.mainFrame }; },
		restore() {
			if (previous.NODE_ENV === undefined) delete shellEnv.NODE_ENV; else shellEnv.NODE_ENV = previous.NODE_ENV;
			if (previous.LH_DEFAULT_LOCALE === undefined) delete shellEnv.LH_DEFAULT_LOCALE; else shellEnv.LH_DEFAULT_LOCALE = previous.LH_DEFAULT_LOCALE;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

describe("review feature in electron/main.cjs (VM boot against production source)", () => {
	it("sets backgroundThrottling:false and keeps the window hidden on --hidden until the tray shows it", async () => {
		const f = mainFixture({ argv: ["--hidden"] });
		try {
			await f.boot();
			const win = f.windows[0]!;
			assert.equal(win.options.webPreferences.backgroundThrottling, false, "hidden-to-tray timers must keep running");
			assert.equal(win.options.webPreferences.contextIsolation, true);
			assert.equal(win.options.webPreferences.sandbox, true);
			assert.equal(win.options.show, false);
			win.emitReady();
			assert.equal(win.isVisible(), false, "--hidden must not show on ready-to-show");
			assert.equal(f.trays.length, 1, "tray is created even when the window starts hidden");
			const trayMenu = f.state.trayMenus.at(-1)!;
			assert.deepEqual(plain(trayMenu.map((item) => item.label ?? item.type)), ["Open Main Window", "Open Review", "separator", "Quit LearnHarness 非官方二创版"]);
			// Tray "打开复习" shows the hidden window and asks the renderer to open /review.
			trayMenu.find((item) => item.label === "Open Review")!.click!();
			assert.equal(win.isVisible(), true);
			assert.equal(win.focused, 1);
			assert.deepEqual(plain(f.state.sent.filter((entry) => entry.channel === "lh:open-review")), [{ channel: "lh:open-review", payload: { source: "tray" } }]);
			// A second launch restores the window too (close-to-tray hidden windows included).
			win.hide();
			f.app.emit("second-instance");
			assert.equal(win.isVisible(), true);
			// Left click on the tray icon shows the window as well.
			win.hide();
			f.trays[0]!.handlers.get("click")!();
			assert.equal(win.isVisible(), true);
		} finally {
			f.restore();
		}
	});

	it("hides on close by default, lets a real quit close the window, and honors closeToTray:false", async () => {
		const f = mainFixture();
		try {
			await f.boot();
			const win = f.windows[0]!;
			win.emitReady();
			assert.equal(win.isVisible(), true, "a normal start still shows on ready-to-show");
			// Default closeToTray=true: the X button hides; the window and app live on.
			assert.equal(win.closeEvent(), true, "close is prevented");
			assert.equal(win.hidden, 1);
			assert.equal(win.isVisible(), false);
			assert.equal(f.state.quits, 0);
			// Tray "退出" is a real quit: isQuitting flips and the window is allowed to close.
			const trayMenu = f.state.trayMenus.at(-1)!;
			trayMenu.find((item) => item.label === "Quit LearnHarness 非官方二创版")!.click!();
			assert.equal(f.state.quits, 1);
			assert.equal(f.run<boolean>("isQuitting"), true);
			assert.equal(win.closeEvent(), false, "the close handler must not swallow a real quit");
			// An application-menu Quit (role quit, ⌘Q / Ctrl+Q) reaches app.quit() → before-quit.
			f.run("isQuitting = false");
			f.app.emit("before-quit");
			assert.equal(f.run<boolean>("isQuitting"), true);
			assert.equal(win.closeEvent(), false);
			// closeToTray=false: the next window close follows the original exit path.
			f.run("isQuitting = false");
			const setPrefs = f.ipcHandlers.get("lh:review:device-prefs:set")!;
			assert.deepEqual(plain(await setPrefs(f.trusted(), { closeToTray: false })), { closeToTray: false, launchAtLogin: false });
			assert.equal(win.closeEvent(), false);
		} finally {
			f.restore();
		}
	});

	it("exposes the SPEC §6.1 IPC with the exact shapes, trust checks, persistence and login-item application", async () => {
		const f = mainFixture();
		try {
			await f.boot();
			const win = f.windows[0]!;
			const get = f.ipcHandlers.get("lh:review:device-prefs:get")!;
			const set = f.ipcHandlers.get("lh:review:device-prefs:set")!;
			const notify = f.ipcHandlers.get("lh:review:notify")!;
			const due = f.ipcHandlers.get("lh:review:due-count")!;

			// Trust: only the trusted window's main frame at the app origin.
			const evil = { sender: win.webContents, senderFrame: { url: "https://untrusted.example" } };
			const stranger = { sender: {}, senderFrame: {} };
			await assert.rejects(async () => get(evil), /Untrusted desktop request/);
			await assert.rejects(async () => get(stranger), /Untrusted desktop request/);
			await assert.rejects(async () => set(evil, { closeToTray: false }), /Untrusted desktop request/);
			await assert.rejects(async () => notify(evil, { title: "t", body: "b", kind: "digest" }), /Untrusted desktop request/);
			await assert.rejects(async () => due(evil, 1), /Untrusted desktop request/);

			// getDevicePrefs → the documented defaults before any save.
			assert.deepEqual(plain(await get(f.trusted())), { closeToTray: true, launchAtLogin: false });
			// setDevicePrefs → applies login item + persists to userData/review-device.json.
			assert.deepEqual(plain(await set(f.trusted(), { launchAtLogin: true })), { closeToTray: true, launchAtLogin: true });
			assert.deepEqual(plain(f.state.login.at(-1)), { openAtLogin: true, path: "F:\\fake\\electron.exe", args: [path.join(f.dir, "app"), "--hidden"] }, "dev login item starts Electron with the app path + --hidden");
			const deviceFile = path.join(f.run<string>("app.getPath('userData')"), "review-device.json");
			assert.equal(deviceFile, path.join(f.dir, "profile-dev", "review-device.json"), "device file lives in the app's (dev) userData");
			assert.deepEqual(JSON.parse(readFileSync(deviceFile, "utf8")), { version: 1, closeToTray: true, launchAtLogin: true });
			assert.deepEqual(plain(await get(f.trusted())), { closeToTray: true, launchAtLogin: true });
			// toggling back removes the login item and rewrites the file.
			assert.deepEqual(plain(await set(f.trusted(), { launchAtLogin: false })), { closeToTray: true, launchAtLogin: false });
			assert.equal(f.state.login.at(-1)?.openAtLogin, false);
			assert.deepEqual(JSON.parse(readFileSync(deviceFile, "utf8")), { version: 1, closeToTray: true, launchAtLogin: false });
			// A no-op patch writes nothing and keeps the file intact.
			const before = readFileSync(deviceFile, "utf8");
			assert.deepEqual(plain(await set(f.trusted(), {})), { closeToTray: true, launchAtLogin: false });
			assert.equal(readFileSync(deviceFile, "utf8"), before);
			// Invalid payloads reject without touching disk.
			await assert.rejects(async () => set(f.trusted(), { closeToTray: "yes" }), /Invalid device preferences/);
			await assert.rejects(async () => set(f.trusted(), { autoStart: true }), /Invalid device preferences/);
			await assert.rejects(async () => set(f.trusted(), null), /Invalid device preferences/);
			assert.equal(readFileSync(deviceFile, "utf8"), before);
			// closeToTray is applied immediately to the next close.
			await set(f.trusted(), { closeToTray: false });
			assert.equal(win.closeEvent(), false);

			// notify → native Notification with title/body/icon; click shows the window + opens /review.
			assert.deepEqual(plain(await notify(f.trusted(), { title: "该复习了 · 3 个知识点", body: "标题一\n标题二\n等 3 个\n其中 1 个已逾期", kind: "digest" })), { ok: true });
			const note = f.notifications.at(-1)!;
			assert.equal(note.options.title, "该复习了 · 3 个知识点");
			assert.equal(note.options.body, "标题一\n标题二\n等 3 个\n其中 1 个已逾期");
			assert.ok(note.options.icon, "notification carries the brand icon");
			assert.equal(note.shown, 1);
			win.hide();
			f.state.sent.length = 0;
			note.events.get("click")!();
			assert.equal(win.isVisible(), true, "clicking the notification shows the hidden window");
			assert.equal(win.focused, 1);
			assert.deepEqual(plain(f.state.sent), [{ channel: "lh:open-review", payload: { source: "notification" } }]);
			// Validation failures return {ok:false, reason} instead of throwing.
			assert.deepEqual(plain(await notify(f.trusted(), { title: "", body: "b", kind: "digest" })), { ok: false, reason: "invalid-payload" });
			assert.deepEqual(plain(await notify(f.trusted(), { title: "t", body: "b", kind: "nope" })), { ok: false, reason: "invalid-payload" });
			assert.deepEqual(plain(await notify(f.trusted(), null)), { ok: false, reason: "invalid-payload" });

			// setDueCount → tray tooltip + "打开复习 (N)" menu label.
			const tray = f.trays[0]!;
			assert.equal(tray.tooltip, "LearnHarness 非官方二创版");
			assert.deepEqual(plain(await due(f.trusted(), 3)), { ok: true });
			assert.equal(tray.tooltip, "LearnHarness 非官方二创版 · Review due: 3");
			assert.equal(f.state.trayMenus.at(-1)!.find((item) => item.label?.startsWith("Open Review"))?.label, "Open Review (3)");
			assert.deepEqual(plain(await due(f.trusted(), 0)), { ok: true });
			assert.equal(tray.tooltip, "LearnHarness 非官方二创版");
			assert.equal(f.state.trayMenus.at(-1)!.find((item) => item.label?.startsWith("Open Review"))?.label, "Open Review");
			assert.deepEqual(plain(await due(f.trusted(), "3")), { ok: false });
			assert.deepEqual(plain(await due(f.trusted(), -1)), { ok: true }, "negative counts clamp to 0");
			assert.equal(tray.tooltip, "LearnHarness 非官方二创版");

			// Existing app menu keeps its quit role and gains the Ctrl+Q accelerator.
			const quitItem = f.state.appMenu!.template[0]!.submenu!.find((item) => item.role === "quit");
			assert.equal(quitItem?.role, "quit");
			assert.equal(quitItem?.accelerator, "CommandOrControl+Q");
		} finally {
			f.restore();
		}
	});

	it("degrades safely: missing Tray/Notification APIs and unsupported login-item platforms never break boot", async () => {
		const f = mainFixture({ trayAvailable: false, loginItem: false });
		try {
			await f.boot();
			assert.equal(f.trays.length, 0);
			const win = f.windows[0]!;
			win.emitReady();
			assert.equal(win.isVisible(), true);
			assert.equal(win.closeEvent(), true, "close-to-tray still works without a tray icon");
			const notify = f.ipcHandlers.get("lh:review:notify")!;
			// This fixture still provides Notification; removing it yields not-supported.
			assert.deepEqual(plain(await notify(f.trusted(), { title: "t", body: "b", kind: "digest" })), { ok: true });
			const set = f.ipcHandlers.get("lh:review:device-prefs:set")!;
			// No setLoginItemSettings on this platform stub → the preference is still persisted (Windows/mac guarded).
			assert.deepEqual(plain(await set(f.trusted(), { launchAtLogin: true })), { closeToTray: true, launchAtLogin: true });
		} finally {
			f.restore();
		}
	});

	it("ships the tray artwork and keeps the brand icon bytes untouched", () => {
		const yaml = require("js-yaml") as { load(source: string): Record<string, any> };
		const config = yaml.load(readFileSync(path.join(root, "electron-builder.yml"), "utf8"));
		assert.ok(config.files.includes("electron/**/*"), "electron/assets ships inside the asar via electron/**/*");
		for (const name of ["tray.ico", "tray.png"]) {
			assert.ok(config.extraResources.some((entry: any) => entry.from === `electron/assets/${name}` && entry.to === name), `${name} is an extraResource`);
			assert.ok(existsSync(path.join(root, "electron", "assets", name)), `${name} exists`);
		}
		assert.deepEqual(readFileSync(path.join(root, "electron", "assets", "tray.ico")), readFileSync(path.join(root, "build", "icon.ico")), "tray.ico is the unchanged brand icon");
		assert.deepEqual(readFileSync(path.join(root, "electron", "assets", "tray.png")), readFileSync(path.join(root, "build", "icon.png")), "tray.png is the unchanged brand icon");
		assert.equal(config.win.icon, "build/icon.ico", "brand icon config unchanged");
	});
});
