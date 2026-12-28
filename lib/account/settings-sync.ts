/**
 * Qingxue account cloud — settings sanitization for `desktop.settings` (pure).
 *
 * Only explicit user preferences sync. Defence in depth on top of the
 * settings schema (which already keeps secrets out):
 *
 *  - only known top-level sections are uploaded/applied; unknown/future
 *    sections stay local (forward-compat for the app, no surprise uploads);
 *  - device-local fields never leave or get overwritten:
 *      customProvider.credentialBindingId, agent.fileAccess, agent.prompts;
 *  - any recursively-named key that looks like a credential (api_key, token,
 *    secret, password, credential, oauth, authorization, cookie, session, …)
 *    is dropped, even if a future settings field accidentally introduced one;
 *  - identifier-keyed maps (agent.tools, records, agent.models,
 *    customProvider.overrides) keep their keys — those are tool ids / record
 *    kind ids / role names / model ids, never secret names.
 *
 * auth.json (API keys) is NEVER part of settings; API keys travel only through
 * the end-to-end encrypted `account.secrets` vault.
 */

export const SYNCED_SETTINGS_SECTIONS = [
	"version",
	"general",
	"dictation",
	"claudeCode",
	"antigravity",
	"agent",
	"models",
	"customProvider",
	"appearance",
	"graph",
	"records",
	"compaction",
] as const;

const SYNCED_SECTION_SET: ReadonlySet<string> = new Set(SYNCED_SETTINGS_SECTIONS);

/** Fields kept on this device only (never uploaded, re-injected on apply). */
export const DEVICE_LOCAL_SETTING_PATHS = [
	["customProvider", "credentialBindingId"],
	["agent", "fileAccess"],
	["agent", "prompts"],
] as const;

const DEVICE_LOCAL_BY_PARENT: Record<string, ReadonlySet<string>> = {
	customProvider: new Set(["credentialBindingId"]),
	agent: new Set(["fileAccess", "prompts"]),
};

/** Maps whose KEYS are identifiers (tool ids, record kind ids, role names,
 *  model ids) and therefore must not be judged by the sensitive-name filter. */
const IDENTIFIER_KEY_MAPS: ReadonlySet<string> = new Set([
	"agent.tools",
	"agent.models",
	"records",
	"customProvider.overrides",
]);

const SENSITIVE_KEY = /(?:api[_-]?key|apikey|secret|token|password|passwd|credential|oauth|authorization|private[_-]?key|privatekey|cookie|session)/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function scrub(value: unknown, path: string): unknown {
	if (Array.isArray(value)) return value.map((item, index) => scrub(item, `${path}[${index}]`));
	if (!isPlainObject(value)) return value;
	const identifierMap = IDENTIFIER_KEY_MAPS.has(path);
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(value)) {
		// `path` is the CURRENT object's path: device-local fields are keyed by
		// their parent section (e.g. agent.fileAccess → path "agent").
		if (DEVICE_LOCAL_BY_PARENT[path]?.has(key)) continue;
		if (!identifierMap && SENSITIVE_KEY.test(key)) continue;
		if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
		out[key] = scrub(value[key], path ? `${path}.${key}` : key);
	}
	return out;
}

/** Filter a raw settings record down to the syncable payload. Returns null for
 * anything that is not a plain object. Device-local fields and sensitive /
 * unknown keys are removed; everything else is preserved. */
export function sanitizeSettingsForSync(raw: unknown): Record<string, unknown> | null {
	if (!isPlainObject(raw)) return null;
	const out: Record<string, unknown> = {};
	for (const section of SYNCED_SETTINGS_SECTIONS) {
		if (!(section in raw)) continue;
		const value = scrub(raw[section], section);
		if (value !== undefined) out[section] = value;
	}
	// Top-level version must be a finite number; drop it otherwise (the
	// sanitizer in core rewrites invalid versions anyway).
	if (typeof out.version !== "number") delete out.version;
	return out;
}

function deviceField(local: Record<string, unknown>, section: string, field: string): unknown {
	const parent = local[section];
	if (!isPlainObject(parent) || !(field in parent)) return undefined;
	return parent[field];
}

/** Local settings keys outside the synced sections, plus the device-local
 *  fields, that an apply must keep from the local record. */
export function localOnlySettings(raw: unknown): Record<string, unknown> {
	if (!isPlainObject(raw)) return {};
	const extra: Record<string, unknown> = {};
	for (const section of Object.keys(raw)) {
		if (!SYNCED_SECTION_SET.has(section)) extra[section] = raw[section];
	}
	for (const [section, field] of DEVICE_LOCAL_SETTING_PATHS) {
		const value = deviceField(raw, section, field);
		if (value === undefined) continue;
		const target = isPlainObject(extra[section]) ? { ...(extra[section] as Record<string, unknown>) } : {};
		target[field] = value;
		extra[section] = target;
	}
	return extra;
}

/**
 * Build the local settings record to persist after applying a remote payload:
 * remote (already filtered) known sections win; local unknown sections and
 * device-local fields are preserved. Returns null if the remote payload is
 * unusable.
 */
export function mergeAppliedSettings(remotePayload: unknown, localRaw: unknown): Record<string, unknown> | null {
	const remote = sanitizeSettingsForSync(remotePayload);
	if (!remote) return null;
	const local = isPlainObject(localRaw) ? localRaw : {};
	const result: Record<string, unknown> = {};
	// Unknown local top-level sections survive (never uploaded).
	for (const section of Object.keys(local)) {
		if (!SYNCED_SECTION_SET.has(section)) result[section] = local[section];
	}
	for (const [section, value] of Object.entries(remote)) result[section] = value;
	// Device-local fields survive.
	for (const [section, field] of DEVICE_LOCAL_SETTING_PATHS) {
		const value = deviceField(local, section, field);
		if (value === undefined) continue;
		const target = isPlainObject(result[section]) ? { ...(result[section] as Record<string, unknown>) } : {};
		target[field] = value;
		result[section] = target;
	}
	return result;
}
