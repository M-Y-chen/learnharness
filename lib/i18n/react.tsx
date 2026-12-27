"use client";

/**
 * React bindings for the UI locale.
 *
 * `I18nProvider` is mounted once in the root layout with the locale resolved
 * from the saved settings record. Because the provider is part of the React
 * tree, client components prerender in the same locale on the server and
 * hydrate without a flash. Components rendered outside a provider (including
 * the existing render tests) default to English, so upstream English output
 * and assertions stay unchanged.
 *
 * `useT()` returns a translator:
 *   t("Retry")                                  → "重试"
 *   t("Delete {name}?", { name })               → "删除 Foo？"
 *   t("Press {key} to send", { key: <kbd/> })   → ReactNode (inline markup)
 *
 * Keys must be static English source strings so the coverage script can find
 * them. Never build a key with a template literal.
 */
import { createContext, Fragment, useContext, useMemo, type ReactNode } from "react";
import type { Locale } from "./locale.ts";
import { translateTemplate } from "./translate.ts";

const I18nContext = createContext<Locale>("en");

export function I18nProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
	return <I18nContext.Provider value={locale}>{children}</I18nContext.Provider>;
}

/** The active UI locale. "en" outside a provider (tests, isolated renders). */
export function useLocale(): Locale {
	return useContext(I18nContext);
}

type Primitive = string | number;

export type TranslateFunction = {
	(key: string, params?: Record<string, Primitive>): string;
	(key: string, params: Record<string, ReactNode>): ReactNode;
};

function isPrimitive(value: ReactNode | Primitive): value is Primitive {
	return typeof value === "string" || typeof value === "number";
}

function interpolateRich(template: string, params: Record<string, ReactNode>): ReactNode {
	const names = Object.keys(params);
	if (names.length === 0) return template;
	// Split on all placeholders, keeping the literal text between them.
	const parts: ReactNode[] = [];
	const pattern = /\{([A-Za-z0-9_]+)\}/g;
	let last = 0;
	let match: RegExpExecArray | null;
	let index = 0;
	while ((match = pattern.exec(template))) {
		if (match.index > last) parts.push(template.slice(last, match.index));
		const name = match[1]!;
		if (Object.prototype.hasOwnProperty.call(params, name)) parts.push(params[name]);
		else parts.push(match[0]);
		last = match.index + match[0].length;
		index++;
	}
	if (last < template.length) parts.push(template.slice(last));
	if (index === 0) return template;
	return (
		<>
			{parts.map((part, i) => (
				<Fragment key={i}>{part}</Fragment>
			))}
		</>
	);
}

/** Build a translator bound to one locale (usable from components and helpers). */
export function createTranslate(locale: Locale): TranslateFunction {
	return ((key: string, params?: Record<string, ReactNode | Primitive>) => {
		const template = translateTemplate(locale, key);
		if (!params) return template;
		const values = Object.values(params);
		if (values.every(isPrimitive)) {
			return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) =>
				Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
			);
		}
		return interpolateRich(template, params as Record<string, ReactNode>);
	}) as TranslateFunction;
}

/** Translator bound to the active provider locale. */
export function useT(): TranslateFunction {
	const locale = useLocale();
	return useMemo(() => createTranslate(locale), [locale]);
}
