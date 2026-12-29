/**
 * Merged Simplified Chinese catalog. Domain files are owned by disjoint
 * translation groups so work can proceed without merge conflicts; duplicate
 * English keys are allowed only when they carry the same translation
 * (scripts/check-i18n.mjs flags conflicts).
 */
import app from "./app.json";
import account from "./account.json";
import chat from "./chat.json";
import common from "./common.json";
import electron from "./electron.json";
import graph from "./graph.json";
import plugins from "./plugins.json";
import question from "./question.json";
import review from "./review.json";
import server from "./server.json";
import settings from "./settings.json";
import transcript from "./transcript.json";
import ui from "./ui.json";
import voice from "./voice.json";

const catalog: Record<string, string> = {
	...common,
	...app,
	...account,
	...chat,
	...settings,
	...graph,
	...plugins,
	...question,
	...review,
	...server,
	...transcript,
	...electron,
	...ui,
	...voice,
};

export default catalog;
