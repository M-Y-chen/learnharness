/**
 * Route-level localization (task-9, localized fork): with a saved zh-CN UI
 * language, API routes answer user-visible errors in Simplified Chinese while
 * English mode keeps the upstream wording. Isolated state before imports.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-i18n-routes-"));
process.env.HOME = path.join(directory, "home");
process.env.LH_DATA_DIR = path.join(directory, "data");
process.env.LH_AUTH_FILE = path.join(directory, "auth.json");
process.env.LH_IGNORE_ENV_KEYS = "1";
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.LH_DATA_DIR, { recursive: true });
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
const settingsFile = path.join(process.env.LH_DATA_DIR, "settings.json");
fs.writeFileSync(settingsFile, JSON.stringify({ version: 1, general: { language: "en" } }));

const { PUT: putSection } = await import("../app/api/settings/[section]/route.ts");
const { PUT: putKey } = await import("../app/api/keys/[id]/route.ts");
const { POST: postTheme } = await import("../app/api/themes/route.ts");
const { GET: getJobs } = await import("../app/api/jobs/route.ts");
const { POST: postChats } = await import("../app/api/chats/route.ts");
after(() => fs.rmSync(directory, { recursive: true, force: true }));

function setLanguage(language: "en" | "zh-CN") {
	fs.writeFileSync(settingsFile, JSON.stringify({ version: 1, general: { language } }));
}

async function putSectionBody(section: string, body: unknown) {
	const response = await putSection(new Request(`http://localhost/api/settings/${section}`, {
		method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
	}), { params: Promise.resolve({ section }) });
	return { status: response.status, body: await response.json() as { error?: string } };
}

describe("API routes localize user-visible errors from the saved UI language", () => {
	it("settings section validation in English vs Chinese", async () => {
		setLanguage("en");
		let result = await putSectionBody("agent", { models: { bogus: {} } });
		assert.equal(result.status, 400);
		assert.match(result.body.error ?? "", /^unknown role "bogus"/);
		setLanguage("zh-CN");
		result = await putSectionBody("agent", { models: { bogus: {} } });
		assert.equal(result.status, 400);
		assert.match(result.body.error ?? "", /^未知角色 “bogus”/);
		result = await putSectionBody("no-such-section", {});
		assert.equal(result.status, 404);
		assert.match(result.body.error ?? "", /^未知的设置分区 “no-such-section”/);
	});

	it("key storage and shape errors", async () => {
		setLanguage("zh-CN");
		const shape = await putKey(new Request("http://localhost/api/keys/TAVILY_API_KEY", {
			method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: "bad" }),
		}), { params: Promise.resolve({ id: "TAVILY_API_KEY" }) });
		assert.equal(shape.status, 400);
		assert.match(((await shape.json()) as { error?: string }).error ?? "", /^TAVILY_API_KEY 必须以 "tvly-" 开头/);

		const malformed = await putKey(new Request("http://localhost/api/keys/OPENAI_API_KEY", {
			method: "PUT", headers: { "content-type": "application/json" }, body: "not json",
		}), { params: Promise.resolve({ id: "OPENAI_API_KEY" }) });
		assert.equal(malformed.status, 400);
		assert.equal(((await malformed.json()) as { error?: string }).error, "请求体必须是 JSON");

		const unknown = await putKey(new Request("http://localhost/api/keys/NOPE", {
			method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: "x" }),
		}), { params: Promise.resolve({ id: "NOPE" }) });
		assert.equal(unknown.status, 404);
		assert.equal(((await unknown.json()) as { error?: string }).error, "未知密钥 “NOPE”");
	});

	it("theme, jobs and chat creation errors", async () => {
		setLanguage("zh-CN");
		const theme = await postTheme(new Request("http://localhost/api/themes", { method: "POST", body: "not json" }));
		assert.equal(theme.status, 400);
		assert.equal(((await theme.json()) as { error?: string }).error, "请求体必须是 JSON");

		const jobs = await getJobs(new Request("http://localhost/api/jobs"));
		assert.equal(jobs.status, 400);
		assert.equal(((await jobs.json()) as { error?: string }).error, "必须提供 chatId 查询参数");

		const chat = await postChats(new Request("http://localhost/api/chats", {
			method: "POST", headers: { "content-type": "application/json" }, body: "null",
		}));
		assert.equal(chat.status, 400);
		assert.equal(((await chat.json()) as { error?: string }).error, "JSON 请求体无效");
	});

	it("English mode keeps upstream wording", async () => {
		setLanguage("en");
		const jobs = await getJobs(new Request("http://localhost/api/jobs"));
		assert.equal(((await jobs.json()) as { error?: string }).error, "chatId query parameter is required");
		const theme = await postTheme(new Request("http://localhost/api/themes", { method: "POST", body: "not json" }));
		assert.equal(((await theme.json()) as { error?: string }).error, "body must be JSON");
	});
});
