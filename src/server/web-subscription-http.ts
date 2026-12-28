import { NATIVE_SUBSCRIPTIONS } from "../core/contracts/subscriptions.ts";
import { subscriptionRequestOrigin } from "./desktop-access.ts";
import { webSubscriptionOwner, webSubscriptionsEnabled, webSubscriptionStatus } from "./web-subscriptions.ts";
import { translate } from "../../lib/i18n/translate.ts";
import { currentUiLocale } from "./locale.ts";

// Lives in desktop-access.ts so proxy.ts can share it without loading the
// subscription runtime; re-exported for existing callers.
export { subscriptionRequestOrigin };

const HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
function authorized(request: Request): boolean {
	const origin = subscriptionRequestOrigin(request);
	if (!origin || request.headers.get("x-learnharness-subscriptions") !== "1") return false;
	if (request.headers.get("sec-fetch-site") === "cross-site") return false;
	const supplied = request.headers.get("origin");
	return request.method === "GET" ? !supplied || supplied === origin : supplied === origin;
}
function error(message: string, status: number) { return Response.json({ error: message }, { status, headers: HEADERS }); }
export async function subscriptionControlsResponse(request: Request): Promise<Response> {
	const locale = currentUiLocale();
	if (!webSubscriptionsEnabled()) return error(translate(locale, "Web subscription controls are unavailable in desktop-owned mode."), 404);
	if (!authorized(request)) return error(translate(locale, "Subscription controls require a same-origin request from this unofficial build."), 403);
	try {
		if (request.method === "GET") return Response.json(await webSubscriptionStatus(), { headers: HEADERS });
		if (request.method !== "POST") return error(translate(locale, "Unsupported method."), 405);
		if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return error(translate(locale, "Expected JSON."), 415);
		// Bound both advertised and streamed input before parsing commands.
		if (Number(request.headers.get("content-length")) > 16384) return error(translate(locale, "Request too large."), 413);
		const reader = request.body?.getReader();
		if (!reader) return error(translate(locale, "Expected a command."), 400);
		const chunks: Uint8Array[] = []; let size = 0;
		try {
			for (;;) {
				const next = await reader.read(); if (next.done) break;
				size += next.value.byteLength;
				if (size > 16384) { await reader.cancel(); return error(translate(locale, "Request too large."), 413); }
				chunks.push(next.value);
			}
		} finally { reader.releaseLock(); }
		const command: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		if (!command || typeof command !== "object" || Array.isArray(command)) return error(translate(locale, "Invalid command."), 400);
		const fields = command as Record<string, unknown>;
		const providerId = fields.providerId;
		if (providerId !== "chatgpt" && !NATIVE_SUBSCRIPTIONS.some((provider) => provider.providerId === providerId)) return error(translate(locale, "Unsupported connection."), 400);
		const allowed = providerId === "chatgpt" ? ["login", "cancel", "select", "disconnect", "logout", "consent"] : ["login", "cancel", "respond", "open", "retry", "disconnect", "consent"];
		if (typeof fields.op !== "string" || !allowed.includes(fields.op)) return error(translate(locale, "Unsupported control."), 400);
		return Response.json(await webSubscriptionOwner().control(providerId as string, fields, subscriptionRequestOrigin(request)!), { headers: HEADERS });
	} catch {
		return error(translate(locale, "The subscription connection could not be changed. Retry or reconnect in Providers."), 400);
	}
}
/** One-use same-origin navigation. Full provider authorization URLs go only to
 * a top-level browser redirect, never status JSON, the SSE bus or application JS. */
export async function subscriptionBrowserResponse(request: Request): Promise<Response> {
	const locale = currentUiLocale();
	if (!webSubscriptionsEnabled()) return error(translate(locale, "Unavailable."), 404);
	const origin = subscriptionRequestOrigin(request);
	if (!origin || (request.method === "POST" ? !authorized(request) : request.headers.get("sec-fetch-site") !== "same-origin")) return error(translate(locale, "Open sign-in from this unofficial build."), 403);
	const id = new URL(request.url).searchParams.get("id");
	if (!id || !/^[0-9a-f-]{36}$/.test(id)) return error(translate(locale, "This sign-in action is no longer available."), 410);
	const target = await webSubscriptionOwner().takeBrowserAction(id, origin);
	if (!target) return error(translate(locale, "This sign-in action is no longer available."), 410);
	return new Response(null, { status: 303, headers: { ...HEADERS, Location: target } });
}
