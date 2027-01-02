// Pure, browser-safe helpers for quota status aggregation, URL defaults, and reset-time formatting.

import {
	DEFAULT_ANTHROPIC_URL,
	DEFAULT_ANTIGRAVITY_ACP_URL,
	DEFAULT_GEMINI_APP2API_URL,
	DEFAULT_GEMINI_WEB2API_URL,
	DEFAULT_OPEN_DESIGN_URL,
	type OpenAiAuthMode,
	type ProviderAdapterType,
	type QuotaStatus,
	type QuotaWindow,
} from "./contract.ts";

export const PROVIDER_ADAPTERS: readonly ProviderAdapterType[] = [
	"openai",
	"anthropic",
	"radius",
	"gemini-web2api",
	"gemini-app2api",
	"antigravity-acp",
	"open-design",
	"custom-health",
];

export type AdapterLabelKey =
	| "adapterOpenAi"
	| "adapterAnthropic"
	| "adapterRadius"
	| "adapterGeminiWeb2Api"
	| "adapterGeminiApp2Api"
	| "adapterAntigravityAcp"
	| "adapterOpenDesign"
	| "adapterCustomHealth";

export const ADAPTER_LABEL_KEYS: Record<ProviderAdapterType, AdapterLabelKey> = {
	openai: "adapterOpenAi",
	anthropic: "adapterAnthropic",
	radius: "adapterRadius",
	"gemini-web2api": "adapterGeminiWeb2Api",
	"gemini-app2api": "adapterGeminiApp2Api",
	"antigravity-acp": "adapterAntigravityAcp",
	"open-design": "adapterOpenDesign",
	"custom-health": "adapterCustomHealth",
};

const STATUS_PRIORITY: Record<QuotaStatus, number> = {
	critical: 4,
	error: 3,
	warn: 2,
	ok: 1,
	unknown: 0,
};

export type ResetTimeLabels = {
	readonly now?: string;
	readonly soon: string;
	readonly minutes: (minutes: number) => string;
	readonly hours: (hours: number) => string;
	readonly hoursMinutes: (hours: number, minutes: number) => string;
	readonly days: (days: number, hours: number) => string;
};

const DEFAULT_RESET_TIME_LABELS: ResetTimeLabels = {
	now: "now",
	soon: "in <1m",
	minutes: (minutes) => `in ${minutes}m`,
	hours: (hours) => `in ${hours}h`,
	hoursMinutes: (hours, minutes) => `in ${hours}h ${minutes}m`,
	days: (days, hours) => (hours > 0 ? `in ${days}d ${hours}h` : `in ${days}d`),
};

/** Returns the default base URL for a given adapter and optional OpenAI auth mode. */
export function defaultBaseUrlFor(adapter: ProviderAdapterType, authMode?: OpenAiAuthMode): string {
	switch (adapter) {
		case "openai":
			return authMode === "api-key" || authMode === "admin-key" ? "https://api.openai.com" : "https://chatgpt.com";
		case "anthropic":
			return DEFAULT_ANTHROPIC_URL;
		case "radius":
			return "https://api.radius.dev";
		case "gemini-web2api":
			return DEFAULT_GEMINI_WEB2API_URL;
		case "gemini-app2api":
			return DEFAULT_GEMINI_APP2API_URL;
		case "antigravity-acp":
			return DEFAULT_ANTIGRAVITY_ACP_URL;
		case "open-design":
			return DEFAULT_OPEN_DESIGN_URL;
		case "custom-health":
			return "http://127.0.0.1:8083";
	}
}

/** Maps a remaining percentage (0..100) to a quota status. */
export function statusFromRemainingPct(remainingPct: number | undefined): QuotaStatus {
	if (remainingPct === undefined || !Number.isFinite(remainingPct)) return "unknown";
	if (remainingPct <= 0) return "critical";
	if (remainingPct < 20) return "warn";
	return "ok";
}

/** Aggregates multiple statuses by severity: critical > error > warn > ok > unknown. */
export function aggregateStatus(statuses: readonly QuotaStatus[]): QuotaStatus {
	let best: QuotaStatus = "unknown";
	for (const status of statuses) {
		if (STATUS_PRIORITY[status] > STATUS_PRIORITY[best]) {
			best = status;
		}
	}
	return best;
}

/** Returns the smallest finite number from a list, or undefined if none are finite. */
export function lowestNumber(values: readonly (number | undefined)[]): number | undefined {
	let lowest: number | undefined;
	for (const val of values) {
		if (val === undefined || !Number.isFinite(val)) continue;
		if (lowest === undefined || val < lowest) lowest = val;
	}
	return lowest;
}

/** Normalizes a Unix epoch timestamp in seconds or milliseconds to milliseconds. */
export function normalizeEpochMs(raw: number): number {
	return raw >= 1e12 ? raw : raw * 1000;
}

function parseFiniteNumber(raw: unknown): number | undefined {
	if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
	if (typeof raw === "string" && raw.trim().length > 0) {
		const parsed = Number(raw);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

/** Parses a Unix timestamp (seconds or ms, number or numeric string), ISO string, or fallback offset in seconds. */
export function parseTimestampIso(value: unknown, nowMs: number, fallbackSeconds?: unknown): string | undefined {
	const numeric = parseFiniteNumber(value);
	if (numeric !== undefined && numeric > 0) {
		return new Date(normalizeEpochMs(numeric)).toISOString();
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
	}
	const sec = parseFiniteNumber(fallbackSeconds);
	if (sec !== undefined && sec >= 0) {
		return new Date(nowMs + sec * 1000).toISOString();
	}
	return undefined;
}

/** Returns the earliest valid ISO `resetAt` timestamp across a set of quota windows. */
export function earliestResetAt(windows: readonly Pick<QuotaWindow, "resetAt">[]): string | undefined {
	let earliestMs: number | undefined;
	let earliestStr: string | undefined;
	for (const win of windows) {
		if (!win.resetAt) continue;
		const ms = Date.parse(win.resetAt);
		if (!Number.isFinite(ms)) continue;
		if (earliestMs === undefined || ms < earliestMs) {
			earliestMs = ms;
			earliestStr = win.resetAt;
		}
	}
	return earliestStr;
}

/** Formats an ISO timestamp as a human-friendly relative reset countdown. */
export function formatResetTime(
	iso: string | undefined,
	nowMs = Date.now(),
	labels: ResetTimeLabels = DEFAULT_RESET_TIME_LABELS,
): string {
	if (!iso) return "";
	const targetMs = Date.parse(iso);
	if (!Number.isFinite(targetMs)) return "";
	const diffSec = Math.round((targetMs - nowMs) / 1000);
	if (diffSec <= 0) return labels.now ?? labels.soon;
	if (diffSec < 60) return labels.soon;
	const totalMin = Math.floor(diffSec / 60);
	if (totalMin < 60) return labels.minutes(totalMin);
	const totalHours = Math.floor(totalMin / 60);
	const remMin = totalMin % 60;
	if (totalHours < 24) return remMin > 0 ? labels.hoursMinutes(totalHours, remMin) : labels.hours(totalHours);
	const days = Math.floor(totalHours / 24);
	const remHours = totalHours % 24;
	return labels.days(days, remHours);
}

/** Formats a byte count compactly (e.g. 0 -> "0 B", 512 -> "512 B", 14254 -> "13.9 KB", 1048576 -> "1.0 MB"). */
export function formatCompactBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes / 1024;
	let unitIndex = 0;
	while (value >= 1024 && unitIndex < units.length - 1) {
		value /= 1024;
		unitIndex++;
	}
	return `${value.toFixed(1)} ${units[unitIndex]}`;
}

/** Formats an ISO timestamp as a compact relative past time (e.g. "<1m ago", "10m ago", "2h ago", "3d ago"). */
export function formatRelativeTime(iso: string | undefined, nowMs = Date.now()): string | undefined {
	if (!iso) return undefined;
	const targetMs = Date.parse(iso);
	if (!Number.isFinite(targetMs)) return undefined;
	const diffSec = Math.max(0, Math.floor((nowMs - targetMs) / 1000));
	if (diffSec < 60) return "<1m ago";
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin}m ago`;
	const diffHours = Math.floor(diffMin / 60);
	if (diffHours < 24) return `${diffHours}h ago`;
	const diffDays = Math.floor(diffHours / 24);
	return `${diffDays}d ago`;
}
