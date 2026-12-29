/**
 * Thin client for the desktop review API (SPEC §6.1). Every review UI
 * operation funnels through here, so the response shapes are pinned in one
 * place. The exact contract is owned by desktop-core (`app/api/review/**`).
 */
import type {
	FsrsCard,
	ReviewDifficulty,
	ReviewItem,
	ReviewRating,
	ReviewSessionMapping,
	ReviewSettings,
	ReviewSource,
	StudyConfig,
	StudyOverrides,
} from "@/src/core";

export interface ReviewCounts {
	due: number;
	overdue: number;
	total: number;
	suspended: number;
	new: number;
	unenrolled: number;
}

/** A source as the state route returns it: ReviewSource + enrollment bit. */
export type ReviewStateSource = ReviewSource & { enrolled?: boolean };

export interface ReviewStateResponse {
	today: string;
	now?: string;
	items: ReviewItem[];
	settings: ReviewSettings;
	sources: ReviewStateSource[];
	sessions: Record<string, ReviewSessionMapping>;
	counts: ReviewCounts;
	reconcileInitialized?: boolean;
	changed?: boolean;
	corruptRecovered?: boolean;
}

export interface ReviewSettingsResponse {
	settings: ReviewSettings;
	settingsSavedAt?: number;
	today?: string;
}

export interface ReviewItemResponse {
	item: ReviewItem;
	today?: string;
}

export interface ReviewItemPatch {
	suspended?: boolean;
	snoozeMinutes?: number;
	remindTomorrow?: true;
	snoozeUntil?: string | null;
}

export interface ReviewRateResponse {
	item: ReviewItem;
	preview?: Record<ReviewRating, FsrsCard>;
	previewDates?: Record<ReviewRating, string>;
	session?: ReviewSessionMapping | null;
	today?: string;
}

export interface ReviewSessionInfo {
	today?: string;
	chatId?: string;
	session: ReviewSessionMapping | null;
	item: ReviewItem | null;
	title: string | null;
	study: StudyConfig | null;
	targetCount: number | null;
	difficulty: ReviewDifficulty | null;
	completedAt: string | null;
	nextDueDay: string | null;
	previewDates: Record<ReviewRating, string> | null;
	answers: { answered: number; correct: number; unknown?: number };
	suggestion: ReviewRating | null;
}

export interface CreateReviewSessionResponse {
	chatId: string;
	itemId?: string;
	targetCount?: number;
	difficulty?: ReviewDifficulty;
	reused?: boolean;
	initialPrompt?: string | null;
	study?: StudyConfig;
	completedAt?: string | null;
	title?: string;
}

export interface CreateReviewSessionInput {
	itemId: string;
	studyOverrides?: Pick<StudyOverrides, "perPointCount" | "difficulty">;
}

export class ReviewApiError extends Error {
	readonly status: number;
	readonly code?: string;
	constructor(message: string, status: number, code?: string) {
		super(message);
		this.name = "ReviewApiError";
		this.status = status;
		this.code = code;
	}
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
	const response = await fetch(url, {
		cache: "no-store",
		...init,
		headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...(init?.headers ?? {}) },
	});
	let payload: unknown = null;
	try {
		payload = await response.json();
	} catch {
		/* non-JSON error bodies are reported by status below */
	}
	if (!response.ok) {
		const body = payload && typeof payload === "object" ? (payload as { error?: unknown; code?: unknown }) : null;
		throw new ReviewApiError(
			typeof body?.error === "string" && body.error ? body.error : `Request failed (${response.status})`,
			response.status,
			typeof body?.code === "string" ? body.code : undefined,
		);
	}
	return payload as T;
}

export function fetchReviewState(): Promise<ReviewStateResponse> {
	return request<ReviewStateResponse>("/api/review/state");
}

export async function saveReviewSettings(settings: ReviewSettings): Promise<ReviewSettings> {
	const response = await request<ReviewSettingsResponse>("/api/review/settings", {
		method: "PUT",
		body: JSON.stringify({ settings }),
	});
	if (!response || typeof response !== "object" || !response.settings) {
		throw new ReviewApiError("Settings could not be saved.", 500);
	}
	return response.settings;
}

export function addReviewItem(input: { itemId: string } | { sourceId: string; origin: "desktop" }): Promise<ReviewItemResponse> {
	return request<ReviewItemResponse>("/api/review/items", { method: "POST", body: JSON.stringify(input) });
}

export function patchReviewItem(itemId: string, patch: ReviewItemPatch): Promise<ReviewItemResponse> {
	return request<ReviewItemResponse>(`/api/review/items/${encodeURIComponent(itemId)}`, {
		method: "PATCH",
		body: JSON.stringify(patch),
	});
}

export function removeReviewItem(itemId: string): Promise<{ ok: true; id: string }> {
	return request<{ ok: true; id: string }>(`/api/review/items/${encodeURIComponent(itemId)}`, { method: "DELETE" });
}

export function rateReviewItem(
	itemId: string,
	input: { rating: ReviewRating; questionCount: number; correctCount: number; sessionId?: string },
): Promise<ReviewRateResponse> {
	return request<ReviewRateResponse>(`/api/review/items/${encodeURIComponent(itemId)}/rate`, {
		method: "POST",
		body: JSON.stringify(input),
	});
}

export function createReviewSession(input: CreateReviewSessionInput): Promise<CreateReviewSessionResponse> {
	return request<CreateReviewSessionResponse>("/api/review/sessions", { method: "POST", body: JSON.stringify(input) });
}

export function fetchReviewSession(chatId: string): Promise<ReviewSessionInfo> {
	return request<ReviewSessionInfo>(`/api/review/sessions?chatId=${encodeURIComponent(chatId)}`);
}

/** UI-safe error text: server messages may already be localized; prefer the
 * generic localized fallback unless the server supplied a non-technical line. */
export function reviewErrorMessage(error: unknown): string {
	if (error instanceof ReviewApiError) return error.message;
	if (error instanceof Error && error.message) return error.message;
	return "Request failed";
}

export function isAlreadyRated(error: unknown): boolean {
	return error instanceof ReviewApiError && (error.status === 409 || error.code === "already_rated");
}
