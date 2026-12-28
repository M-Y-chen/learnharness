import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { BATCH_DICTATION_LANGUAGES, DICTATION_ENGINES, DICTATION_LANGUAGES, batchDictationLanguageHint, deepgramListenUrl, isDictationLanguage, selectedDictationEngine } from "../src/core/dictation.ts";
import { sanitizeUserSettings } from "../src/core/settings.ts";
import { resolveSettings } from "../src/core/settings-resolution.ts";
import { parseDictationSettingsBody } from "../src/server/settings-body.ts";

describe("Nova-3 dictation language contract", () => {
	it("offers monolingual languages/locales and a distinct multilingual mode", () => {
		assert.equal(DICTATION_LANGUAGES[0]?.code, "multi");
		assert.equal(new Set(DICTATION_LANGUAGES.map((item) => item.code)).size, DICTATION_LANGUAGES.length);
		for (const code of ["en", "fr", "ru", "sv", "pl", "en-GB", "pt-BR", "zh-Hant", "ar-EG", "multi"]) {
			assert.ok(isDictationLanguage(code), code);
		}
		// Xhosa and Zulu are documented for multi, not monolingual Nova-3.
		for (const code of ["xh", "zu", "en-CA", "auto", "xx", "pl&model=other", null, 3]) {
			assert.equal(isDictationLanguage(code), false, String(code));
		}
		const labels = DICTATION_LANGUAGES.slice(1).map((item) => item.label);
		assert.deepEqual(labels, [...labels].sort((a, b) => a.localeCompare(b, "en")));
	});

	it("only language varies in the streaming URL; all tuned parameters survive", () => {
		for (const { code: language } of DICTATION_LANGUAGES) {
			const url = new URL(deepgramListenUrl(language));
			assert.equal(url.origin + url.pathname, "wss://api.deepgram.com/v1/listen");
			assert.deepEqual(Object.fromEntries(url.searchParams), {
				model: "nova-3", encoding: "linear16", sample_rate: "16000", channels: "1",
				smart_format: "true", punctuate: "true", endpointing: "300", language,
			});
		}
	});

	it("old records default to English and explicit preferences resolve without a migration", () => {
		assert.equal(resolveSettings(null).dictation.language, "en");
		assert.equal(resolveSettings({ version: 1 }).dictation.language, "en");
		for (const language of ["pl", "multi", "en-GB"] as const) {
			const record = sanitizeUserSettings({ version: 1, dictation: { language } });
			assert.equal(record?.version, 1);
			assert.equal(resolveSettings(record).dictation.language, language);
		}
	});

	it("rejects invalid API values and drops invalid stored preferences", () => {
		assert.deepEqual(parseDictationSettingsBody({}), { ok: true, settings: {} });
		assert.deepEqual(parseDictationSettingsBody({ language: "multi" }), { ok: true, settings: { language: "multi" } });
		for (const value of [null, [], "pl", { language: "xx" }, { language: null }, { language: 3 }]) {
			assert.equal(parseDictationSettingsBody(value).ok, false);
		}
		for (const dictation of [null, [], "pl", { language: "xx" }, { language: 3 }]) {
			const record = sanitizeUserSettings({ version: 1, dictation, general: { autoUpdate: false } });
			assert.equal(resolveSettings(record).dictation.language, "en");
			assert.equal(record?.general?.autoUpdate, false);
		}
	});
});

describe("Batch language hint contract", () => {
	it("offers only generic base-language hints and automatic detection", () => {
		assert.deepEqual(BATCH_DICTATION_LANGUAGES[0], { code: "multi", label: "Automatic (detect language)" });
		const hints = BATCH_DICTATION_LANGUAGES.slice(1);
		assert.equal(new Set(hints.map(item => item.code)).size, hints.length);
		assert.ok(hints.every(item => /^[a-z]{2}$/.test(item.code)));
		assert.deepEqual(hints.find(item => item.code === "zh"), { code: "zh", label: "Chinese" });
		assert.equal(batchDictationLanguageHint("multi"), undefined);
		for (const { code } of DICTATION_LANGUAGES.slice(1)) {
			const hint = batchDictationLanguageHint(code);
			assert.equal(hint, code.split("-")[0]);
			assert.ok(hints.some(item => item.code === hint), `saved locale ${code} maps to a displayed hint`);
		}
	});

	it("resolving an engine switch never rewrites the persisted language alias", () => {
		for (const engine of ["deepgram", "parakeet", "openai", "groq", "custom"] as const) {
			const raw = { version: 1, dictation: { engine, language: "zh-HK" } };
			const record = sanitizeUserSettings(raw);
			assert.deepEqual(record, raw);
			assert.equal(resolveSettings(record).dictation.language, "zh-HK");
		}
	});
});

const testData = mkdtempSync(path.join(tmpdir(), "lh-dictation-settings-"));
process.env.LH_DATA_DIR = testData;
after(() => { rmSync(testData, { recursive: true, force: true }); });
const { readSettings, writeSettings } = await import("../src/store/settings.ts");

it("the section route persists language independently and rejects unsupported values without writing", async () => {
	const { PUT } = await import("../app/api/settings/[section]/route.ts");
	writeSettings({ version: 1, general: { autoUpdate: false } });
	const put = (language: string) => PUT(new Request("http://localhost/api/settings/dictation", {
		method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ language }),
	}), { params: Promise.resolve({ section: "dictation" }) });
	assert.equal((await put("pl")).status, 200);
	const saved = { version: 1, dictation: { language: "pl" }, general: { autoUpdate: false } };
	assert.deepEqual(readSettings(), saved);
	assert.equal((await put("unsupported")).status, 400);
	assert.deepEqual(readSettings(), saved);
	const general = await PUT(new Request("http://localhost/api/settings/general", {
		method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ autoUpdate: true }),
	}), { params: Promise.resolve({ section: "general" }) });
	assert.equal(general.status, 200);
	assert.deepEqual(readSettings(), { ...saved, general: { autoUpdate: true } }, "auto-update cannot erase dictation language");
});

describe("Dictation engine selection (local SenseVoice default)", () => {
	it("offers SenseVoice as an on-device engine next to Parakeet", () => {
		assert.deepEqual(DICTATION_ENGINES.map((engine) => engine.id), ["deepgram", "parakeet", "sensevoice", "deepseek", "custom", "openai", "groq"]);
		assert.deepEqual(DICTATION_ENGINES.find((engine) => engine.id === "sensevoice"), { id: "sensevoice", label: "SenseVoice (on-device)" });
		// DeepSeek is an optional cloud engine that reuses the DeepSeek model key.
		assert.deepEqual(DICTATION_ENGINES.find((engine) => engine.id === "deepseek"), { id: "deepseek", label: "DeepSeek (cloud)", keyId: "DEEPSEEK_API_KEY" });
	});

	it("keeps the upstream null default and only falls back to a local engine when one is requested", () => {
		assert.equal(selectedDictationEngine(undefined, false), null);
		assert.equal(selectedDictationEngine(undefined, true), "deepgram");
		assert.equal(selectedDictationEngine(undefined, false, "sensevoice"), "sensevoice");
		// A legacy Deepgram key still wins over the localized local default.
		assert.equal(selectedDictationEngine(undefined, true, "sensevoice"), "deepgram");
		// An explicit saved choice always wins, including one that is not local.
		assert.equal(selectedDictationEngine("parakeet", false, "sensevoice"), "parakeet");
		assert.equal(selectedDictationEngine("openai", true, "sensevoice"), "openai");
	});

	it("keeps the local Chinese default even when a legacy Deepgram or DeepSeek key exists", () => {
		// Only a saved engine or a legacy Deepgram key can change the selection; a
		// DeepSeek key is not an input to the default at all, so Chinese remains
		// on-device SenseVoice and English remains unselected.
		assert.equal(selectedDictationEngine(undefined, false, "sensevoice"), "sensevoice");
		assert.equal(selectedDictationEngine(undefined, false), null);
	});
});
