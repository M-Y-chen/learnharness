"use client";

/**
 * Review month calendar (SPEC §6.1): month navigation, Today, selected day,
 * per-day due counts (today additionally carries overdue items), red overdue
 * days and completed check marks (history grouped by local day).
 * Monday-first; every cell is a real button with an aria-label + aria-pressed.
 */
import { useMemo, useState } from "react";
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { buildReviewCalendar, type ReviewItem } from "@/src/core";
import { useLocale, useT } from "@/lib/i18n/react.tsx";
import { buildMonthGrid, formatLongDate, monthLabel, monthOfDay, parseDayKey, shiftMonth, weekdayLabels } from "./calendar-grid";

export function ReviewCalendar({
	items,
	today,
	selected,
	onSelect,
}: {
	items: readonly ReviewItem[];
	today: string;
	selected: string;
	onSelect: (day: string) => void;
}) {
	const t = useT();
	const locale = useLocale();
	const calendar = useMemo(() => buildReviewCalendar(items, today), [items, today]);
	const [view, setView] = useState<{ year: number; monthIndex: number }>(() => monthOfDay(selected || today));
	const cells = useMemo(() => buildMonthGrid(view.year, view.monthIndex), [view]);
	const weekdays = useMemo(() => weekdayLabels(locale), [locale]);

	const goToday = () => {
		const parsed = parseDayKey(today);
		if (parsed) setView({ year: parsed.year, monthIndex: parsed.monthIndex });
		onSelect(today);
	};

	return (
		<section className="rounded-xl border border-border/80 bg-card p-3 shadow-sm" aria-label={t("Review calendar")} data-testid="review-calendar">
			<div className="mb-2 flex items-center justify-between gap-2">
				<div className="flex items-center gap-1">
					<button
						type="button"
						data-testid="review-calendar-prev"
						aria-label={t("Previous month")}
						onClick={() => setView((current) => shiftMonth(current.year, current.monthIndex, -1))}
						className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						<ChevronLeftIcon aria-hidden="true" className="size-4" />
					</button>
					<button
						type="button"
						data-testid="review-calendar-next"
						aria-label={t("Next month")}
						onClick={() => setView((current) => shiftMonth(current.year, current.monthIndex, 1))}
						className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						<ChevronRightIcon aria-hidden="true" className="size-4" />
					</button>
					<h2 data-testid="review-calendar-month" className="ml-1 min-w-0 truncate font-ui text-sm font-medium tabular-nums">
						{monthLabel(view.year, view.monthIndex, locale)}
					</h2>
				</div>
				<button
					type="button"
					data-testid="review-calendar-today"
					onClick={goToday}
					className="rounded-md border border-border px-2 py-1 font-ui text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
				>
					{t("Today")}
				</button>
			</div>
			<div className="grid grid-cols-7 gap-1" aria-hidden="true">
				{weekdays.map((label) => (
					<span key={label} className="py-0.5 text-center font-ui text-[10px] uppercase tracking-wide text-muted-foreground/80">
						{label}
					</span>
				))}
			</div>
			<div className="mt-1 grid grid-cols-7 gap-1">
				{cells.map((cell) => {
					const entry = calendar[cell.day];
					const planned = entry?.planned.length ?? 0;
					const overdueToday = cell.day === today ? entry?.overdue.length ?? 0 : 0;
					const due = planned + overdueToday;
					const completed = entry?.completed.length ?? 0;
					const isToday = cell.day === today;
					const isSelected = cell.day === selected;
					const isOverdue = cell.day < today && planned > 0;
					const fullDate = formatLongDate(cell.day, locale);
					return (
						<button
							key={cell.day}
							type="button"
							data-testid={`review-day-${cell.day}`}
							data-date={cell.day}
							data-due={due}
							data-completed={completed}
							data-overdue={isOverdue ? "true" : undefined}
							data-today={isToday ? "true" : undefined}
							aria-pressed={isSelected}
							aria-label={t("{date}: {due} due, {completed} completed", { date: fullDate, due, completed })}
							onClick={() => onSelect(cell.day)}
							className={
								"relative flex min-h-11 min-w-0 flex-col items-center justify-center gap-0.5 rounded-md border px-0.5 py-1 font-ui transition-colors sm:min-h-13 " +
								(isSelected
									? "border-primary bg-primary text-primary-foreground"
									: isToday
										? "border-primary/60 bg-primary/5 text-foreground hover:bg-primary/10"
										: "border-transparent text-foreground hover:border-border hover:bg-accent") +
								(cell.inMonth ? "" : " opacity-40")
							}
						>
							<span className="flex items-center gap-0.5 text-xs tabular-nums leading-none">
								{cell.dayOfMonth}
								{isToday && !isSelected && <span aria-hidden="true" className="size-1 rounded-full bg-primary" />}
							</span>
							<span className="flex min-h-3 items-center justify-center gap-0.5 text-[10px] leading-none tabular-nums">
								{due > 0 && (
									<span
										data-testid={`review-day-due-${cell.day}`}
										className={
											"rounded-sm px-1 font-semibold " +
											(isSelected
												? "bg-primary-foreground/20 text-primary-foreground"
												: isOverdue || isToday
													? "bg-error/15 text-error"
													: "bg-primary/10 text-primary")
										}
									>
										{due}
									</span>
								)}
								{completed > 0 && (
									<span
										data-testid={`review-day-completed-${cell.day}`}
										className={"inline-flex items-center gap-0.5 " + (isSelected ? "text-primary-foreground" : "text-primary")}
										aria-hidden="true"
									>
										<CheckIcon className="size-2.5" />
										{completed > 1 ? completed : ""}
									</span>
								)}
							</span>
						</button>
					);
				})}
			</div>
			<div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/60 pt-2 font-ui text-[10px] text-muted-foreground">
				<span className="inline-flex items-center gap-1">
					<span aria-hidden="true" className="size-1.5 rounded-full bg-primary" />
					{t("Scheduled")}
				</span>
				<span className="inline-flex items-center gap-1">
					<span aria-hidden="true" className="size-1.5 rounded-full bg-error" />
					{t("Overdue")}
				</span>
				<span className="inline-flex items-center gap-1">
					<CheckIcon aria-hidden="true" className="size-2.5 text-primary" />
					{t("Completed")}
				</span>
			</div>
		</section>
	);
}
