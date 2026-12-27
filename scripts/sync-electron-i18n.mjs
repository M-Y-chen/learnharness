#!/usr/bin/env node
/**
 * Generate electron/i18n-zh.json from lib/i18n/zh-CN/electron.json.
 * The Electron main process is plain CJS and cannot read the TypeScript
 * catalog, so it gets a generated copy under electron/ (bundled into asar).
 * Run: node scripts/sync-electron-i18n.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const source = path.join(root, "lib", "i18n", "zh-CN", "electron.json");
const target = path.join(root, "electron", "i18n-zh.json");

export function syncElectronI18n() {
	const data = JSON.parse(fs.readFileSync(source, "utf8"));
	const sorted = Object.fromEntries(Object.entries(data).sort(([a], [b]) => a.localeCompare(b)));
	const body = JSON.stringify(sorted, null, 2) + "\n";
	fs.writeFileSync(target, body, "utf8");
	return Object.keys(sorted).length;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const count = syncElectronI18n();
	console.log(`electron/i18n-zh.json synced (${count} entries)`);
}
