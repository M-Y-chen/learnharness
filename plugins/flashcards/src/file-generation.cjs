'use strict';
const { createHash } = require('node:crypto');

const { fileInstructions: instructions, filePromptFor: promptFor } = require('./generation-prompts.cjs');
const { english } = require('./i18n.cjs');
const textSchema = { type: 'string', minLength: 1, pattern: '\\S' };
const resultSchema = {
  type: 'object', additionalProperties: false, required: ['facts'], properties: {
    facts: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['name', 'statement', 'cards'], properties: {
        name: textSchema, statement: textSchema,
        cards: { type: 'array', minItems: 1, items: {
          type: 'object', additionalProperties: false, required: ['question', 'answer'],
          properties: { question: textSchema, answer: textSchema },
        } },
      },
    } },
  },
};
const fail = message => { throw new Error(message); };
function nonblank(value, label, t = english) {
  if (typeof value !== 'string' || !value.trim()) fail(t('{label} must not be blank.', { label }));
}
function object(value, keys, label, t = english) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(t('{label} must be an object.', { label }));
  if (Object.keys(value).some(key => !keys.includes(key))) fail(t('{label} has unsupported fields.', { label }));
  if (keys.some(key => !Object.hasOwn(value, key))) fail(t('{label} is missing required fields.', { label }));
}
function validateResult(result, _context, t = english) {
  object(result, ['facts'], t('Result'), t);
  if (!Array.isArray(result.facts)) fail(t('Return a facts array.'));
  const statements = new Set(), questions = new Set();
  for (const fact of result.facts) {
    object(fact, ['name', 'statement', 'cards'], t('Fact'), t);
    nonblank(fact.name, t('Fact name'), t); nonblank(fact.statement, t('Fact statement'), t);
    const statement = fact.statement.trim();
    if (statements.has(statement)) fail(t('Duplicate fact statement; return each distinct fact only once.'));
    statements.add(statement);
    if (!Array.isArray(fact.cards) || !fact.cards.length) fail(t('Each fact needs at least one card.'));
    for (const card of fact.cards) {
      object(card, ['question', 'answer'], t('Card'), t);
      nonblank(card.question, t('Question'), t); nonblank(card.answer, t('Answer'), t);
      const question = card.question.trim();
      if (questions.has(question)) fail(t('Duplicate question; propose a distinct useful cue.'));
      questions.add(question);
    }
  }
}
const high = code => code >= 0xd800 && code <= 0xdbff;
const low = code => code >= 0xdc00 && code <= 0xdfff;
function validUnicode(text) {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (high(code)) { if (!low(text.charCodeAt(++index))) return false; }
    else if (low(code)) return false;
  }
  return true;
}
function validateFileInput(input, t = english) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(t('File input must be an object.'));
  const { name, markdown } = input;
  nonblank(name, t('File name'), t);
  if (/\p{Cc}/u.test(name)) fail(t('File name must not contain control characters.'));
  if (typeof markdown !== 'string' || !markdown.trim()) fail(t('Source Markdown must not be empty.'));
  if (!validUnicode(markdown)) fail(t('Source Markdown must contain valid Unicode, without unpaired surrogates.'));
  if (Buffer.byteLength(markdown, 'utf8') > 2 * 1024 * 1024) fail(t('Source Markdown exceeds the 2 MiB UTF-8 limit.'));
  const fingerprint = createHash('sha256').update(JSON.stringify([name, markdown]), 'utf8').digest('hex');
  return { name, markdown, fingerprint };
}
const estimate = prompt => Math.ceil(Buffer.byteLength(instructions + JSON.stringify(resultSchema) + prompt, 'utf8') / 3) + 256;
function prepareFileChunks(options, t = english) {
  const { name, markdown } = validateFileInput(options, t);
  const { chunkBudget, ranges } = options;
  if (!Number.isSafeInteger(chunkBudget) || chunkBudget < 1) fail(t('Input budget must be a positive safe whole number.'));
  const boundary = offset => !(offset > 0 && offset < markdown.length && high(markdown.charCodeAt(offset - 1)) && low(markdown.charCodeAt(offset)));
  if (ranges !== undefined && !Array.isArray(ranges)) fail(t('Source ranges must be an array.'));
  const spans = ranges === undefined ? [{ start: 0, end: markdown.length }] : ranges.map(range => {
    if (!range || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end <= range.start || range.end > markdown.length || !boundary(range.start) || !boundary(range.end)) fail(t('Each source range must have valid, nonempty UTF-16 offsets at Unicode code-point boundaries.'));
    return { start: range.start, end: range.end };
  });
  const ordered = [...spans].sort((a, b) => a.start - b.start);
  if (ordered.some((span, index) => index && span.start < ordered[index - 1].end)) fail(t('Source ranges must not overlap.'));
  const plan = (start, end) => {
    const input = { name, markdown: markdown.slice(start, end) }, prompt = promptFor(input);
    return { start, end, input, prompt, tokens: estimate(prompt) };
  };
  // Match core extraction's source-only chars/4 budget. Filename, JSON
  // escaping, instructions and schema remain in the full-request estimate.
  const characterAllowance = chunkBudget * 4;
  const chunks = [];
  for (const span of spans) {
    let start = span.start;
    while (start < span.end) {
      let end = Math.min(span.end, start + characterAllowance);
      if (!boundary(end)) end--;
      if (end < span.end) {
        const prefix = markdown.slice(start, end);
        let paragraphEnd = -1;
        for (const match of prefix.matchAll(/\r?\n[ \t]*\r?\n/g)) paragraphEnd = match.index + match[0].length;
        const newlineEnd = Math.max(prefix.lastIndexOf('\n'), prefix.lastIndexOf('\r')) + 1;
        const preferred = paragraphEnd > 0 ? paragraphEnd : newlineEnd;
        if (preferred > 0) end = start + preferred;
      }
      chunks.push(plan(start, end)); start = end;
    }
  }
  return chunks;
}

module.exports = { instructions, resultSchema, validateResult, validateFileInput, prepareFileChunks };
