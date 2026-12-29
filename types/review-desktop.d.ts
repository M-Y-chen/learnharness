/**
 * Review feature — desktop bridge types (SPEC §1.3 / §3.3 / §6.1).
 *
 * Runtime implementation: electron/preload.cjs exposes `window.lh.review`;
 * main validates and persists through electron/review-device.cjs. The
 * canonical `Window.lh` declaration lives in components/sidebar.tsx and
 * references `DesktopReviewBridge` from here.
 *
 * Everything is Electron-only: in a browser `window.lh` is undefined and the
 * ReviewProvider stays in-app (no system notifications, no tray).
 */

/** Device-local review preferences (never synced). Stored in
 *  `<userData>/review-device.json`; defaults: closeToTray true, launchAtLogin false. */
export interface ReviewDevicePrefs {
	closeToTray: boolean;
	launchAtLogin: boolean;
}

/** Partial update accepted by `setDevicePrefs`. Unknown keys and non-boolean
 *  values are rejected by main; the promise resolves to the FULL new prefs. */
export interface ReviewDevicePrefsPatch {
	closeToTray?: boolean;
	launchAtLogin?: boolean;
}

/** `kind` is a closed set: "digest" = daily/startup-catch-up summary,
 *  "snooze" = a snoozed item's one-shot reminder. */
export type ReviewNotifyKind = "digest" | "snooze";

/** Validation in main: title must be non-empty (newlines collapse to spaces),
 *  body must be a string (may be empty), kind exactly "digest" | "snooze".
 *  Overlong text is clipped — title to 120 chars, body to 2000 chars with an
 *  ellipsis — so a long knowledge-point title can never make a reminder fail. */
export interface ReviewNotifyPayload {
	title: string;
	body: string;
	kind: ReviewNotifyKind;
}

/** `notify` never rejects for expected failures: {ok:true} means the native
 *  notification was handed to the OS; {ok:false, reason} means the payload was
 *  rejected ("invalid-payload"), the platform cannot show notifications
 *  ("not-supported"), or constructing/showing it failed ("not-shown"). */
export interface ReviewNotifyResult {
	ok: boolean;
	reason?: "invalid-payload" | "not-supported" | "not-shown" | "untrusted";
}

/** Delivered by `onOpenReview`: notification click → "notification", tray
 *  "打开复习" → "tray"; "unknown" covers a missing/unexpected source. */
export interface ReviewOpenEvent {
	source: "tray" | "notification" | "unknown";
}

export interface DesktopReviewBridge {
	/** Reads `{closeToTray, launchAtLogin}` from userData/review-device.json. */
	getDevicePrefs(): Promise<ReviewDevicePrefs>;
	/** Persists the patch and applies it immediately (closeToTray takes effect
	 *  on the next window close; launchAtLogin calls `app.setLoginItemSettings`).
	 *  Rejects on an invalid payload or an untrusted sender. */
	setDevicePrefs(patch: ReviewDevicePrefsPatch): Promise<ReviewDevicePrefs>;
	/** Shows a native system notification (allowed while hidden in the tray).
	 *  Clicking it shows/focuses the window and emits `lh:open-review`. */
	notify(payload: ReviewNotifyPayload): Promise<ReviewNotifyResult>;
	/** Subscribes to open-review requests; an event that arrived before the
	 *  subscriber existed is delivered once. Returns the unsubscribe function. */
	onOpenReview(cb: (event: ReviewOpenEvent) => void): () => void;
	/** Updates the tray tooltip and menu label (`0..9999`); invalid values
	 *  resolve `{ok:false}`. Optional for UI. */
	setDueCount(count: number): Promise<{ ok: boolean }>;
}
