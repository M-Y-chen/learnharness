/**
 * Review feature — RFC 5545 .ics snapshot export (§6.1).
 *
 * Pure + browser-safe: all non-suspended items (including future ones) are
 * exported as all-day VEVENTs on their local dueDay; each event carries one
 * DISPLAY VALARM at the local reminderTime measured from midnight (relative
 * TRIGGER to the all-day DTSTART). Re-export to reflect later changes — this
 * is a snapshot, not a two-way calendar sync.
 */
import { addDays, studyDay } from "../review/fsrs.ts";
import {
	coerceReviewItem,
	isDateString,
	normalizeReviewSettings,
	normalizeReminderTime,
	reminderTimeToMs,
	reviewDueDayOf,
	sortReviewItems,
	type ReviewItem,
	type ReviewSettings,
} from "./review.ts";

const encoder = new TextEncoder();

/** RFC 5545 TEXT escaping: backslash, semicolon, comma, newlines; control
 *  characters other than tab/newline are stripped. */
export function escapeIcsText(text: string): string {
	let out = "";
	for (const ch of text.replace(/\r\n?/g, "\n")) {
		const code = ch.codePointAt(0) ?? 0;
		if (ch === "\\") { out += "\\\\"; continue; }
		if (ch === ";") { out += "\\;"; continue; }
		if (ch === ",") { out += "\\,"; continue; }
		if (ch === "\n") { out += "\\n"; continue; }
		if (ch === "\t") { out += "\\t"; continue; }
		if (code < 0x20 || code === 0x7f) continue;
		out += ch;
	}
	return out;
}

/** Fold one content line to at most 75 octets per physical line (UTF-8-safe,
 *  never splitting a code point); continuation lines start with one space. */
export function foldIcsLine(line: string): string {
	const physical: string[] = [];
	let current = "";
	let currentBytes = 0;
	for (const ch of line) {
		const bytes = encoder.encode(ch).length;
		if (currentBytes + bytes > 75) {
			physical.push(current);
			current = ` ${ch}`;
			currentBytes = 1 + bytes;
		} else {
			current += ch;
			currentBytes += bytes;
		}
	}
	physical.push(current);
	return physical.join("\r\n");
}

function icsDate(day: string): string {
	return day.replace(/-/g, "");
}

function icsUtcStamp(ms: number): string {
	const date = new Date(ms);
	const pad = (value: number, size = 2) => String(value).padStart(size, "0");
	return `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

export type ReviewIcsLocale = "zh-CN" | "en" | string;

export function reviewIcsFileName(): string {
	return "review-plan.ics";
}

function eventPrefix(locale: ReviewIcsLocale): string {
	return locale === "en" ? "Review: " : "复习：";
}

/**
 * Build the .ics snapshot. `now` is a local epoch-ms timestamp (DTSTAMP is
 * emitted in UTC); `locale` only changes the human labels (zh-CN default).
 */
export function buildReviewIcs(items: readonly ReviewItem[], settings: unknown, now: number | Date = Date.now(), locale: ReviewIcsLocale = "zh-CN"): string {
	const normalized = normalizeReviewSettings(settings);
	const nowMs = now instanceof Date ? now.getTime() : now;
	const stamp = icsUtcStamp(nowMs);
	const prefix = eventPrefix(locale);
	const calendarName = locale === "en" ? "Review plan" : "复习计划";
	const lines: string[] = [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		locale === "en" ? "PRODID:-//Qingxue//Review//EN" : "PRODID:-//Qingxue//Review//ZH",
		"CALSCALE:GREGORIAN",
		"METHOD:PUBLISH",
		`X-WR-CALNAME:${escapeIcsText(calendarName)}`,
	];
	const reminderEnabled = normalized.review.reminderEnabled;
	const reminderMs = reminderTimeToMs(normalizeReminderTime(normalized.review.reminderTime));
	// Relative to the all-day event's midnight: PT{H}H{M}M0S (e.g. 20:00 → PT20H0M0S).
	const trigger = `PT${Math.floor(reminderMs / 3_600_000)}H${Math.floor((reminderMs % 3_600_000) / 60_000)}M0S`;
	const active = sortReviewItems(items.filter(item => !item.suspended).map(coerceReviewItem));
	for (const item of active) {
		let dueDay = reviewDueDayOf(item);
		if (!isDateString(dueDay)) dueDay = studyDay(item.fsrs.due);
		const summary = `${prefix}${item.title.trim() || "未命名知识点"}`;
		const description = item.content.trim() || item.title.trim();
		lines.push("BEGIN:VEVENT");
		lines.push(`UID:${item.id}@learnharness`);
		lines.push(`DTSTAMP:${stamp}`);
		lines.push(`DTSTART;VALUE=DATE:${icsDate(dueDay)}`);
		lines.push(`DTEND;VALUE=DATE:${icsDate(addDays(dueDay, 1))}`);
		lines.push(`SUMMARY:${escapeIcsText(summary)}`);
		if (description) lines.push(`DESCRIPTION:${escapeIcsText(description)}`);
		if (reminderEnabled) {
			lines.push("BEGIN:VALARM");
			lines.push("ACTION:DISPLAY");
			lines.push(`DESCRIPTION:${escapeIcsText(summary)}`);
			lines.push(`TRIGGER;RELATED=START:${trigger}`);
			lines.push("END:VALARM");
		}
		lines.push("END:VEVENT");
	}
	lines.push("END:VCALENDAR");
	return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}
