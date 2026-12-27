'use strict';
// Localized copy for the built-in Flashcards plugin (Node backend bundle).
// English source text is the key; the host passes `ctx.t` and older hosts or
// tests without it fall back to the interpolated English source.
const PLACEHOLDER = /\{([A-Za-z0-9_]+)\}/g;

function interpolate(template, params) {
  if (!params) return template;
  return String(template).replace(PLACEHOLDER, (match, name) => Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
}

const english = (key, params) => interpolate(key, params);

function translator(host) {
  const t = host && host.t;
  return typeof t === 'function' ? (key, params) => t(key, params) : english;
}

module.exports = { interpolate, english, translator };
