/**
 * Local-calendar helpers for the review month grid. Date strings are local
 * calendar days (YYYY-MM-DD), matching fsrs.dueDay. Pure, no React.
 */
import type { Locale } from "@/lib/i18n/locale.ts";

export interface CalendarCell {
	day: string;
	/** False for the leading/trailing days borrowed from adjacent months. */
	inMonth: boolean;
	dayOfMonth: number;
}

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

export function dateKey(year: number, monthIndex: number, dayOfMonth: number): string {
	return `${year}-${pad(monthIndex + 1)}-${pad(dayOfMonth)}`;
}

export function parseDayKey(day: string): { year: number; monthIndex: number; dayOfMonth: number } | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
	if (!match) return null;
	const year = Number(match[1]);
	const monthIndex = Number(match[2]) - 1;
	const dayOfMonth = Number(match[3]);
	if (monthIndex < 0 || monthIndex > 11 || dayOfMonth < 1 || dayOfMonth > 31) return null;
	const probe = new Date(year, monthIndex, dayOfMonth);
	if (probe.getFullYear() !== year || probe.getMonth() !== monthIndex || probe.getDate() !== dayOfMonth) return null;
	return { year, monthIndex, dayOfMonth };
}

/** Monday-first 6×7 grid covering the given month. */
export function buildMonthGrid(year: number, monthIndex: number): CalendarCell[] {
	const first = new Date(year, monthIndex, 1);
	const offset = (first.getDay() + 6) % 7; // Monday = 0
	const cells: CalendarCell[] = [];
	for (let index = 0; index < 42; index++) {
		const date = new Date(year, monthIndex, 1 - offset + index);
		cells.push({
			day: dateKey(date.getFullYear(), date.getMonth(), date.getDate()),
			inMonth: date.getMonth() === monthIndex && date.getFullYear() === year,
			dayOfMonth: date.getDate(),
		});
	}
	return cells;
}

export function shiftMonth(year: number, monthIndex: number, delta: number): { year: number; monthIndex: number } {
	const date = new Date(year, monthIndex + delta, 1);
	return { year: date.getFullYear(), monthIndex: date.getMonth() };
}

export function monthOfDay(day: string): { year: number; monthIndex: number } {
	const parsed = parseDayKey(day);
	const now = new Date();
	return parsed ? { year: parsed.year, monthIndex: parsed.monthIndex } : { year: now.getFullYear(), monthIndex: now.getMonth() };
}

export function monthLabel(year: number, monthIndex: number, locale: Locale): string {
	// The date is used only for its calendar fields, so pick noon to avoid
	// any DST edge at local midnight.
	return new Intl.DateTimeFormat(locale === "zh-CN" ? "zh-CN" : "en-US", { year: "numeric", month: "long" }).format(new Date(year, monthIndex, 15, 12));
}

/** Monday-first short weekday labels in the active locale. */
export function weekdayLabels(locale: Locale): string[] {
	const formatter = new Intl.DateTimeFormat(locale === "zh-CN" ? "zh-CN" : "en-US", { weekday: "short" });
	// 2024-01-01 is a Monday.
	return Array.from({ length: 7 }, (_, index) => formatter.format(new Date(2024, 0, 1 + index, 12)));
}

export function formatLongDate(day: string, locale: Locale): string {
	const parsed = parseDayKey(day);
	if (!parsed) return day;
	return new Intl.DateTimeFormat(locale === "zh-CN" ? "zh-CN" : "en-US", { year: "numeric", month: "long", day: "numeric", weekday: "short" }).format(
		new Date(parsed.year, parsed.monthIndex, parsed.dayOfMonth, 12),
	);
}

/** Whole local-calendar days from `from` to `to` (positive when `to` is later). */
export function daysBetween(from: string, to: string): number {
	const a = parseDayKey(from);
	const b = parseDayKey(to);
	if (!a || !b) return 0;
	const utcA = Date.UTC(a.year, a.monthIndex, a.dayOfMonth);
	const utcB = Date.UTC(b.year, b.monthIndex, b.dayOfMonth);
	return Math.round((utcB - utcA) / 86_400_000);
}

/** HH:MM:SS local wall-clock text for the review clock. */
export function clockText(now: Date): string {
	return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

/** "20:00" + date → local wall-clock HH:MM. */
export function formatTimeOfDay(ms: number): string {
	const date = new Date(ms);
	return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
