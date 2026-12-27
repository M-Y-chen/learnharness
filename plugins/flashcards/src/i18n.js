// Localized copy for the built-in Flashcards plugin (browser bundle).
// English source text is the key; the host passes `ctx.t` and older hosts or
// tests without it fall back to the interpolated English source.
const PLACEHOLDER = /\{([A-Za-z0-9_]+)\}/g;

export function interpolate(template, params) {
  if (!params) return template;
  return String(template).replace(PLACEHOLDER, (match, name) => Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
}

export const english = (key, params) => interpolate(key, params);

export function translator(host) {
  const t = host && host.t;
  return typeof t === 'function' ? (key, params) => t(key, params) : english;
}
