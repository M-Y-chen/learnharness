#!/usr/bin/env node
/**
 * i18n coverage gate for the localized fork.
 *
 * The English source text is the translation key. This script:
 *   1. loads every domain catalog under lib/i18n/zh-CN/ and reports
 *      conflicting translations for the same key,
 *   2. finds static translation calls (`t("...")` in files that import useT /
 *      createTranslate, and `translate(locale, "...")` in files that import
 *      the i18n translate module),
 *   3. fails on dynamic keys passed to those translators (only static English
 *      strings can be extracted and translated),
 *   4. reports every key that has no Simplified Chinese translation.
 *
 * Run: node scripts/check-i18n.mjs [--verbose]
 * Exit code 0 = every extracted key is translated and no key is dynamic.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const catalogDir = path.join(root, "lib", "i18n", "zh-CN");
const verbose = process.argv.includes("--verbose");
// Optional scope filter for parallel work: --only components/chat.tsx,components/composer.tsx
const onlyFlag = process.argv.find((arg) => arg.startsWith("--only=")) ?? (process.argv.includes("--only") ? `--only=${process.argv[process.argv.indexOf("--only") + 1] ?? ""}` : undefined);
const onlyPrefixes = onlyFlag ? onlyFlag.slice("--only=".length).split(",").map((s) => s.trim().replaceAll("\\", "/")).filter(Boolean) : null;
const inScope = (location) => !onlyPrefixes || onlyPrefixes.some((prefix) => location.replaceAll("\\", "/").startsWith(prefix));

// Directories that contain user-visible UI and/or server-generated UI copy.
const scanDirs = ["components", "app", "lib", "src"];
const skipDirs = new Set(["node_modules", ".next", "dist", "tests", "data", "core-plugins", "public"]);

function walk(dir, files = []) {
	let entries;
	try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return files; }
	for (const entry of entries) {
		if (entry.isDirectory()) {
			if (skipDirs.has(entry.name) || entry.name.startsWith(".")) continue;
			walk(path.join(dir, entry.name), files);
		} else if (/\.(ts|tsx)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) {
			files.push(path.join(dir, entry.name));
		}
	}
	return files;
}

// ── 1. catalogs ────────────────────────────────────────────────────────────
const catalogs = new Map();
const merged = new Map();
const conflicts = [];
for (const name of fs.readdirSync(catalogDir).filter((f) => f.endsWith(".json")).sort()) {
	let data;
	try { data = JSON.parse(fs.readFileSync(path.join(catalogDir, name), "utf8")); }
	catch (error) { console.error(`Cannot parse ${name}: ${error.message}`); process.exitCode = 1; continue; }
	if (!data || typeof data !== "object" || Array.isArray(data)) { console.error(`${name}: expected a flat object`); process.exitCode = 1; continue; }
	catalogs.set(name, data);
	for (const [key, value] of Object.entries(data)) {
		if (typeof value !== "string" || !value.trim()) { console.error(`${name}: ${JSON.stringify(key)} must map to a nonempty string`); process.exitCode = 1; continue; }
		if (merged.has(key) && merged.get(key).value !== value) {
			conflicts.push({ key, first: merged.get(key), second: { file: name, value } });
		} else if (!merged.has(key)) {
			merged.set(key, { value, file: name });
		}
	}
}

// ── 2. extract static calls ────────────────────────────────────────────────
const callSites = new Map(); // key -> first "file:line"
const dynamic = [];
const files = scanDirs.flatMap((dir) => walk(path.join(root, dir)));

function lineOf(sf, node) {
	return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}
function isI18nImport(sf, moduleHint) {
	let found = false;
	sf.forEachChild((node) => {
		if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
			const spec = node.moduleSpecifier.text;
			if (!/i18n/.test(spec) || !spec.endsWith(moduleHint)) return;
			const clause = node.importClause;
			const names = [];
			if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) names.push(...clause.namedBindings.elements.map((e) => e.name.text));
			if (names.length) found = true;
		}
	});
	return found;
}
function hasI18nImport(importName, moduleHint) {
	return (sf) => {
		let found = false;
		sf.forEachChild((node) => {
			if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
				const spec = node.moduleSpecifier.text;
				if (!/i18n/.test(spec) || !spec.endsWith(moduleHint)) return;
				const clause = node.importClause;
				if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.some((e) => e.name.text === importName)) found = true;
			}
		});
		return found;
	};
}
const hasTImport = hasI18nImport("useT", "react.tsx");
const hasCreateTranslateImport = hasI18nImport("createTranslate", "react.tsx");
// Any import from the i18n React module (e.g. a helper importing only the
// TranslateFunction type) marks the file as translator-using, so t("...")
// calls are still checked.
function hasAnyReactImport(sf) {
	let found = false;
	sf.forEachChild((node) => {
		if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
			const spec = node.moduleSpecifier.text;
			if (/i18n/.test(spec) && spec.endsWith("react.tsx")) found = true;
		}
	});
	return found;
}
const hasTranslateImport = hasI18nImport("translate", "translate.ts");
const hasTranslateTemplateImport = hasI18nImport("translateTemplate", "translate.ts");

function record(key, file, sf, node) {
	const rel = path.relative(root, file).replaceAll("\\", "/");
	if (!callSites.has(key)) callSites.set(key, `${rel}:${lineOf(sf, node)}`);
}

for (const file of files) {
	const src = fs.readFileSync(file, "utf8");
	if (!/useT|createTranslate|translate\b/.test(src)) continue;
	const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
	const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, kind);
	const enableT = hasTImport(sf) || hasCreateTranslateImport(sf) || hasAnyReactImport(sf);
	const enableTranslate = hasTranslateImport(sf) || hasTranslateTemplateImport(sf);
	if (!enableT && !enableTranslate) continue;
	function visit(node) {
		if (ts.isCallExpression(node)) {
			const callee = node.expression;
			if (enableT && ts.isIdentifier(callee) && callee.text === "t") {
				const arg = node.arguments[0];
				if (arg && ts.isStringLiteral(arg)) record(arg.text, file, sf, arg);
				else if (arg && (ts.isNoSubstitutionTemplateLiteral(arg))) record(arg.text, file, sf, arg);
				else dynamic.push(`${path.relative(root, file)}:${lineOf(sf, node)}: t() key must be a static string`);
			}
			if (enableTranslate && ts.isIdentifier(callee) && (callee.text === "translate")) {
				// translate(locale, key, params)
				const arg = node.arguments[1];
				if (arg && ts.isStringLiteral(arg)) record(arg.text, file, sf, arg);
				else dynamic.push(`${path.relative(root, file)}:${lineOf(sf, node)}: translate() key must be a static string`);
			}
			if (enableTranslate && ts.isIdentifier(callee) && (callee.text === "translateTemplate")) {
				const arg = node.arguments[1];
				if (arg && ts.isStringLiteral(arg)) record(arg.text, file, sf, arg);
				else dynamic.push(`${path.relative(root, file)}:${lineOf(sf, node)}: translateTemplate() key must be a static string`);
			}
		}
		ts.forEachChild(node, visit);
	}
	visit(sf);
}

// ── 3. report ──────────────────────────────────────────────────────────────
const missing = [...callSites.entries()].filter(([key, where]) => !merged.has(key) && inScope(where));
const unused = [...merged.keys()].filter((key) => !callSites.has(key));
const scopedDynamic = dynamic.filter(inScope);
const scopedCalls = [...callSites.entries()].filter(([, where]) => inScope(where));
const scopedKeys = new Set(scopedCalls.map(([key]) => key));
const scopedConflicts = onlyPrefixes ? conflicts.filter((c) => scopedKeys.has(c.key)) : conflicts;

console.log(`catalog entries: ${merged.size} (${catalogs.size} domain files)`);
console.log(`static translation keys used: ${onlyPrefixes ? `${scopedCalls.length} (in scope)` : callSites.size}`);
if (scopedConflicts.length) {
	console.error(`\nConflicting translations: ${scopedConflicts.length}`);
	for (const c of scopedConflicts) console.error(`  ${JSON.stringify(c.key)}: ${c.first.file}=${JSON.stringify(c.first.value)}  vs  ${c.second.file}=${JSON.stringify(c.second.value)}`);
}
if (scopedDynamic.length) {
	console.error(`\nDynamic or unsupported translation calls: ${scopedDynamic.length}`);
	for (const d of scopedDynamic) console.error(`  ${d}`);
}
if (missing.length) {
	console.error(`\nUntranslated keys: ${missing.length}`);
	for (const [key, where] of missing.sort((a, b) => a[1].localeCompare(b[1]))) console.error(`  ${where}  ${JSON.stringify(key)}`);
}
if (verbose) {
	console.log(`\nCatalog entries with no static call site (may be used through constants/helpers): ${unused.length}`);
	for (const key of unused) console.log(`  ${JSON.stringify(key)}`);
}
// Electron main reads a generated copy of the electron domain catalog. Fail
// when the generated copy drifts from its source (run scripts/sync-electron-i18n.mjs).
let electronDrift = false;
try {
	const source = catalogs.get("electron.json") ?? {};
	const generated = JSON.parse(fs.readFileSync(path.join(root, "electron", "i18n-zh.json"), "utf8"));
	const sortedSource = Object.fromEntries(Object.entries(source).sort(([a], [b]) => a.localeCompare(b)));
	if (JSON.stringify(sortedSource) !== JSON.stringify(generated)) {
		electronDrift = true;
		console.error("\nelectron/i18n-zh.json is out of sync with lib/i18n/zh-CN/electron.json (run node scripts/sync-electron-i18n.mjs)");
	}
} catch (error) {
	electronDrift = true;
	console.error(`\nCannot verify electron/i18n-zh.json: ${error.message}`);
}
if (scopedConflicts.length || scopedDynamic.length || missing.length || electronDrift) {
	console.error(`\nFAIL: ${missing.length} missing, ${scopedConflicts.length} conflicting, ${scopedDynamic.length} dynamic${onlyPrefixes ? " (in scope)" : ""}${electronDrift ? ", electron catalog drift" : ""}.`);
	process.exitCode = 1;
} else {
	console.log("\nOK: every extracted key has a Simplified Chinese translation.");
}
