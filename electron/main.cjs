/**
 * LearnHarness 非官方二创版 — the Electron shell.
 *
 * Brand (2026-12-28: upstream name + icon restored): this is the UNOFFICIAL
 * derivative of LearnHarness by Amos Blomqvist (AGPL-3.0). PRODUCT_NAME =
 * "LearnHarness 非官方二创版" drives the visible display name (window title,
 * native menu, About, notifications). APP_INTERNAL_NAME = "Qingxue" is a
 * RETAINED technical identity: it feeds app.setName, which keeps userData at
 * %APPDATA%\Qingxue so existing data keeps working. appId
 * com.mychen.qingxue, package name "qingxue", EXE Qingxue.exe and
 * .account-sync.json are retained identifiers too, not product branding.
 * Upstream attribution lives in README/LICENSE and the About panel. Internal
 * LH_* env vars, IPC channels and data file names are kept for compatibility.
 *
 * What this process is and is not:
 *   IS:  a thin launcher + security guard around the app's real server —
 *        `next build`'s standalone server.js (Next 16), spawned as a child
 *        on 127.0.0.1 with the BYOK auth file and the LH_DATA_DIR seam.
 *   NOT: a host for any app logic. Everything — teacher turns, extraction,
 *        the graph — runs in the Next server, unchanged.
 *
 * Pattern (fact-checked 2026-09-17 against current Electron 44 / Next 16
 * docs — see .memory release-strategy + electron-wrapper notes):
 *   - spawn via process.execPath + ELECTRON_RUN_AS_NODE=1 (Electron's
 *     bundled Node 24; the runAsNode fuse must stay enabled);
 *   - the server dir ships UNPACKED via extraResources (asar archives are
 *     read-only and native .node/dylib can't dlopen from one);
 *   - all mutable state under userData (never inside the .app bundle —
 *     translocated apps are read-only);
 *   - keys ride the child's ENV, never argv; auth.json (BYOK) is a flat
 *     {VAR: value} JSON map, plaintext, mode 0600 — server-managed since
 *     the auth-keys wave (2026-09-19): the child reads/writes it DIRECTLY
 *     (LH_AUTH_FILE below) and reflects values into its own env. The old
 *     spawn-time env injection retired with that wave — a copy made here
 *     would shadow every settings-page key change until restart.
 */

const { app, BrowserWindow, Menu, ipcMain, nativeTheme, session, shell, dialog, screen, safeStorage, Tray, Notification, nativeImage } = require("electron");
const { expandAppWindow } = require("./window-expansion.cjs");
const { pickAttachmentPath } = require("./attachment-picker.cjs");
const { attachContextMenu } = require("./context-menu.cjs");
const { readLocale, createT } = require("./i18n.cjs");
const { createChatGPT, fileStore } = require("./chatgpt.cjs");
const { attachChatGPTChild, trustedSender, chatGPTControl } = require("./chatgpt-ipc.cjs");
const { createSubscriptions, loadSubscriptionSDK } = require("./subscriptions.cjs");
const { attachSubscriptionChild, subscriptionControl } = require("./subscription-ipc.cjs");
const { desktopAPIHeaders } = require("./desktop-api.cjs");
const { repointDesktopEntries } = require("./desktop-entry.cjs");
const { registerUIPreferences } = require("./ui-preferences.cjs");
const { registerAccountStorage } = require("./account-store.cjs");
const { openWebSubscriptionBrowser } = require("./web-subscription-browser.cjs");
const { createDevicePrefsStore, parseDevicePrefsPatch, parseNotifyPayload, normalizeDueCount } = require("./review-device.cjs");
const { randomBytes } = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");

// Mirrors SIDEBAR_AUTOCLOSE in components/sidebar.tsx — keep in sync (the
// renderer owns the number; this is the IPC widen target).
const SIDEBAR_AUTOCLOSE = 928;

/** User-visible display name: window title, menu, About, notifications. */
const PRODUCT_NAME = "LearnHarness 非官方二创版";
/** Retained internal app name: app.setName → userData %APPDATA%\Qingxue (and
 *  the dev profile suffix "Qingxue-dev"). Never shown as the product name. */
const APP_INTERNAL_NAME = "Qingxue";
/** Chinese user-facing brand shown in the zh-CN menu and About panel. */
const BRAND_NAME_ZH = PRODUCT_NAME;
/** Must match electron-builder.yml appId (NSIS shortcut AUMID on Windows). */
const APP_ID = "com.mychen.qingxue";
/** Factual upstream attribution — this is an unofficial derivative. */
const UPSTREAM_URL = "https://github.com/amosblomqvist/learnharness";
/** Review feature: `--hidden` starts the window hidden in the tray (used by
 *  the launch-at-login entry so a login start never steals focus). */
const START_HIDDEN = process.argv.includes("--hidden");

// APP NAME → userData: the profile dir is exactly "Qingxue" in dev AND
// packaged — a RETAINED technical identity (2026-12-27 rename) so existing
// data under %APPDATA%\Qingxue keeps working, and it never reads/writes the
// official LearnHarness app's "%APPDATA%\LearnHarness" data. Packaged Electron
// would otherwise derive it from package.json "name" ("qingxue", which also
// keeps the NSIS install dir at %LOCALAPPDATA%\Programs\qingxue); productName
// metadata alone doesn't reach app.name. The display name is PRODUCT_NAME,
// never app.name.
// Must run before the LH_DEV_URL suffix below — dev becomes "Qingxue-dev".
app.setName(APP_INTERNAL_NAME);
// Windows toast/notification identity: match the NSIS shortcut AUMID
// (electron-builder derives it from appId), so notifications and the taskbar
// group under this app instead of the official LearnHarness app.
if (process.platform === "win32") app.setAppUserModelId?.(APP_ID);
const AUTH_FILE = () => path.join(app.getPath("userData"), "auth.json");
const DATA_DIR = () => path.join(app.getPath("userData"), "data");

// Resolve the saved palette before window creation; renderer reports keep
// it current after live saves. This helper needs no compiled server bundle.
const { normalizeAppearance, themeSourceFor, serverDataDir, readAppearance, chromeColors } = require("./appearance-chrome.cjs");
let appearance = normalizeAppearance(null);

function applyChrome(win) {
	if (win.isDestroyed()) return;
	const colors = chromeColors(appearance);
	win.setBackgroundColor(colors.color);
	if (process.platform !== "darwin") win.setTitleBarOverlay(colors);
}

/** The packaged standalone server (extraResources → Resources/server).
 *  In dev LH_DEV_URL short-circuits everything: no spawn, no packaging —
 *  the window points at the running `next dev` server (full HMR). */
function serverEntry() {
	// extraResources ships the whole .next payload under server/standalone/
	// (copied from .next with an explicit filter — see electron-builder.yml).
	return path.join(process.resourcesPath, "server", "standalone", "server.js");
}

// ─── Single instance: two instances would fight over the data dir ─────────
// ─── Browser-service helper (Wave E stage 3, owner 2026-10-10) ────────
// The render engines for agent jobs: PDFs and SVGs rasterize natively
// (pdfjs+Skia, resvg — no browser); DEMOS execute JS and need one. The
// app's own Chromium serves that via this helper — the server spawns
//   <this binary> --browser-service
// and connects over CDP (system Chrome stays the fallback). Handshake:
// the helper prints "BROWSER_SERVICE_CDP <port>" on stdout once the CDP
// endpoint listens. Lifetime: parent IPC disconnect/death = quit.
// MUST run before the single-instance lock — a helper is a second
// instance of this very binary, and before the LH_DEV_URL redirect — the
// helper owns no user data at all.
if (process.argv.includes("--browser-service")) {
	const { waitForBrowserService } = require("./browser-service-readiness.cjs");
	// Own the helper's entire startup lifetime, including the readiness wait.
	const lifetime = new AbortController();
	const parentClosed = () => {
		lifetime.abort(new Error("browser-service parent IPC disconnected"));
		app.quit();
	};
	(async () => {
		try {
			// Full Windows Electron replaces stdin with synthetic EOF. Use the
			// real Node IPC channel, and refuse to start an unowned helper.
			if (!process.channel || !process.connected) throw new Error("browser-service requires connected parent IPC");
			process.once("disconnect", parentClosed);
			app.dock?.hide();
			const port = await freePort();
			// Must land before app-ready for Chromium to pick it up.
			app.commandLine.appendSwitch("remote-debugging-port", String(port));
			await app.whenReady();
			// A hidden window keeps the app lifecycle ordinary on every
			// platform (no window-all-closed handler is installed here).
			const win = new BrowserWindow({ show: false });
			await win.loadURL("about:blank");
			// Window load is not a DevTools HTTP readiness barrier. Confirm the
			// endpoint before both production and smoke clients see the handshake.
			await waitForBrowserService(port, { signal: lifetime.signal });
			if (!lifetime.signal.aborted) console.log(`BROWSER_SERVICE_CDP ${port}`);
		} catch (err) {
			if (lifetime.signal.aborted) return; // Parent disconnect is normal.
			console.error("browser-service failed:", err);
			app.exit(1);
		}
	})();
} else {
	// Dev shell (LH_DEV_URL) runs BESIDE the packaged app, not instead of it:
	// its own userData so (a) the single-instance lock — checked below — doesn't
	// silently kill it, and (b) it never reads/writes the real app's
	// localStorage, auth.json, or logs. Must run before the lock check.
	if (process.env.LH_DEV_URL) {
		app.setPath("userData", `${app.getPath("userData")}-dev`);
	}

	// The whole normal boot — lock included — lives in this else: a helper is
	// a SECOND instance of this very binary on purpose (the running app owns
	// the lock), so it must never reach this check.
	if (!app.requestSingleInstanceLock()) {
		app.quit();
	} else {
		app.on("second-instance", () => {
			// A window hidden to the tray is still a window: restore it instead
			// of just focusing something invisible.
			const win = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
			if (win) {
				if (win.isMinimized()) win.restore();
				if (!win.isVisible()) win.show();
				win.focus();
			} else reopenWindow?.();
		});
		main();
	}
}

let serverProcess = null;
let chatgpt = null;
let chatgptChild = null;
let subscriptions = null;
let subscriptionChild = null;
// Per-launch request capability, never OAuth tokens and never renderer state.
let desktopAPISecret = null;
let reopenWindow = null;
const trustedAppWindows = new Set();
// Review reminders + tray (review feature, 2026-12-29). `reviewPrefs` mirrors
// userData/review-device.json; `isQuitting` is the single line between
// "close window → hide to tray" and a real quit (tray Quit / app-menu Quit /
// Ctrl+Q / update install / window-all-closed with closeToTray off).
let reviewStore = null;
let reviewPrefs = { closeToTray: true, launchAtLogin: false };
let isQuitting = false;
let tray = null;
let dueCount = 0;

// A GUI shell must never die to a stray exception (EPIPE dialogs, a race
// in an event handler): the window + child server are the product, and
// anything main-side is recoverable by logging it. Log-and-continue.
process.on("uncaughtException", (err) => {
	try {
		log(`uncaught: ${err?.stack ?? err}`);
	} catch {
		/* nothing left to write to */
	}
});

let stdoutState = "unobserved";

function stopMirroringStdout(err) {
	stdoutState = "broken";
	// The reader disappearing is normal. Keep other sink errors diagnosable
	// without routing them back through the failed sink.
	if (err?.code !== "EPIPE") log(`stdout failed: ${err?.stack ?? err}`);
}

/** A free TCP port (listen(0) → the kernel assigns one). The close→spawn
 *  race is theoretical; localhost ports are rarely contended, and a failed
 *  spawn surfaces in the health check with the child's stderr in the log. */
function freePort() {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.listen(0, "127.0.0.1", () => {
			const { port } = srv.address();
			srv.close(() => resolve(port));
		});
		srv.on("error", reject);
	});
}

/** BYOK keys: auth.json in userData, flat {VAR: value} map, 0600 —
 *  SERVER-MANAGED since the auth-keys wave (2026-09-19). This shell no
 *  longer reads or injects it: the child gets LH_AUTH_FILE below and does
 *  its own read/reflect/write, so a key saved in the settings page takes
 *  effect on the next model call — no restart. Real environment variables
 *  still win over the file inside the child (its documented rule). */

function log(line) {
	const stamp = new Date().toISOString();
	if (stdoutState !== "broken") {
		try {
			if (stdoutState === "unobserved") {
				// A failed pipe can emit an async error instead of throwing.
				// Don't let uncaughtException log back to that pipe (#1512).
				// Observe it only once we actually use the log mirror.
				process.stdout?.on("error", stopMirroringStdout);
				stdoutState = "mirroring";
			}
			console.log(`[lh ${stamp}] ${line}`);
		} catch (err) {
			stopMirroringStdout(err);
		}
	}
	// Belt and braces: also append to userData/logs so a misbehaving child
	// can be diagnosed after the window is gone. Best effort only.
	try {
		const dir = path.join(app.getPath("userData"), "logs");
		fs.mkdirSync(dir, { recursive: true });
		fs.appendFileSync(path.join(dir, "main.log"), `[${stamp}] ${line}\n`);
	} catch {
		/* best effort */
	}
}

/* ── Review feature (2026-12-29, SPEC §1.3 / §3.3 / §6.1) ──────────────────
 * Tray, close-to-tray, launch at login and system notifications. Everything
 * here is main-process plumbing around renderer-owned scheduling: the
 * ReviewProvider decides WHEN a reminder is due and calls window.lh.review;
 * main only persists device prefs, applies the OS login item, shows the
 * native notification and turns a click into "show window + lh:open-review".
 *
 * Boundary between hiding and quitting:
 *   - window close (X / Alt+F4 / window.close()) → event.preventDefault() +
 *     win.hide() only while `closeToTray` is on and this is NOT a real quit;
 *   - tray "退出", application-menu Quit (Ctrl+Q accelerator), macOS ⌘Q,
 *     update install and the closeToTray-off window-all-closed path all reach
 *     the ORIGINAL app.quit()/before-quit path: `isQuitting` flips true in
 *     before-quit, so the close handler lets the window close and killServer
 *     still cleans up the child server exactly as before.
 *
 * `backgroundThrottling: false` on the window (see createWindow) keeps the
 * renderer's reminder timers running while the window is hidden in the tray.
 */

/** Resolve a runtime icon: extraResources first when packaged (guaranteed
 *  outside the asar), then the asar copy under electron/assets. */
function reviewIconPath(name) {
	const dirs = [];
	if (app.isPackaged && typeof process.resourcesPath === "string") dirs.push(process.resourcesPath);
	dirs.push(path.join(__dirname, "assets"));
	for (const dir of dirs) {
		const candidate = path.join(dir, name);
		try {
			if (fs.existsSync(candidate)) return candidate;
		} catch {
			/* keep looking */
		}
	}
	return null;
}

function trayIconPath() {
	const order = process.platform === "win32" ? ["tray.ico", "tray.png"] : ["tray.png", "tray.ico"];
	for (const name of order) {
		const found = reviewIconPath(name);
		if (found) return found;
	}
	return null;
}

function reviewNotificationIcon() {
	const file = reviewIconPath("tray.png") ?? reviewIconPath("tray.ico");
	if (!file) return undefined;
	try {
		const image = nativeImage?.createFromPath?.(file);
		return image && !image.isEmpty() ? image : file;
	} catch {
		return file;
	}
}

/** Show/restore/focus the main window, recreating it if the platform closed
 *  it (macOS with closeToTray off). Returns the window, or null if creation
 *  failed. */
function showMainWindow() {
	let win = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed?.());
	if (!win) {
		try {
			win = reopenWindow?.();
		} catch (err) {
			log(`window reopen failed: ${err?.stack ?? err}`);
		}
		if (!win) return null;
	}
	if (win.isDestroyed?.()) return null;
	if (win.isMinimized?.()) win.restore();
	if (!win.isVisible?.()) win.show();
	win.focus();
	return win;
}

/** Tray "打开复习" and notification click: foreground the window and tell the
 *  renderer to open /review. preload buffers the event until React subscribes. */
function openReview(source) {
	const win = showMainWindow();
	if (!win) return;
	const send = () => {
		try {
			win.webContents.send("lh:open-review", { source });
		} catch (err) {
			log(`open-review send failed: ${err?.message ?? err}`);
		}
	};
	try {
		if (win.webContents.isLoadingMainFrame?.()) win.webContents.once("did-finish-load", send);
		else send();
	} catch {
		/* window mid-teardown — nothing to notify */
	}
}

/** The ONLY explicit "quit for real" entry point besides app.quit() paths. */
function quitForReal() {
	isQuitting = true;
	app.quit();
}

function trayLabels() {
	const { t } = menuLocalization();
	return {
		openMain: t("Open Main Window"),
		openReview: dueCount > 0 ? t("Open Review ({n})", { n: dueCount }) : t("Open Review"),
		quit: t("Quit {app}", { app: PRODUCT_NAME }),
		due: t("Review due: {n}", { n: dueCount }),
	};
}

function trayTooltipText() {
	return dueCount > 0 ? `${PRODUCT_NAME} · ${trayLabels().due}` : PRODUCT_NAME;
}

function buildTrayMenu() {
	const labels = trayLabels();
	return Menu.buildFromTemplate([
		{ label: labels.openMain, click: () => void showMainWindow() },
		{ label: labels.openReview, click: () => openReview("tray") },
		{ type: "separator" },
		{ label: labels.quit, click: () => quitForReal() },
	]);
}

/** Rebuild the tray tooltip + menu text (due count or UI language changed). */
function refreshTray() {
	if (!tray) return;
	try {
		if (tray.isDestroyed?.()) {
			tray = null;
			return;
		}
		tray.setToolTip(trayTooltipText());
		tray.setContextMenu(buildTrayMenu());
	} catch (err) {
		log(`tray: refresh failed (${err?.message ?? err})`);
	}
}

function createTray() {
	// Tests boot main() with Electron stubs that have no Tray; the real
	// binary always does. Failure here must never keep the app from starting.
	if (tray || typeof Tray !== "function") return;
	const icon = trayIconPath();
	if (!icon) {
		log("tray: icon asset missing — tray unavailable");
		return;
	}
	try {
		tray = new Tray(icon);
		tray.setToolTip(trayTooltipText());
		tray.setContextMenu(buildTrayMenu());
		// Windows: left click shows the window; right click opens the menu.
		tray.on("click", () => void showMainWindow());
		tray.on("double-click", () => void showMainWindow());
		log(`tray: ready (${path.basename(icon)})`);
	} catch (err) {
		log(`tray: failed (${err?.stack ?? err}) — continuing without tray`);
		try {
			tray?.destroy?.();
		} catch {
			/* nothing to clean up */
		}
		tray = null;
	}
}

function destroyTray() {
	const current = tray;
	tray = null;
	try {
		current?.destroy?.();
	} catch {
		/* already gone */
	}
}

/** Login-item arguments. On Windows the login entry starts the app with
 *  `--hidden`, so an autostart never opens a window over the user's work.
 *  Dev (`electron .`) needs the app path before the flag; packaged builds
 *  launch their own executable. Linux has no Electron login-item API. */
function loginItemSettingsFor(openAtLogin) {
	if (process.platform === "win32") {
		if (app.isPackaged) return { openAtLogin, args: ["--hidden"] };
		const appPath = app.getAppPath();
		return { openAtLogin, path: process.execPath, args: [appPath.includes(" ") ? `"${appPath}"` : appPath, "--hidden"] };
	}
	if (process.platform === "darwin") return { openAtLogin };
	return null;
}

/** Apply launchAtLogin to the OS. Only called when the pref changes (or to
 *  roll back a failed save) — never on every start, so a login item the user
 *  disabled in Task Manager / Startup Apps is not silently re-enabled. */
function applyLoginItemSetting(openAtLogin) {
	if (typeof app.setLoginItemSettings !== "function") return false;
	const settings = loginItemSettingsFor(openAtLogin);
	if (!settings) return false;
	app.setLoginItemSettings(settings);
	return true;
}

/** Read the OS state back for diagnostics / verification. */
function readLoginItemState(openAtLogin) {
	try {
		if (typeof app.getLoginItemSettings !== "function") return null;
		const settings = loginItemSettingsFor(openAtLogin);
		if (!settings) return null;
		const state = app.getLoginItemSettings({
			...(settings.path ? { path: settings.path } : {}),
			...(settings.args ? { args: settings.args } : {}),
		});
		return {
			openAtLogin: !!state?.openAtLogin,
			executableWillLaunchAtLogin: !!state?.executableWillLaunchAtLogin,
			launchItems: Array.isArray(state?.launchItems) ? state.launchItems.map((item) => ({ name: item?.name, path: item?.path, args: item?.args })) : [],
		};
	} catch {
		return null;
	}
}

/** Native review reminder. Returns {ok, reason?}: invalid payloads and
 *  unsupported platforms fail without throwing; click → show window + open
 *  /review. (OS-level "notifications are off" is not queryable in Electron;
 *  an asynchronous `failed` event is logged.) */
function showReviewNotification({ title, body, kind }) {
	if (typeof Notification !== "function" || (typeof Notification.isSupported === "function" && !Notification.isSupported())) {
		return { ok: false, reason: "not-supported" };
	}
	try {
		const icon = reviewNotificationIcon();
		const notification = new Notification({ title, body, ...(icon ? { icon } : {}) });
		notification.on("click", () => openReview("notification"));
		notification.on("failed", (_event, error) => log(`notification failed: ${error ?? "unknown error"}`));
		notification.on("show", () => log(`notification shown: kind=${kind}`));
		notification.show();
		return { ok: true };
	} catch (err) {
		log(`notification error: ${err?.message ?? err}`);
		return { ok: false, reason: "not-shown" };
	}
}

function startServer(port) {
	return new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			// Only the macOS backend needs this: Next's native title setter
			// otherwise checks this Node-mode process in as a foreground app.
			process.platform === "darwin"
				? ["--require", path.join(process.resourcesPath, "server-title-guard.cjs"), serverEntry()]
				: [serverEntry()],
			{
				cwd: path.dirname(serverEntry()),
				env: {
					...process.env,
					ELECTRON_RUN_AS_NODE: "1",
					NODE_ENV: "production",
					PORT: String(port),
					HOSTNAME: "127.0.0.1", // the server defaults to 0.0.0.0 — never
					LH_DATA_DIR: DATA_DIR(),
					// The auth/keys store — the child reads AND writes this file itself
					// (no env injection anymore: a spawn-time copy would shadow every
					// settings-page key change until restart; env wins over file).
					LH_AUTH_FILE: AUTH_FILE(),
					LH_DESKTOP_SERVER: "1",
					LH_DESKTOP_API_SECRET: desktopAPISecret,
				},
				stdio: ["ignore", "pipe", "pipe", "ipc"],
			},
		);
		serverProcess = child;
		chatgptChild = attachChatGPTChild(child, chatgpt);
		subscriptionChild = attachSubscriptionChild(child, subscriptions);
		const fwd = (buf) => buf.toString().trimEnd().split("\n").forEach((l) => l && log(`server: ${l}`));
		child.stdout.on("data", fwd);
		child.stderr.on("data", fwd);
		child.on("exit", (code, signal) => {
			log(`server exited (code=${code} signal=${signal})`);
			serverProcess = null;
			chatgptChild?.dispose();
			chatgptChild = null;
			subscriptionChild?.dispose();
			subscriptionChild = null;
			chatgpt?.close();
			subscriptions?.close();
		});
		resolve(child);
	});
}

/** No "ready" event exists — poll until the server answers (docs-confirmed). */
function waitUntilUp(url, tries = 150) {
	return new Promise((resolve, reject) => {
		const attempt = (n) => {
			const req = http.get(url, (res) => {
				res.resume();
				resolve(res.statusCode !== undefined);
			});
			req.on("error", () => {
				if (n <= 0) reject(new Error(`server never answered on ${url}`));
				else setTimeout(() => attempt(n - 1), 200);
			});
		};
		attempt(tries);
	});
}

function killServer() {
	chatgpt?.close();
	subscriptions?.close();
	if (!serverProcess) return;
	const child = serverProcess;
	serverProcess = null;
	child.kill("SIGTERM");
	setTimeout(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			/* already gone */
		}
	}, 3000);
}

/** Links leaving the app window may open only in a browser or mail client:
 *  the same schemes chat markdown makes clickable. Other schemes (smb:,
 *  file:, search-ms:, any app's custom handler) are dropped, and only the
 *  scheme is logged. */
const EXTERNAL_LINK_SCHEMES = new Set(["http:", "https:", "mailto:"]);
function openExternalLink(target) {
	let scheme = "unparseable";
	try {
		scheme = new URL(target).protocol;
	} catch { /* logged below */ }
	if (EXTERNAL_LINK_SCHEMES.has(scheme)) {
		void shell.openExternal(target);
		return;
	}
	log(`external link blocked (scheme ${scheme.slice(0, 40)})`);
}

/** Security posture (all defaults asserted explicitly; the guards are the
 *  checklist's own recommendations for localhost-app shells):
 *  - deny-by-default permission handler allowing only our loopback origin
 *    (groundwork for the mic/STT milestone — Electron auto-approves by
 *    default, we do not);
 *  - will-navigate pinned to the app origin; window.open always denied —
 *    external links go to the real browser via shell.openExternal, for
 *    http, https and mailto only (openExternalLink). */
function createWindow(url, beforeLoad, { hidden = false } = {}) {
	const win = new BrowserWindow({
		width: 1440,
		height: 900,
		title: PRODUCT_NAME,
		// The packaged app takes its icon from the EXE/desktop entry (the
		// upstream LearnHarness spiral + "非官方" badge); the development shell
		// uses the same PNG so the taskbar never shows Electron's default icon.
		...(!app.isPackaged && process.platform !== "darwin" ? { icon: path.join(__dirname, "..", "build", "icon.png") } : {}),
		// Merged chrome (owner, 2026-09-17): the system title bar is gone;
		// the app's own 60px header bands ARE the title bar. The traffic
		// lights float over the sidebar's LH wordmark band, vertically
		// Aligned to the PHASE PILL's drawn box, not the band's geometric
		// center (owner ask, 2026-09-17): macOS centers each 12px circle at
		// y+6.75, and the pill box center measures 29.25 in the running app
		// (band 0–59.5, pill box 19–39.5) — y 22.5 lands the circles at
		// 29.25, exactly on the pill. Wordmark gutter: components/sidebar.tsx.
		// Dragging comes from the renderer's .lh-drag bands (app/globals.css).
		...(process.platform === "darwin"
			? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 22.5 } }
			: {
				titleBarStyle: "hidden",
				// Native min/max/close on the right, at the OS's compact default
				// height. Do not force the zoom-invariant native overlay to match
				// the renderer's 60 CSS px bar: zooming out would cover its border.
				// The renderer reserves the actual width via env(titlebar-area-*).
				titleBarOverlay: chromeColors(appearance),
				// Keep the custom bar alone; Alt reveals the native menu.
				autoHideMenuBar: true,
			}),
		webPreferences: {
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			// Review reminders (SPEC §6.1): the renderer's scheduler (timers for
			// the daily digest + per-item snoozes) must keep firing while the
			// window is hidden in the tray. Chromium otherwise throttles hidden
			// timers to ~1/minute, which would turn a 20:00 reminder into 20:01+
			// and make 10-minute snoozes unreliable.
			backgroundThrottling: false,
			...(process.env.LH_DEV_URL ? { additionalArguments: ["--lh-web-subscriptions"] } : {}),
			preload: path.join(__dirname, "preload.cjs"),
		},
		// Live-resize + first-paint flash (owner, 2026-09-17): during a resize
		// the native window surface changes size before Chromium's compositor
		// has a frame at the new size, and the gap shows the window's NATIVE
		// background — Electron's default is white, glaring on a dark app.
		// The app's background for the rendered mode fills the lag instead
		// (chromeColors). `show: false` + ready-to-show is the same treatment
		// for first paint: the window appears only once the page has
		// actually rendered.
		backgroundColor: chromeColors(appearance).color,
		show: false,
		// Narrow-window behavior (owner, 2026-09-17): 640px is the floor —
		// below it even a wrapped chrome row gets cramped and the chat header
		// (lights gutter 92 + toggle + title) runs out of room. The sidebar
		// auto-closes below 928 = 640 + 288 (sidebar) in the renderer
		// (components/sidebar.tsx, SIDEBAR_AUTOCLOSE); its "lh:expand-window"
		// IPC widens the window back to that threshold.
		minWidth: 640,
		minHeight: 600,
	});

	trustedAppWindows.add(win);
	win.once("closed", () => trustedAppWindows.delete(win));
	// Close-to-tray vs real quit (see the review-feature block above):
	// hide only while closeToTray is on AND this close is not part of a quit.
	// preventDefault keeps the window (and its renderer timers) alive in the
	// tray; the real-quit paths set isQuitting in before-quit and fall through
	// to the normal close → window-all-closed → quit flow.
	win.on?.("close", (event) => {
		if (isQuitting || !reviewPrefs.closeToTray) return;
		event.preventDefault();
		win.hide();
	});
	const allowedOrigin = () => new URL(url).origin;
	// Deny-by-default; the ONLY grants are media (mic/STT groundwork) and
	// clipboard-sanitized-write — the copy affordances in the transcript
	// (md-blocks copy corners) call navigator.clipboard.writeText(), which
	// Chromium only honors with that permission (chrome-melt tweaks wave,
	// 2026-09-19; before this grant every copy silently rejected). Still
	// loopback-origin only — Electron's default is auto-approve-everything,
	// and we do not ship that.
	// "local-fonts": the appearance section's reading-font picker (2026-09-26).
	const allowedPermissions = new Set(["media", "clipboard-sanitized-write", "local-fonts"]);
	const fromOwnOrigin = (origin, permission) =>
		origin === allowedOrigin() && allowedPermissions.has(permission);
	session.defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
		const requestOrigin = details.requestingUrl ? new URL(details.requestingUrl).origin : null;
		callback(fromOwnOrigin(requestOrigin, permission));
	});
	session.defaultSession.setPermissionCheckHandler((_wc, permission, origin) => {
		return fromOwnOrigin(origin, permission);
	});

	win.webContents.on("will-navigate", (event, target) => {
		if (new URL(target).origin !== allowedOrigin()) {
			event.preventDefault();
			openExternalLink(target);
		}
	});
	win.webContents.setWindowOpenHandler(({ url: target }) => {
		openExternalLink(target);
		return { action: "deny" };
	});
	attachContextMenu(win, { Menu, localization: menuLocalization });

	beforeLoad?.(win);
	void win.loadURL(url);
	// Zoom truth reaches the renderer for EVERY load (reload, nav): the
	// renderer's --lh-zoom must never go stale. The fallback catcher below
	// covers ⌘= / layout variants the menu's ⌘Plus may not claim — menu-
	// claimed keys never reach before-input-event, so exactly one of the
	// two applies any given zoom keypress.
	win.webContents.on("did-finish-load", () => {
		win.webContents.send("lh:zoom", win.webContents.getZoomFactor());
		// A page reload is also how a language switch takes effect in the
		// renderer; rebuild the native menu against the same saved setting.
		installMenu();
		// Tray labels follow the same UI language.
		refreshTray();
	});
	win.webContents.on("before-input-event", (event, input) => {
		if (input.type !== "keyDown" || !(input.meta || input.control)) return;
		if (input.key === "=" || input.key === "+") zoomStep(win, +1);
		else if (input.key === "-") zoomStep(win, -1);
		else if (input.key === "0") applyZoom(win, 1);
		else return;
		event.preventDefault();
	});

	// `--hidden` (launch at login): a hidden first window keeps the renderer
	// alive in the tray; the user opens it from the tray / second launch.
	// Reopened windows (macOS after a real close) always show normally.
	win.once("ready-to-show", () => {
		if (!hidden) win.show();
	});
	return win;
}

/* ── Zoom (owner round 7, 2026-10-05): ⌘±/⌘0 as an OWNED ladder ──────────
 * The stock zoomIn/zoomOut roles change zoomLevel silently — the renderer
 * never learns the factor, and the native traffic lights (physical-fixed,
 * hiddenInset) drift out of relation to the scaled chrome: the graph
 * button rides away from them zoomed in, content slides under them
 * zoomed out. Here zoom is explicit: a factor ladder, applied through
 * setZoomFactor, and broadcast to the renderer ("lh:zoom" — it publishes
 * --lh-zoom so gutter lengths can divide by it and stay PHYSICAL-
 * constant). The traffic lights themselves stay at their construction
 * position ({x:16, y:22.5} — Electron 44 has NO runtime setter, only
 * the BrowserWindow option), which is HIG-correct anyway: native lights
 * hug the window corner while the web chrome compensates around them.
 * Vertical note: at large factors the taller bands' content centers
 * drift below the fixed lights — accepted (the alternative, moving the
 * lights, is impossible without rebuilding the window). */
const ZOOM_LADDER = [0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

/* ── Auto-update (Wave C, owner 2026-10-10: silent download + restart ─────
 * banner; checks at startup + every 24h) ─────────────────────────────────
 *
 * Feed: GitHub Releases (electron-builder.yml publish → app-update.yml,
 * baked + signed into the bundle). macOS needs the app signed (it is —
 * Developer ID) and updates ride the zip target (Squirrel.Mac); blockmaps
 * give differential downloads for free. Windows uses NSIS; Linux uses
 * AppImage or DebUpdater (6.8.9 supports deb; installation can request
 * administrator permission via the package manager — owner 2026-10-11).
 *
 * Hard rules:
 *  - DEV NEVER UPDATES: !app.isPackaged skips the updater entirely — the
 *    dev world runs `next dev` and has no signed bundle.
 *  - THE UPDATER CAN NEVER TAKE THE APP DOWN: every event and check is
 *    caught and logged (feed down, disk full, bad signature — all just
 *    log lines; the app keeps working, update or no update).
 *  - LH_UPDATE_FEED (env): overrides the baked GitHub feed with a generic
 *    local server — the pre-release verification drill (serve
 *    latest-mac.yml + zip + blockmap from any localhost HTTP dir and
 *    watch a real installed copy find/download/restart). Test-only seam.
 *
 * Install path: the downloaded update applies on quit (autoInstallOnAppQuit
 * — Squirrel.Mac stages natively and swaps on relaunch). The renderer
 * banner asks for an immediate restart via "lh:update-install"; we kill
 * the child server FIRST — deterministic ordering: the server lives
 * inside the .app bundle Squirrel is about to replace (extraResources),
 * and before-quit alone would race the swap. */
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
let autoUpdater = null; // electron-updater's, packaged builds only
// Observational only: this snapshot NEVER gates a check, download or install.
// The revision lets late subscribers reject an older in-flight IPC snapshot.
let updateState = { status: "idle", version: null, revision: 0 };

function reportUpdateStatus(status, version = null) {
	try {
		// A later check/error must not hide an update already staged for quit.
		if (updateState.status === "downloaded" && status !== "downloaded") return;
		updateState = { status, version: typeof version === "string" ? version : null, revision: updateState.revision + 1 };
		for (const win of BrowserWindow.getAllWindows()) {
			try {
				win.webContents.send("lh:update-status", updateState);
			} catch {
				/* window mid-teardown — snapshot retrieval covers a later load */
			}
		}
	} catch {
		/* Status reporting must never interrupt the updater. */
	}
}

/** Read the SAME data directory passed to the packaged server. Only an
 * explicit false opts out; absent/corrupt/unreadable settings keep updates ON.
 * Re-read for each automatic check so saving the toggle needs no restart. */
function automaticUpdatesEnabled() {
	try {
		const settings = JSON.parse(fs.readFileSync(path.join(DATA_DIR(), "settings.json"), "utf8"));
		return settings?.general?.autoUpdate !== false;
	} catch {
		return true;
	}
}

function checkForUpdates({ manual = false } = {}) {
	if (!autoUpdater) return;
	if (!manual && !automaticUpdatesEnabled()) {
		log("auto-update: automatic check skipped (turned off in Settings)");
		return;
	}
	// Do not gate on display state: a stale spinner/error must never disable
	// future background checks. electron-updater owns its in-flight work.
	autoUpdater
		.checkForUpdates()
		.then((result) => {
			// A declined check (e.g. an unsupported package) establishes no
			// latest-version claim. Real results arrive through updater events.
			if (!result) reportUpdateStatus("idle");
		})
		.catch((err) => {
			log(`update check failed: ${err?.message ?? err}`);
			reportUpdateStatus("error");
		});
}

function installUpdateNow() {
	// Kill the server BEFORE the quit-and-install (see block comment).
	try {
		killServer();
	} catch {
		/* already dead */
	}
	autoUpdater?.quitAndInstall();
}

function setupAutoUpdater() {
	if (!app.isPackaged) {
		log("auto-update: dev build — updater disabled");
		reportUpdateStatus("disabled");
		return;
	}
	// Localized fork: the upstream update feed would replace this Chinese
	// build with the upstream English release. Keep the updater off unless a
	// maintainer explicitly opts in (LH_ENABLE_UPDATES=1). Tests keep the
	// upstream updater logic exercised via NODE_ENV=test.
	if (process.env.NODE_ENV !== "test" && process.env.LH_ENABLE_UPDATES !== "1") {
		log("auto-update: localized fork — automatic updates disabled");
		reportUpdateStatus("disabled");
		return;
	}
	try {
		autoUpdater = require("electron-updater").autoUpdater;
	} catch (err) {
		log(`auto-update: electron-updater unavailable (${err?.message ?? err}) — updates disabled`);
		reportUpdateStatus("disabled");
		return;
	}
	const feed = process.env.LH_UPDATE_FEED;
	if (feed) {
		autoUpdater.setFeedURL({ provider: "generic", url: feed });
		log(`auto-update: LH_UPDATE_FEED override → ${feed}`);
	}
	autoUpdater.autoDownload = true;
	autoUpdater.autoInstallOnAppQuit = true;
	// Route every updater log line through the shell's own log (userData/
	// logs/main.log) — feed failures must be diagnosable after the fact.
	autoUpdater.logger = {
		info: (m) => log(`updater: ${m}`),
		warn: (m) => log(`updater warn: ${m}`),
		debug: (m) => {}, // too chatty for the persistent log
		error: (m) => log(`updater error: ${m}`),
	};
	autoUpdater.on("checking-for-update", () => reportUpdateStatus("checking"));
	autoUpdater.on("update-available", (info) => reportUpdateStatus("downloading", info?.version));
	autoUpdater.on("update-not-available", () => reportUpdateStatus("up-to-date"));
	autoUpdater.on("update-downloaded", (info) => {
		log(`update downloaded: ${info?.version} — banner shown`);
		reportUpdateStatus("downloaded", info?.version);
	});
	autoUpdater.on("error", (err) => {
		log(`updater error: ${err?.message ?? err}`);
		reportUpdateStatus("error");
	});
	// The old AppImage process receives the destination after installation,
	// before relaunch. No migration or repair is attempted during startup.
	if (process.platform === "linux") {
		autoUpdater.on("appimage-filename-updated", (newPath) => {
			try {
				const xdgDataHome = process.env.XDG_DATA_HOME;
				const dataHome = xdgDataHome && path.isAbsolute(xdgDataHome) ? xdgDataHome : path.join(app.getPath("home"), ".local", "share");
				const dir = path.join(dataHome, "applications");
				const { rewritten, failed } = repointDesktopEntries({ dir, oldPath: process.env.APPIMAGE, newPath });
				log(`auto-update: AppImage renamed to ${newPath}; menu entries repointed: ${rewritten.join(", ") || "none"}`);
				if (failed.length) log(`auto-update: menu entries skipped: ${failed.join(", ")}`);
			} catch (err) {
				log(`auto-update: menu entry repoint failed (${err?.message ?? err})`);
			}
		});
	}
}

/** One result surface for manual checks. Preload buffers the navigation
 * request until React subscribes, including when all macOS windows closed. */
function checkForUpdatesFromMenu() {
	try {
		const win = BrowserWindow.getAllWindows()[0] ?? reopenWindow?.();
		if (win) {
			if (win.isMinimized()) win.restore();
			win.focus();
			const openSettings = () => {
				try { win.webContents.send("lh:open-settings", "general"); } catch { /* window closed */ }
			};
			if (win.webContents.isLoadingMainFrame()) win.webContents.once("did-finish-load", openSettings);
			else openSettings();
		}
	} catch {
		/* Navigation failure must not prevent the manual check. */
	}
	checkForUpdates({ manual: true });
}

function zoomStep(win, dir) {
	const current = win.webContents.getZoomFactor();
	const next =
		dir > 0
			? ZOOM_LADDER.find((f) => f > current + 0.001) ?? ZOOM_LADDER[ZOOM_LADDER.length - 1]
			: [...ZOOM_LADDER].reverse().find((f) => f < current - 0.001) ?? ZOOM_LADDER[0];
	applyZoom(win, next);
}

function applyZoom(win, factor) {
	factor = Math.min(2, Math.max(0.75, factor)); // ladder clamps; ⌘0 = 1
	win.webContents.setZoomFactor(factor);
	win.webContents.send("lh:zoom", factor);
}

/** Resolve the saved UI language for native chrome (menu + context menu). */
function menuLocalization() {
	const locale = readLocale(serverDataDir({
		devUrl: process.env.LH_DEV_URL, env: process.env,
		packagedDataDir: DATA_DIR(), repoRoot: path.join(__dirname, ".."),
	}));
	return { locale, t: createT(locale), localizeRoles: locale === "zh-CN" };
}

/** Factual upstream attribution shown in the About surface (never a product
 *  name). Kept bilingual here: electron/i18n-zh.json owns the menu labels,
 *  this legal line is fork copy and is not in the upstream catalog. */
function aboutAttribution(locale) {
	const zh = locale === "zh-CN";
	return zh
		? `LearnHarness 非官方二创版是基于 Amos Blomqvist 的 LearnHarness（AGPL-3.0）的独立衍生作品。本作是非官方二创版，与上游项目没有隶属关系，也未获得其背书；上游名称、图标与官方发布归其作者所有。\n\n上游项目：${UPSTREAM_URL}\n许可证：GNU AGPL-3.0`
		: `LearnHarness 非官方二创版 (this unofficial build) is an independent derivative of LearnHarness by Amos Blomqvist (AGPL-3.0). It is an unofficial fan build, not affiliated with or endorsed by the upstream project; the upstream name, icon and official releases belong to their author.\n\nUpstream: ${UPSTREAM_URL}\nLicense: GNU AGPL-3.0`;
}

/** About surface. macOS uses the native panel (configured in installMenu);
 *  Windows/Linux get a real dialog because there is no native About panel —
 *  this is the in-app entry that carries the upstream attribution. */
function showAboutDialog() {
	const { locale, t } = menuLocalization();
	const zh = locale === "zh-CN";
	const brand = zh ? BRAND_NAME_ZH : PRODUCT_NAME;
	const options = {
		type: "info",
		title: t("About {app}", { app: brand }),
		message: `${brand} ${app.getVersion?.() ?? ""}`.trim(),
		detail: aboutAttribution(locale),
		buttons: [zh ? "确定" : "OK"],
		noLink: true,
	};
	const win = BrowserWindow.getFocusedWindow?.() ?? BrowserWindow.getAllWindows()[0];
	return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
}

/** macOS needs an application menu with the Edit roles — without one,
 *  Cmd+C/V/A do nothing in the renderer. Everything else stays minimal. */
function installMenu() {
	const { locale, t } = menuLocalization();
	const zh = locale === "zh-CN";
	// The display name in both UI languages; app.name stays APP_INTERNAL_NAME.
	const brand = zh ? BRAND_NAME_ZH : PRODUCT_NAME;
	// Native About panel (macOS; also Linux where supported): name + factual
	// attribution. Windows gets the dialog below instead.
	app.setAboutPanelOptions?.({
		applicationName: brand,
		applicationVersion: app.getVersion?.() ?? "",
		copyright: `LearnHarness 非官方二创版 · AGPL-3.0 · Based on LearnHarness by Amos Blomqvist`,
		credits: aboutAttribution(locale),
		website: UPSTREAM_URL,
	});
	// Role items keep Electron's role behavior. Add explicit Chinese labels
	// only in Chinese mode so the English menu stays exactly upstream's.
	const role = (name, key, params) => zh ? { role: name, label: t(key, params) } : { role: name };
	const template = [
		{
			label: brand,
			submenu: [
				// macOS: Electron's native About panel. Windows/Linux: our own
				// dialog so the entry exists and shows the upstream attribution.
				process.platform === "darwin"
					? role("about", "About {app}", { app: brand })
					: { label: t("About {app}", { app: brand }), click: () => void showAboutDialog() },
				// Manual checks report their result in Settings → General.
				{ label: t("Check for Updates…"), click: () => checkForUpdatesFromMenu() },
				{ type: "separator" },
				role("hide", "Hide {app}", { app: brand }),
				role("hideOthers", "Hide Others"),
				{ type: "separator" },
				// Ctrl+Q / ⌘Q is a REAL quit: the role calls app.quit(), which
				// fires before-quit (isQuitting = true) so close-to-tray does not
				// swallow it. The explicit accelerator also binds Ctrl+Q on
				// Windows/Linux, where the stock quit role has none.
				{ ...role("quit", "Quit {app}", { app: brand }), accelerator: "CommandOrControl+Q" },
			],
		},
		{ label: t("Edit"), submenu: [role("undo", "Undo"), role("redo", "Redo"), { type: "separator" }, role("cut", "Cut"), role("copy", "Copy"), role("paste", "Paste"), role("selectAll", "Select All")] },
		{
			label: t("View"),
			submenu: [
				role("reload", "Reload"),
				role("toggleDevTools", "Toggle Developer Tools"),
				{ type: "separator" },
				// OWNED zoom (see applyZoom): the roles change zoomLevel
				// silently; these broadcast the factor and re-seat the
				// traffic lights. The renderer's --lh-zoom depends on
				// hearing every change.
				{
					label: t("Actual Size"),
					accelerator: "CommandOrControl+0",
					click: () => applyZoom(BrowserWindow.getAllWindows()[0], 1),
				},
				{
					label: t("Zoom In"),
					accelerator: "CommandOrControl+Plus",
					click: () => zoomStep(BrowserWindow.getAllWindows()[0], +1),
				},
				{
					label: t("Zoom Out"),
					accelerator: "CommandOrControl+-",
					click: () => zoomStep(BrowserWindow.getAllWindows()[0], -1),
				},
				{ type: "separator" },
				role("togglefullscreen", "Toggle Full Screen"),
			],
		},
		zh ? { role: "windowMenu", label: t("Window") } : { role: "windowMenu" },
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function main() {
	app.on("window-all-closed", () => {
		chatgpt?.pause();
		subscriptions?.pause();
		// macOS convention: the app stays resident, reactivated from the Dock.
		if (process.platform !== "darwin") app.quit();
	});

	// The child must not outlive us — cover every quit path. This is also the
	// single place that marks a REAL quit: every close-to-tray path checks
	// `isQuitting`, so app.quit() (tray Quit, menu Quit / Ctrl+Q, update
	// install, window-all-closed) closes the window instead of hiding it and
	// the original killServer cleanup still runs.
	app.on("before-quit", () => {
		isQuitting = true;
		killServer();
	});
	app.on("will-quit", destroyTray);
	process.on("exit", killServer);
	process.on("SIGHUP", killServer);

	await app.whenReady();

	// Read the same record/custom theme the server uses before constructing
	// any native window, including the external development shell.
	const dataDir = serverDataDir({
		devUrl: process.env.LH_DEV_URL, env: process.env,
		packagedDataDir: DATA_DIR(), repoRoot: path.join(__dirname, ".."),
	});
	appearance = readAppearance(dataDir);
	nativeTheme.themeSource = themeSourceFor(appearance.mode);
	// Review device prefs must be known before the first window exists: the
	// window's close handler reads reviewPrefs.closeToTray on every close.
	reviewStore = createDevicePrefsStore(app.getPath("userData"), { log });
	reviewPrefs = reviewStore.read();

	// Dev mode: point at a running `next dev` server (LH_DEV_URL) — no
	// spawn, no packaging, full HMR. The rest of this shell still applies
	// (guards, menu, single instance).
	const devUrl = process.env.LH_DEV_URL;
	const url = devUrl ?? `http://127.0.0.1:${await freePort()}`;
	if (!devUrl) {
		desktopAPISecret = randomBytes(32).toString("hex");
		const ownedOrigin = new URL(url).origin;
		// All URLs, not only /api: remove the header again on external redirects.
		session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ["<all_urls>"] }, (details, callback) => {
			callback({ requestHeaders: desktopAPIHeaders(details, ownedOrigin, desktopAPISecret, [...trustedAppWindows]) });
		});
		chatgpt = createChatGPT({
			store: fileStore(path.join(app.getPath("userData"), "chatgpt-credentials.json")),
			openExternal: (target) => shell.openExternal(target),
			onChange: (value) => {
				chatgptChild?.send(value);
				for (const win of BrowserWindow.getAllWindows()) win.webContents.send("lh:chatgpt:changed", value.notifyCatalogReaders);
			},
		});
		subscriptions = createSubscriptions({
			directory: app.getPath("userData"),
			loadSDK: () => loadSubscriptionSDK(path.dirname(serverEntry())),
			openExternal: (target) => shell.openExternal(target),
			onChange: (snapshot) => {
				subscriptionChild?.send(snapshot);
				for (const win of BrowserWindow.getAllWindows()) win.webContents.send("lh:subscriptions:changed");
			},
		});
		await subscriptions.ready;
		log(`starting server: ${serverEntry()}`);
		log(`data dir: ${DATA_DIR()}${fs.existsSync(AUTH_FILE()) ? " · auth.json: present" : " · auth.json: ABSENT (no BYOK keys yet)"}`);
		await startServer(new URL(url).port);
		await waitUntilUp(url);
		log(`server up: ${url}`);
	} else {
		log(`dev mode: ${devUrl} — waiting for server`);
		const { waitForDevServer } = require("./dev-server-readiness.cjs");
		const startup = new AbortController();
		const cancelStartup = () => startup.abort(new Error("Development startup cancelled by application quit"));
		app.once("before-quit", cancelStartup);
		try {
			await waitForDevServer(devUrl, { signal: startup.signal });
			if (startup.signal.aborted) return;
			log(`dev server ready: ${devUrl}`);
		} catch (error) {
			if (!startup.signal.aborted) {
				log(`dev server startup failed: ${error?.message ?? error}`);
				app.exit(1);
			}
			return;
		} finally {
			app.removeListener("before-quit", cancelStartup);
		}
	}

	registerUIPreferences({ ipcMain, BrowserWindow, trustedAppWindows, origin: new URL(url).origin, profile: app.getPath("userData") });
	// Account cloud session tokens: safeStorage-encrypted in userData, narrow IPC only.
	registerAccountStorage({ ipcMain, app, safeStorage, BrowserWindow, trustedAppWindows, origin: new URL(url).origin });

	// Review reminders (SPEC §6.1): device prefs, native notification, tray due
	// count. Same trust rule as every other desktop IPC — only the trusted app
	// window's main frame at the exact app origin. Main re-validates every
	// payload (electron/review-device.cjs); the renderer supplies no path.
	const requireTrustedReview = (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) {
			throw new Error("Untrusted desktop request.");
		}
	};
	ipcMain.handle("lh:review:device-prefs:get", (event) => {
		requireTrustedReview(event);
		return { closeToTray: reviewPrefs.closeToTray, launchAtLogin: reviewPrefs.launchAtLogin };
	});
	ipcMain.handle("lh:review:device-prefs:set", (event, patch) => {
		requireTrustedReview(event);
		let parsed;
		try {
			parsed = parseDevicePrefsPatch(patch);
		} catch {
			throw new Error("Invalid device preferences.");
		}
		const previous = reviewPrefs;
		const next = { ...previous, ...parsed };
		if (next.closeToTray === previous.closeToTray && next.launchAtLogin === previous.launchAtLogin) return { ...previous };
		const loginChanged = next.launchAtLogin !== previous.launchAtLogin;
		if (loginChanged) {
			if (process.platform === "win32" || process.platform === "darwin") {
				try {
					applyLoginItemSetting(next.launchAtLogin);
					log(`review: launch-at-login → ${next.launchAtLogin} (os readback: ${readLoginItemState(next.launchAtLogin)?.openAtLogin ?? "n/a"})`);
				} catch (err) {
					log(`review: launch-at-login failed (${err?.message ?? err})`);
					throw new Error("Could not update launch at login.");
				}
			} else if (next.launchAtLogin) {
				throw new Error("Launch at login is not supported on this platform.");
			}
		}
		try {
			reviewStore.write(next);
		} catch (err) {
			log(`review: device prefs write failed (${err?.message ?? err})`);
			// Keep the OS and the file in agreement if the save failed.
			if (loginChanged) {
				try {
					applyLoginItemSetting(previous.launchAtLogin);
				} catch {
					/* best-effort rollback */
				}
			}
			throw new Error("Could not save device preferences.");
		}
		reviewPrefs = next;
		return { closeToTray: reviewPrefs.closeToTray, launchAtLogin: reviewPrefs.launchAtLogin };
	});
	ipcMain.handle("lh:review:notify", (event, payload) => {
		requireTrustedReview(event);
		let parsed;
		try {
			parsed = parseNotifyPayload(payload);
		} catch {
			return { ok: false, reason: "invalid-payload" };
		}
		return showReviewNotification(parsed);
	});
	ipcMain.handle("lh:review:due-count", (event, count) => {
		requireTrustedReview(event);
		const next = normalizeDueCount(count);
		if (next === null) return { ok: false };
		if (next !== dueCount) {
			dueCount = next;
			refreshTray();
		}
		return { ok: true };
	});

	// Renderer controls contain no token/URL/code operation. The separate server
	// child is the only recipient of credential leases over inherited IPC.
	ipcMain.handle("lh:chatgpt:control", async (event, command) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) return { error: "Untrusted desktop request." };
		if (!chatgpt || !serverProcess?.connected) return { available: false, pending: false, activeId: null, accounts: [], error: "ChatGPT sign-in requires the desktop app's private server connection. Browser-only and externally launched development servers keep API-key connections." };
		return chatGPTControl(command, chatgpt);
	});

	ipcMain.handle("lh:subscriptions:control", async (event, command) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		if (!subscriptions || !serverProcess?.connected) {
			if (command?.op === "status") return [];
			throw new Error("Subscription sign-in requires the desktop app's private server connection.");
		}
		return subscriptionControl(command, subscriptions);
	});

	// The dev shell has no browser tabs. Only a one-use action on its own
	// Next server may be resolved here; never accept an arbitrary external URL.
	ipcMain.handle("lh:subscriptions:web-browser", async (event, action) => {
		if (!devUrl || !trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted development request.");
		await openWebSubscriptionBrowser(action, new URL(url).origin, { openExternal: (target) => shell.openExternal(target) });
	});

	ipcMain.handle("lh:attachment:pick", (event, mode) => pickAttachmentPath(event, mode, {
		BrowserWindow, dialog, trustedAppWindows, origin: new URL(url).origin,
	}));

	// Only the trusted app window can open this fixed directory. The
	// renderer supplies no path (and this channel cannot open a file).
	ipcMain.handle("lh:plugins:open-folder", async (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		const folder = path.join(dataDir, "plugins");
		if (!(await fs.promises.lstat(folder)).isDirectory() || await shell.openPath(folder)) throw new Error("Could not open the plugins folder.");
	});

	installMenu();
	// Tray exists independently of closeToTray: it is how a hidden window is
	// brought back, how /review is opened from the tray, and where the real
	// "退出" lives. A tray failure is logged and the app keeps working.
	createTray();

	// Auto-update (Wave C): wire the updater before the window so the
	// banner channel is live from first paint; the first check and the 24h
	// interval fire after it below. setupAutoUpdater's contract: failures
	// are log lines — this can never block boot.
	setupAutoUpdater();
	// Same sender rule as lh:update:get/check. ipcMain.on has no reply channel,
	// so an untrusted request is dropped and logged.
	ipcMain.on("lh:update-install", (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) {
			log("auto-update: ignored install request from an untrusted sender");
			return;
		}
		installUpdateNow();
	});
	ipcMain.handle("lh:update:get", (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		return updateState;
	});
	ipcMain.handle("lh:update:check", (event) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) throw new Error("Untrusted desktop request.");
		checkForUpdates({ manual: true });
	});

	// Sidebar-at-narrow-window (owner, 2026-09-17): the renderer auto-closes
	// the sidebar below SIDEBAR_AUTOCLOSE (928px); opening it again at that
	// width asks the window to widen instead — the layout never has to
	// accommodate a narrow window + open sidebar. Top-left stays fixed, the
	// window grows right. No-op when already wide.
	// The renderer's first paint can race did-finish-load — it asks for
	// the current factor itself (mirrors "lh:zoom" pushes).
	ipcMain.handle("lh:zoom:get", (event) => BrowserWindow.fromWebContents(event.sender)?.webContents.getZoomFactor() ?? 1);
	ipcMain.on("lh:expand-window", (event, minimumCssWidth) => expandAppWindow(event, minimumCssWidth, {
		BrowserWindow, screen, trustedAppWindows, origin: new URL(url).origin, sidebarThreshold: SIDEBAR_AUTOCLOSE,
	}));
	// The renderer reports every appearance write (and the record on load):
	// the chrome follows without a restart.
	ipcMain.on("lh:appearance", (event, next) => {
		if (!trustedAppWindows.has(BrowserWindow.fromWebContents(event.sender)) || !trustedSender(event, new URL(url).origin, BrowserWindow)) return;
		appearance = normalizeAppearance(next);
		nativeTheme.themeSource = themeSourceFor(appearance.mode);
		for (const win of BrowserWindow.getAllWindows()) applyChrome(win);
	});
	reopenWindow = () => { chatgpt?.resume(); subscriptions?.resume(); return createWindow(url); };
	app.on("activate", () => {
		// macOS convention: the app stays resident. A window hidden to the tray
		// is still a window, so clicking the Dock icon must show it again.
		const win = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
		if (!win) reopenWindow();
		else if (!win.isVisible()) {
			if (win.isMinimized()) win.restore();
			win.show();
			win.focus();
		}
	});
	createWindow(url, firstWindow => {
		const fromFirstWindow = event => !firstWindow.isDestroyed() && event.sender === firstWindow.webContents &&
			trustedSender(event, new URL(url).origin, BrowserWindow);
		let messages;
		// Fork: the packaged app's startup announcement feed
		// (electron/startup-messages.cjs, learnharness.ai) promotes the official
		// LearnHarness product and its download links. It is disabled by
		// default so this unofficial build never shows upstream announcements; a
		// maintainer can opt back in explicitly with LH_ENABLE_UPSTREAM_FEED=1
		// and is then responsible for the upstream content shown.
		if (app.isPackaged && !devUrl && process.env.LH_ENABLE_UPSTREAM_FEED === "1") {
			const { dismissalStore, startMessages } = require("./startup-messages.cjs");
			messages = startMessages(firstWindow, dismissalStore(app.getPath("userData")), app.getVersion());
		} else if (app.isPackaged && !devUrl) {
			log("startup-message feed: upstream announcements disabled by default (LH_ENABLE_UPSTREAM_FEED=1 to opt in)");
		}
		ipcMain.handle("lh:startup-message:take", event => messages && fromFirstWindow(event) ? messages.take() : null);
		ipcMain.handle("lh:startup-message:dismiss", (event, id) => !!messages && fromFirstWindow(event) && messages.dismiss(id));
	}, { hidden: START_HIDDEN });
	log(`window open: ${url}`);
	// Startup + 24h checks stay main-owned and read the current preference.
	// No renderer subscription is required; late loads retrieve the snapshot.
	if (autoUpdater) {
		checkForUpdates();
		setInterval(() => checkForUpdates(), UPDATE_CHECK_INTERVAL_MS);
	}
}
