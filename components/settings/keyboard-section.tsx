"use client";
/**
 * The Keyboard section (thin settings wave): view / rebind / reset over
 * core/keyboard.ts's registry. The overrides persist in localStorage
 * (lh:keymap, overrides-only, merged over DEFAULT_BINDINGS), and in a device
 * file on desktop (saved-shortcuts.ts). Rebinding is
 * INSTANT — the dispatcher reads the map per keydown, no reload.
 *
 * Rebind flow: click Rebind → the row listens for the next keydown
 * (capture phase, preventDefault — nothing types anywhere), eventBinding
 * normalizes it, saveOverrides persists. Escape cancels. displayOnly
 * actions (a surface owns those keys — the question dock's row machine)
 * are listed for reading but never rebindable.
 *
 * Plugin actions share this editor/store. Plugin assignments protect core
 * bindings, override competing plugin defaults, and refuse user collisions.
 * Existing core-to-core rebinding behavior is unchanged.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useOptionalInteractionLayers } from "../interaction-layers";
import { isInteractionScopeEligible } from "../plugin-input-focus";
import {
	KEYBOARD_ACTIONS,
	eventBinding,
	formatBinding,
	loadOverrides,
	saveOverrides,
	type KeyAction,
	type KeymapAction,
	type KeymapOverrides,
	type KeyScope,
	type PluginShortcutCandidate,
	isPluginShortcutBinding,
	resolvePluginShortcuts,
	effectiveKeymap,
} from "@/src/core";
import type { Locale } from "@/lib/i18n/locale.ts";
import { useLocale, useT, type TranslateFunction } from "@/lib/i18n/react.tsx";
import { translateKnown } from "@/lib/i18n/translate.ts";
import { SettingsRow } from "./controls.tsx";
import { coreShortcutBindings, pluginShortcutScopeLabel, useKeymapRevision, usePluginShortcutRows } from "../plugin-shortcuts";
import { shortcutsUnsaved, watchShortcutsUnsaved } from "../saved-shortcuts";

const SCOPES: { scope: KeyScope; label: string }[] = [
	{ scope: "global", label: "Global" },
	{ scope: "right-panel", label: "Right panel" },
	{ scope: "chat", label: "Chat" },
	{ scope: "graph", label: "Graph" },
];

/** A plugin shortcut's scope text (the scope labels are known constants;
 *  session shapes and view ids stay as provided by the plugin). */
function shortcutScopeText(candidate: PluginShortcutCandidate, t: TranslateFunction, locale: Locale): string {
	return pluginShortcutScopeLabel(candidate).split(" · ").map(part => part.startsWith("Views: ")
		? t("Views: {views}", { views: part.slice("Views: ".length) })
		: translateKnown(locale, part)).join(" · ");
}

/** The conflict reason resolves the core action label, so translate both
 *  the sentence and the embedded action name. */
function shortcutReasonText(reason: string, t: TranslateFunction, locale: Locale): string {
	const corePrefix = "Conflicts with core shortcut: ";
	if (reason.startsWith(corePrefix)) return t("Conflicts with core shortcut: {action}", { action: translateKnown(locale, reason.slice(corePrefix.length)) });
	const otherPrefix = "Conflicts with ";
	if (reason.startsWith(otherPrefix)) return t("Conflicts with {action}", { action: translateKnown(locale, reason.slice(otherPrefix.length)) });
	return translateKnown(locale, reason);
}

/** The overrides map after ONE change (pure — exported for tests):
 *  binding null = reset the action to its default (key removed). */
export function nextOverrides(
	current: KeymapOverrides,
	id: KeymapAction,
	binding: string | null,
): KeymapOverrides {
	const next = { ...current };
	if (binding === null) delete next[id];
	else next[id] = binding;
	return next;
}

/** The other core action already on a key, which a second one may not take. */
function holderOf(binding: string, id: KeyAction): string | undefined {
	const overrides = loadOverrides();
	return KEYBOARD_ACTIONS.find(action => !action.displayOnly && action.id !== id && !!binding && (overrides[action.id] ?? action.binding) === binding)?.label;
}

export function KeyboardSection() {
	const t = useT();
	const locale = useLocale();
	const controller = useOptionalInteractionLayers();
	const rootRef = useRef<HTMLDivElement>(null);
	const [overrides, setOverrides] = useState<KeymapOverrides>({});
	const [rebinding, setRebinding] = useState<KeymapAction | null>(null);
	const [rebindError, setRebindError] = useState<string | null>(null);
	const [nonce, setNonce] = useState(0);
	const revision = useKeymapRevision();
	const unsaved = useSyncExternalStore(watchShortcutsUnsaved, () => shortcutsUnsaved(window), () => false);
	const { candidates, rows: pluginRows } = usePluginShortcutRows();
	const beginRebind = (id: KeymapAction) => { setRebindError(null); setRebinding(id); };

	// localStorage is read post-mount (SSR-safe); `nonce` re-reads after writes.
	useEffect(() => {
		setOverrides(loadOverrides());
	}, [nonce, revision]);

	// The capture listener — only while a rebind is armed.
	useEffect(() => {
		if (!rebinding) return;
		const onKey = (e: KeyboardEvent) => {
			if (!isInteractionScopeEligible(rootRef.current, controller)) return;
			if (e.repeat || e.isComposing || e.keyCode === 229) return;
			if (e.key === "Escape") controller?.claimEscape(e);
			e.preventDefault();
			e.stopPropagation();
			if (e.key === "Escape") {
				setRebinding(null); setRebindError(null);
				return;
			}
			// Modifier keydowns arrive one by one (⌘ down, then ⇧, then the
			// key) — each is a keydown this capture listener sees. They are
			// not bindings; keep listening for the real key.
			if (e.key === "Control" || e.key === "Meta" || e.key === "Alt" || e.key === "Shift") return;
			const binding = eventBinding(e);
			if (!binding) return;
			// Enter, Tab and Escape stay with the host. An action may be given
			// back its own default, which for thinking level is Shift+Tab.
			const own = KEYBOARD_ACTIONS.find(action => action.id === rebinding)?.binding;
			if (binding !== own && /(?:^|\+)(?:enter|tab|escape|capslock|dead|process|unidentified)$/.test(binding)) {
				setRebindError(t("That key can’t be a shortcut. Escape, Tab and Enter are reserved.")); return;
			}
			const holder = rebinding.startsWith("plugin:") ? undefined : holderOf(binding, rebinding as KeyAction);
			if (holder) { setRebindError(t("Already used by {action}", { action: translateKnown(locale, holder) })); return; }
			const next = nextOverrides(loadOverrides(), rebinding, binding);
			if (rebinding.startsWith("plugin:")) {
				if (!isPluginShortcutBinding(binding)) { setRebindError(t("That key can’t be a shortcut. Use a single key or a Mod/Alt combination.")); return; }
				const row = resolvePluginShortcuts(candidates, next, coreShortcutBindings(next)).find(row => row.id === rebinding);
				if (!row || row.status !== "active") { setRebindError(row?.reason ? shortcutReasonText(row.reason, t, locale) : t("This plugin action is no longer available.")); return; }
			}
			setRebindError(null);
			saveOverrides(next);
			setRebinding(null);
			setNonce((n) => n + 1);
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [rebinding, controller, candidates, t, locale]);

	function resetOne(id: KeyAction) {
		const holder = holderOf(KEYBOARD_ACTIONS.find(action => action.id === id)?.binding ?? "", id);
		if (holder) { setRebinding(null); setRebindError(t("Already used by {action}", { action: translateKnown(locale, holder) })); return; }
		setRebindError(null);
		saveOverrides(nextOverrides(loadOverrides(), id, null));
		setNonce((n) => n + 1);
	}

	function resetAll() {
		setRebindError(null);
		saveOverrides({});
		setNonce((n) => n + 1);
	}

	const overridden = (id: KeyAction) => overrides[id] !== undefined;

	return (
		<>
			{rebindError && <p role="alert" className="text-xs text-destructive">{rebindError}</p>}
			{SCOPES.map(({ scope, label }) => {
				const actions = KEYBOARD_ACTIONS.filter((a) => a.scope === scope);
				if (!actions.length) return null;
				return (
					<div key={scope} ref={scope === "global" ? rootRef : undefined} data-testid={`kbd-scope-${scope}`}>
						<p className="mb-1 text-xs uppercase tracking-widest text-muted-foreground/70">{translateKnown(locale, label)}</p>
						<div className="flex flex-col gap-2">
							{actions.map((def) => {
								const effective = overrides[def.id] ?? def.binding;
								// A key saved twice fires only its last action.
								const winner = def.displayOnly || !effective ? undefined : effectiveKeymap().get(effective);
								const loser = winner && winner !== def.id ? KEYBOARD_ACTIONS.find(action => action.id === winner)?.label : undefined;
								return (
									<SettingsRow
										key={def.id}
										label={translateKnown(locale, def.label)}
										hint={def.displayOnly ? t("Fixed — part of this screen") : loser ? t("Inactive: Already used by {action}", { action: translateKnown(locale, loser) }) : undefined}
										testid={`kbd-row-${def.id}`}
									>
										<span className="flex items-center gap-2">
											<kbd className="rounded-sm border border-border bg-muted px-1.5 py-0.5 font-ui text-xs">
												{rebinding === def.id ? t("Press keys…") : effective ? formatBinding(effective) : t("Unbound")}
											</kbd>
											{def.displayOnly ? null : rebinding === def.id ? (
												<button
													type="button"
													onClick={() => { setRebinding(null); setRebindError(null); }}
													className="text-xs text-muted-foreground/70 underline-offset-2 hover:text-foreground hover:underline"
												>
													{t("Cancel")}
												</button>
											) : (
												<>
													<button
														type="button"
														onClick={() => beginRebind(def.id)}
														data-testid={`kbd-rebind-${def.id}`}
														className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
													>
														{t("Rebind")}
													</button>
													{overridden(def.id) && (
														<button
															type="button"
															onClick={() => resetOne(def.id)}
															data-testid={`kbd-reset-${def.id}`}
															className="text-xs text-muted-foreground/70 underline-offset-2 hover:text-foreground hover:underline"
														>
															{t("Reset")}
														</button>
													)}
												</>
											)}
										</span>
									</SettingsRow>
								);
							})}
						</div>
					</div>
				);
			})}
			{[...new Set(pluginRows.map(row => row.pluginId))].map(pluginId => <div key={pluginId} data-testid={`kbd-plugin-${pluginId}`}>
				<p className="mb-1 text-xs uppercase tracking-widest text-muted-foreground/70">{translateKnown(locale, pluginRows.find(row => row.pluginId === pluginId)!.pluginName)}</p>
				<div className="flex flex-col gap-2">{pluginRows.filter(row => row.pluginId === pluginId).map(row => <SettingsRow key={row.id} label={row.name}
					hint={`${shortcutScopeText(row, t, locale)}${row.reason ? ` · ${t("Inactive: {reason}", { reason: shortcutReasonText(row.reason, t, locale) })}` : ""}${row.priorityOver ? ` · ${t("Takes priority over {action} while this view is focused", { action: translateKnown(locale, row.priorityOver) })}` : ""}`} testid={`kbd-row-${row.id}`}>
					<span className="flex items-center gap-2">
						<kbd className="rounded-sm border border-border bg-muted px-1.5 py-0.5 font-ui text-xs">{rebinding === row.id ? t("Press keys…") : row.binding ? formatBinding(row.binding) : t("Unbound")}</kbd>
						{rebinding === row.id ? <button type="button" onClick={() => { setRebinding(null); setRebindError(null); }} className="text-xs text-muted-foreground">{t("Cancel")}</button> : <>
							<button type="button" data-testid={`kbd-rebind-${row.id}`} onClick={() => beginRebind(row.id)} className="text-xs text-muted-foreground hover:underline">{t("Rebind")}</button>
							{row.binding && <button type="button" data-testid={`kbd-clear-${row.id}`} onClick={() => { saveOverrides(nextOverrides(loadOverrides(), row.id, "")); setNonce(n => n + 1); }} className="text-xs text-muted-foreground hover:underline">{t("Clear")}</button>}
							{overrides[row.id] !== undefined && <button type="button" data-testid={`kbd-reset-${row.id}`} onClick={() => { saveOverrides(nextOverrides(loadOverrides(), row.id, null)); setNonce(n => n + 1); }} className="text-xs text-muted-foreground hover:underline">{t("Reset")}</button>}
						</>}
					</span>
				</SettingsRow>)}</div>
			</div>)}
			<div className="mt-1 flex items-center justify-between gap-3">
				{unsaved
					? <span role="alert" data-testid="kbd-unsaved" className="text-xs text-destructive">{t("Your shortcuts can't be saved right now. Changes will be lost when you restart the app.")}</span>
					: <span className="text-xs text-muted-foreground/70">{t("Saved on this device. Only the shortcuts you changed are kept.")}</span>}
				<button
					type="button"
					onClick={resetAll}
					data-testid="kbd-reset-all"
					className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
				>
					{t("Reset all to defaults")}
				</button>
			</div>
		</>
	);
}
