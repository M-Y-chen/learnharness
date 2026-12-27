/** Localized copy for the built-in Coding questions plugin.
 *
 * The English source text is the key. The host passes `ctx.t` (optional for
 * older hosts and community loaders); when it is absent we interpolate and
 * return the English key, so upstream English and every existing test stay
 * unchanged. Only user-visible copy is routed through this helper.
 */
export type Translate = (key: string, params?: Record<string, string | number>) => string;
type Host = { t?: Translate } | undefined | null;

const PLACEHOLDER = /\{([A-Za-z0-9_]+)\}/g;

export function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER, (match, name: string) => Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
}

/** English-only translator, used as the default parameter of pure helpers. */
export const english: Translate = (key, params) => interpolate(key, params);

/** Translator bound to a host context (or English when the host has none). */
export function translator(host?: Host): Translate {
  const t = host?.t;
  return typeof t === "function" ? (key, params) => t(key, params) : english;
}
