// Server-only Claude / Anthropic OAuth quota adapter.
// Never import this file from web.tsx or quota-format.ts.

import {
	asNumber,
	asRecord,
	assertSafeServerUrl,
	clampPct,
	type FetchLike,
	makeSignal,
	makeSnapshot,
	readJsonSafe,
	trimTrailingSlash,
} from "./adapter-helpers.ts";
import { type LocalAnthropicAuth, readLocalAnthropicAuth } from "./anthropic-auth.ts";
import {
	DEFAULT_ANTHROPIC_URL,
	type ProviderConfig,
	type ProviderQuotaSnapshot,
	type QuotaWindow,
} from "./contract.ts";
import { earliestResetAt, lowestNumber, parseTimestampIso, statusFromRemainingPct } from "./quota-format.ts";

const ANTHROPIC_TIMEOUT_MS = 15_000;

export type FetchAnthropicOptions = {
	readonly nowMs?: number;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly readAnthropicLocalAuth?: () => Promise<LocalAnthropicAuth | undefined>;
};

const STANDARD_WINDOWS: ReadonlyArray<readonly [key: string, id: string, label: string]> = [
	["five_hour", "5h", "5h"],
	["seven_day", "weekly", "Weekly"],
	["seven_day_oauth_apps", "weekly-oauth", "Weekly (OAuth)"],
	["seven_day_opus", "weekly-opus", "Weekly (Opus)"],
	["seven_day_sonnet", "weekly-sonnet", "Weekly (Sonnet)"],
];

/** Parses Anthropic `/api/oauth/usage` payload into a normalized quota snapshot. */
export function parseAnthropicUsage(
	config: ProviderConfig,
	payload: unknown,
	nowMs = Date.now(),
): ProviderQuotaSnapshot {
	const updatedAt = new Date(nowMs).toISOString();
	const root = asRecord(payload);
	if (!root) {
		return makeSnapshot(config, updatedAt, {
			status: "unknown",
			errorMessage: "Unexpected Anthropic usage response format",
		});
	}

	const primaryWindows: QuotaWindow[] = [];
	for (const [key, id, label] of STANDARD_WINDOWS) {
		const rawWin = asRecord(root[key]);
		if (!rawWin) continue;
		const utilRaw = asNumber(rawWin.utilization);
		const resetAt = parseTimestampIso(rawWin.resets_at, nowMs);
		if (utilRaw === undefined && resetAt === undefined) continue;
		const usedPct = utilRaw !== undefined ? clampPct(utilRaw) : undefined;
		const remainingPct = usedPct !== undefined ? clampPct(100 - usedPct) : undefined;
		primaryWindows.push({
			id,
			label,
			...(usedPct !== undefined ? { usedPct } : {}),
			...(remainingPct !== undefined ? { remainingPct } : {}),
			...(resetAt !== undefined ? { resetAt } : {}),
		});
	}

	const windows: QuotaWindow[] = [...primaryWindows];

	const extra = asRecord(root.extra_usage);
	if (extra && extra.is_enabled === true) {
		const utilRaw = asNumber(extra.utilization);
		const usedCredits = asNumber(extra.used_credits);
		const monthlyLimit = asNumber(extra.monthly_limit);
		if (utilRaw !== undefined || usedCredits !== undefined || monthlyLimit !== undefined) {
			let usedPct = utilRaw !== undefined ? clampPct(utilRaw) : undefined;
			if (usedPct === undefined && usedCredits !== undefined && monthlyLimit !== undefined && monthlyLimit > 0) {
				usedPct = clampPct((usedCredits / monthlyLimit) * 100);
			}
			const remainingPct = usedPct !== undefined ? clampPct(100 - usedPct) : undefined;
			const resetAt = parseTimestampIso(extra.resets_at, nowMs);
			windows.push({
				id: "extra-usage",
				label: "Extra usage",
				...(usedPct !== undefined ? { usedPct } : {}),
				...(remainingPct !== undefined ? { remainingPct } : {}),
				...(usedCredits !== undefined ? { used: usedCredits } : {}),
				...(monthlyLimit !== undefined ? { limit: monthlyLimit } : {}),
				...(resetAt !== undefined ? { resetAt } : {}),
			});
		}
	}

	const pctSource = primaryWindows.length > 0 ? primaryWindows : windows;
	const remainingPct = lowestNumber(pctSource.map((w) => w.remainingPct));
	const resetAt = earliestResetAt(windows);
	const status = statusFromRemainingPct(remainingPct);

	return makeSnapshot(config, updatedAt, {
		status,
		...(remainingPct !== undefined ? { remainingPct } : {}),
		...(resetAt !== undefined ? { resetAt } : {}),
		...(windows.length > 0 ? { windows } : {}),
	});
}

/** Fetches Claude / Anthropic OAuth usage quota via `GET {baseUrl}/api/oauth/usage`. */
export async function fetchAnthropicQuota(
	config: ProviderConfig,
	secret: string | undefined,
	fetchFn: FetchLike = fetch,
	options?: FetchAnthropicOptions,
): Promise<ProviderQuotaSnapshot> {
	const nowMs = options?.nowMs ?? Date.now();
	const updatedAt = new Date(nowMs).toISOString();
	const baseUrl = trimTrailingSlash(config.baseUrl || DEFAULT_ANTHROPIC_URL);

	try {
		assertSafeServerUrl(baseUrl);
	} catch (error) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: error instanceof Error ? error.message || error.name : String(error),
		});
	}

	let accessToken: string;
	if (secret && secret.trim().length > 0) {
		accessToken = secret.trim();
	} else {
		const local = await (options?.readAnthropicLocalAuth ?? readLocalAnthropicAuth)();
		if (!local) {
			return makeSnapshot(config, updatedAt, {
				status: "error",
				errorMessage:
					"No Anthropic OAuth token found — sign in via Claude Code or Pi, or enter a token in Settings",
			});
		}
		accessToken = local.accessToken;
	}

	const res = await fetchFn(`${baseUrl}/api/oauth/usage`, {
		headers: {
			Authorization: `Bearer ${accessToken}`,
			"anthropic-beta": "oauth-2025-04-20",
			"User-Agent": "claude-code/2.0.32",
			Accept: "application/json",
		},
		signal: makeSignal(options, ANTHROPIC_TIMEOUT_MS),
	});

	if (!res.ok) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage:
				res.status === 401 || res.status === 403
					? `Anthropic OAuth token expired or rejected (HTTP ${res.status}) — re-authenticate via Claude Code or Pi`
					: `Anthropic usage check failed (HTTP ${res.status})`,
		});
	}

	const json = await readJsonSafe(res);
	return parseAnthropicUsage(config, json, nowMs);
}
