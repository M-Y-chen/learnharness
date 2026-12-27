"use strict";

/** Electron shows no context menu by default, so the spellchecker's
 * suggestions were unreachable. Editable fields get the suggestions and the
 * standard edit commands; other right-clicks keep no menu. Renderer menus
 * that call preventDefault() never reach the "context-menu" event. */
function contextMenuTemplate(params, webContents, options = {}) {
	if (!params.isEditable) return null;
	const t = typeof options.t === "function" ? options.t : (key) => key;
	const localizeRoles = options.localizeRoles === true;
	const roleItem = (role, enabled, label) => localizeRoles ? { role, enabled, label: t(label) } : { role, enabled };
	const template = [];
	if (params.misspelledWord) {
		const suggestions = params.dictionarySuggestions ?? [];
		for (const suggestion of suggestions) {
			template.push({ label: suggestion, click: () => webContents.replaceMisspelling(suggestion) });
		}
		if (suggestions.length === 0) template.push({ label: t("No Spelling Suggestions"), enabled: false });
	}
	const flags = params.editFlags ?? {};
	template.push(
		roleItem("cut", Boolean(flags.canCut), "Cut"),
		roleItem("copy", Boolean(flags.canCopy), "Copy"),
		roleItem("paste", Boolean(flags.canPaste), "Paste"),
		{ type: "separator" },
		roleItem("selectAll", Boolean(flags.canSelectAll), "Select All"),
	);
	return template;
}

/** `localization` is optional; without it the menu stays English (upstream). */
function attachContextMenu(win, { Menu, localization }) {
	win.webContents.on("context-menu", (_event, params) => {
		const loc = typeof localization === "function" ? localization() : { localizeRoles: false };
		const template = contextMenuTemplate(params, win.webContents, {
			t: loc.t,
			localizeRoles: loc.localizeRoles === true,
		});
		if (template) Menu.buildFromTemplate(template).popup({ window: win, frame: params.frame ?? undefined, sourceType: params.menuSourceType });
	});
}

module.exports = { contextMenuTemplate, attachContextMenu };
