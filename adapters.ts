// Pure, unit-testable provider quota adapters and parsers.

import {
	asNumber,
	asRecord,
	asString,
	assertSafeServerUrl,
	clampPct,
	type FetchLike,
	makeSignal,
	makeSnapshot,
	parseBucketQuotaWindow,
	readJsonSafe,
	trimTrailingSlash,
} from "./adapter-helpers.ts";
import { fetchAnthropicQuota } from "./anthropic.ts";
import type { LocalAnthropicAuth } from "./anthropic-auth.ts";
import { fetchAntigravityAcpQuota } from "./antigravity-acp.ts";
import type { OpenAiAuthMode, ProviderConfig, ProviderQuotaSnapshot, QuotaStatus, QuotaWindow } from "./contract.ts";
import { fetchGeminiApp2ApiQuota } from "./gemini-app2api.ts";
import { fetchGeminiWeb2Api } from "./gemini-web2api.ts";
import { fetchOpenDesignQuota } from "./open-design.ts";
import type { LocalOpenDesignAuthResult } from "./open-design-auth.ts";
import { type LocalOpenAiCodexAuth, readLocalOpenAiCodexAuth } from "./openai-codex-auth.ts";
import {
	defaultBaseUrlFor,
	earliestResetAt,
	lowestNumber,
	parseTimestampIso,
	statusFromRemainingPct,
} from "./quota-format.ts";

export type { FetchLike } from "./adapter-helpers.ts";
export { fetchAnthropicQuota, parseAnthropicUsage } from "./anthropic.ts";
export { fetchAntigravityAcpQuota } from "./antigravity-acp.ts";
export { fetchGeminiApp2ApiQuota, parseGeminiApp2ApiAccounts, redactLabel } from "./gemini-app2api.ts";
export { assertSafeServerUrl, inferPlanLabel, mapTierToPlanLabel, parseGeminiWeb2ApiQuota } from "./gemini-web2api.ts";
export { fetchOpenDesignQuota, parseOpenDesignCredits, resolveOpenDesignTarget } from "./open-design.ts";
export { decryptChromeCookieValue, deriveChromeKey, readLocalOpenDesignAuth } from "./open-design-auth.ts";
export {
	aggregateStatus,
	defaultBaseUrlFor,
	formatResetTime,
	statusFromRemainingPct,
} from "./quota-format.ts";

const DEFAULT_TIMEOUT_MS = 10_000;

export type FetchQuotaOptions = {
	readonly nowMs?: number;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly forceRefresh?: boolean;
	readonly refreshPollIntervalMs?: number;
	readonly refreshWaitTimeoutMs?: number;
	readonly readToken?: (tokenPath: string) => string;
	readonly readOpenAiLocalAuth?: () => LocalOpenAiCodexAuth | undefined;
	readonly readAnthropicLocalAuth?: () => Promise<LocalAnthropicAuth | undefined>;
	readonly readOpenDesignLocalAuth?: () => Promise<LocalOpenDesignAuthResult>;
	readonly execAgy?: () => Promise<string>;
	readonly readAntigravitySignal?: () => unknown;
};

function requireSecret(
	config: ProviderConfig,
	secret: string | undefined,
	nowIso: string,
	message: string,
): { readonly ok: true; readonly token: string } | { readonly ok: false; readonly snapshot: ProviderQuotaSnapshot } {
	const token = secret?.trim();
	if (!token) {
		return {
			ok: false,
			snapshot: makeSnapshot(config, nowIso, { status: "error", errorMessage: message }),
		};
	}
	return { ok: true, token };
}

function errorMessageOf(error: unknown): string {
	if (error instanceof Error) {
		if (error.name === "TimeoutError" || error.name === "AbortError") return "Request timed out";
		return error.message || error.name;
	}
	return String(error);
}

function mapOpenAiPlanType(planType: unknown): string | undefined {
	const raw = asString(planType);
	if (!raw) return undefined;
	switch (raw.toLowerCase()) {
		case "plus":
			return "Plus";
		case "pro":
			return "Pro";
		case "team":
			return "Team";
		case "enterprise":
			return "Enterprise";
		case "free":
			return "Free";
		default:
			return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
	}
}

type WindowIdentity = {
	readonly id: string;
	readonly label: string;
};

function openAiWindowIdentity(limitWindowSeconds: unknown, fallback: WindowIdentity): WindowIdentity {
	const seconds = asNumber(limitWindowSeconds);
	if (seconds === undefined || seconds <= 0) return fallback;
	if (seconds <= 18_000) return { id: "5h", label: "5h" };
	if (seconds <= 86_400) return { id: "daily", label: "Daily" };
	if (seconds <= 604_800) return { id: "weekly", label: "Weekly" };
	return fallback;
}

/** Parses OpenAI ChatGPT OAuth `/backend-api/wham/usage` payload. */
export function parseOpenAiOauthUsage(
	config: ProviderConfig,
	payload: unknown,
	nowMs = Date.now(),
): ProviderQuotaSnapshot {
	const updatedAt = new Date(nowMs).toISOString();
	const root = asRecord(payload);
	if (!root) {
		return makeSnapshot(config, updatedAt, {
			status: "unknown",
			errorMessage: "Unexpected OpenAI usage response format",
		});
	}

	const planLabel = mapOpenAiPlanType(root.plan_type);
	const rateLimit = asRecord(root.rate_limit) ?? root;
	const primary = asRecord(rateLimit.primary_window);
	const secondary = asRecord(rateLimit.secondary_window);
	const windows: QuotaWindow[] = [];
	const usedIds = new Set<string>();

	const parseWindow = (raw: Record<string, unknown> | undefined, fallback: WindowIdentity) => {
		if (!raw) return;
		const usedPctRaw = asNumber(raw.used_percent);
		const usedPct = usedPctRaw !== undefined ? clampPct(usedPctRaw) : undefined;
		const remainingPct = usedPct !== undefined ? clampPct(100 - usedPct) : undefined;
		const resetAt = parseTimestampIso(raw.reset_at, nowMs, raw.reset_after_seconds);
		const { id: baseId, label } = openAiWindowIdentity(raw.limit_window_seconds, fallback);
		const id = usedIds.has(baseId) ? `${baseId}-2` : baseId;
		usedIds.add(id);
		windows.push({
			id,
			label,
			...(usedPct !== undefined ? { usedPct } : {}),
			...(remainingPct !== undefined ? { remainingPct } : {}),
			...(resetAt !== undefined ? { resetAt } : {}),
		});
	};

	parseWindow(primary, { id: "5h", label: "5h window" });
	parseWindow(secondary, { id: "weekly", label: "Weekly window" });

	const remainingPct = lowestNumber(windows.map((w) => w.remainingPct));
	const resetAt = earliestResetAt(windows);
	const limitReached = rateLimit.limit_reached === true || rateLimit.allowed === false;
	const status: QuotaStatus = limitReached ? "critical" : statusFromRemainingPct(remainingPct);

	return makeSnapshot(config, updatedAt, {
		status,
		...(planLabel !== undefined ? { planLabel } : {}),
		...(remainingPct !== undefined ? { remainingPct } : {}),
		...(resetAt !== undefined ? { resetAt } : {}),
		...(windows.length > 0 ? { windows } : {}),
	});
}

/** Parses OpenAI API-key billing subscription + usage payloads. */
export function parseOpenAiApiKeyBilling(
	config: ProviderConfig,
	subscriptionPayload: unknown,
	usagePayload: unknown,
	nowMs = Date.now(),
): ProviderQuotaSnapshot {
	const updatedAt = new Date(nowMs).toISOString();
	const sub = asRecord(subscriptionPayload);
	const usage = asRecord(usagePayload);

	const limitUsd =
		asNumber(sub?.hard_limit_usd) ?? asNumber(sub?.system_hard_limit_usd) ?? asNumber(sub?.soft_limit_usd);
	// OpenAI `/v1/dashboard/billing/usage` returns `total_usage` in cents.
	const totalUsageCents = asNumber(usage?.total_usage);
	const usedUsd = totalUsageCents !== undefined ? Math.round(totalUsageCents) / 100 : undefined;

	const balanceUsd =
		limitUsd !== undefined && usedUsd !== undefined
			? Math.max(0, Math.round((limitUsd - usedUsd) * 100) / 100)
			: undefined;
	const remainingPct =
		limitUsd !== undefined && limitUsd > 0 && usedUsd !== undefined
			? clampPct(((limitUsd - usedUsd) / limitUsd) * 100)
			: undefined;
	const usedPct =
		limitUsd !== undefined && limitUsd > 0 && usedUsd !== undefined
			? clampPct((usedUsd / limitUsd) * 100)
			: undefined;

	const windows: QuotaWindow[] =
		limitUsd !== undefined && usedUsd !== undefined
			? [
					{
						id: "monthly",
						label: "Monthly budget",
						used: usedUsd,
						limit: limitUsd,
						...(usedPct !== undefined ? { usedPct } : {}),
						...(remainingPct !== undefined ? { remainingPct } : {}),
					},
				]
			: [];

	return makeSnapshot(config, updatedAt, {
		status: statusFromRemainingPct(remainingPct),
		...(usedUsd !== undefined ? { used: usedUsd } : {}),
		...(limitUsd !== undefined ? { limit: limitUsd } : {}),
		...(remainingPct !== undefined ? { remainingPct } : {}),
		...(balanceUsd !== undefined ? { balanceUsd } : {}),
		...(windows.length > 0 ? { windows } : {}),
	});
}

/** Parses OpenAI Organization Admin `/v1/organization/costs` payload into MTD USD spend. */
export function parseOpenAiAdminCosts(
	config: ProviderConfig,
	payload: unknown,
	nowMs = Date.now(),
): ProviderQuotaSnapshot {
	const updatedAt = new Date(nowMs).toISOString();
	const root = asRecord(payload);
	if (!root || !Array.isArray(root.data)) {
		return makeSnapshot(config, updatedAt, {
			status: "unknown",
			errorMessage: "Unexpected OpenAI organization costs response format",
		});
	}

	let totalUsd = 0;
	for (const bucketRaw of root.data) {
		const bucket = asRecord(bucketRaw);
		if (!bucket || !Array.isArray(bucket.results)) continue;
		for (const resultRaw of bucket.results) {
			const result = asRecord(resultRaw);
			const amount = asRecord(result?.amount);
			const val = asNumber(amount?.value);
			if (val !== undefined) totalUsd += val;
		}
	}

	const used = Math.round(totalUsd * 100) / 100;
	return makeSnapshot(config, updatedAt, {
		status: "ok",
		used,
	});
}

/** Parses Radius balance/budget/usage payload into a normalized snapshot. */
export function parseRadiusQuota(config: ProviderConfig, payload: unknown, nowMs = Date.now()): ProviderQuotaSnapshot {
	const updatedAt = new Date(nowMs).toISOString();
	const root = asRecord(payload);
	if (!root) {
		return makeSnapshot(config, updatedAt, {
			status: "unknown",
		});
	}

	const data = asRecord(root.data) ?? asRecord(root.billing) ?? root;
	const balanceUsd =
		asNumber(data.balance_usd) ??
		asNumber(data.remaining_usd) ??
		asNumber(data.balance) ??
		asNumber(data.credits_usd) ??
		asNumber(data.credits);
	const used = asNumber(data.used_usd) ?? asNumber(data.spent_usd) ?? asNumber(data.used);
	const limit = asNumber(data.limit_usd) ?? asNumber(data.budget_usd) ?? asNumber(data.limit);
	let remainingPct = asNumber(data.remaining_pct) ?? asNumber(data.remaining_percent);
	const usedPctRaw = asNumber(data.used_pct) ?? asNumber(data.used_percent);
	if (remainingPct === undefined && usedPctRaw !== undefined) {
		remainingPct = clampPct(100 - usedPctRaw);
	} else if (remainingPct === undefined && limit !== undefined && limit > 0) {
		if (used !== undefined) remainingPct = clampPct(((limit - used) / limit) * 100);
		else if (balanceUsd !== undefined) remainingPct = clampPct((balanceUsd / limit) * 100);
	} else if (remainingPct !== undefined) {
		remainingPct = clampPct(remainingPct);
	}

	const resetAt = parseTimestampIso(data.reset_at ?? data.resets_at ?? data.period_end, nowMs);
	let status: QuotaStatus = statusFromRemainingPct(remainingPct);
	if (status === "unknown" && balanceUsd !== undefined) {
		status = balanceUsd <= 0 ? "critical" : "ok";
	}

	return makeSnapshot(config, updatedAt, {
		status,
		...(used !== undefined ? { used } : {}),
		...(limit !== undefined ? { limit } : {}),
		...(remainingPct !== undefined ? { remainingPct } : {}),
		...(balanceUsd !== undefined ? { balanceUsd } : {}),
		...(resetAt !== undefined ? { resetAt } : {}),
	});
}

const BUCKET_WINDOW_LABELS: Readonly<Record<string, string>> = {
	"5h": "5h",
	weekly: "Weekly",
	overage_credits: "Overage",
};

function formatBucketLabel(windowKind: string, accountLabel?: string): string {
	const base = BUCKET_WINDOW_LABELS[windowKind] ?? windowKind;
	return accountLabel ? `${accountLabel} · ${base}` : base;
}

/** Parses custom-health liveness + optional `/admin/api/quota` payload (e.g. gemini-web2api-go). */
export function parseCustomHealthQuota(
	config: ProviderConfig,
	quotaPayload: unknown,
	nowMs = Date.now(),
): ProviderQuotaSnapshot {
	const updatedAt = new Date(nowMs).toISOString();
	const quotaRoot = asRecord(quotaPayload);
	const accounts = Array.isArray(quotaRoot?.accounts) ? quotaRoot.accounts : [];
	const windows: QuotaWindow[] = [];

	for (let ai = 0; ai < accounts.length; ai++) {
		const acc = asRecord(accounts[ai]);
		if (!acc) continue;
		const accName = accounts.length > 1 ? (asString(acc.name) ?? asString(acc.id) ?? `#${ai + 1}`) : undefined;
		const buckets = Array.isArray(acc.buckets) ? acc.buckets : [];
		for (let bi = 0; bi < buckets.length; bi++) {
			const bucket = asRecord(buckets[bi]);
			if (!bucket) continue;
			const kind = asString(bucket.window) ?? "unknown";
			windows.push(
				parseBucketQuotaWindow({
					id: `${ai}-${kind}-${bi}`,
					label: formatBucketLabel(kind, accName),
					bucket,
					nowMs,
				}),
			);
		}
	}

	const remainingPct = lowestNumber(windows.map((w) => w.remainingPct));
	const resetAt = earliestResetAt(windows);
	const status: QuotaStatus = remainingPct !== undefined ? statusFromRemainingPct(remainingPct) : "ok";

	return makeSnapshot(config, updatedAt, {
		status,
		...(remainingPct !== undefined ? { remainingPct } : {}),
		...(resetAt !== undefined ? { resetAt } : {}),
		...(windows.length > 0 ? { windows } : {}),
	});
}

async function fetchOpenAi(
	config: ProviderConfig,
	secret: string | undefined,
	fetchFn: FetchLike,
	options?: FetchQuotaOptions,
): Promise<ProviderQuotaSnapshot> {
	const nowMs = options?.nowMs ?? Date.now();
	const updatedAt = new Date(nowMs).toISOString();
	const authMode: OpenAiAuthMode = config.authMode ?? "oauth";
	const baseUrl = trimTrailingSlash(config.baseUrl || defaultBaseUrlFor("openai", authMode));
	assertSafeServerUrl(baseUrl);

	if (authMode === "oauth") {
		let accessToken: string;
		let accountId: string | undefined;
		let fromLocal = false;
		if (secret && secret.trim().length > 0) {
			accessToken = secret.trim();
		} else {
			const local = (options?.readOpenAiLocalAuth ?? readLocalOpenAiCodexAuth)();
			if (!local) {
				return makeSnapshot(config, updatedAt, {
					status: "error",
					errorMessage: "Missing OpenAI OAuth token (configure in Settings or sign in via Codex CLI / Pi)",
				});
			}
			accessToken = local.accessToken;
			accountId = local.accountId;
			fromLocal = true;
		}

		const headers: Record<string, string> = {
			Authorization: `Bearer ${accessToken}`,
			Accept: "application/json",
			"User-Agent": "pi-roam-provider-quota",
			...(accountId ? { "chatgpt-account-id": accountId } : {}),
		};

		const res = await fetchFn(`${baseUrl}/backend-api/wham/usage`, {
			headers,
			signal: makeSignal(options, 15_000),
		});
		if (!res.ok) {
			return makeSnapshot(config, updatedAt, {
				status: "error",
				errorMessage:
					res.status === 401 || res.status === 403
						? fromLocal
							? `OpenAI OAuth token expired or rejected (HTTP ${res.status}) — re-authenticate via Codex CLI or Pi`
							: `OpenAI OAuth token rejected (HTTP ${res.status})`
						: `OpenAI usage check failed (HTTP ${res.status})`,
			});
		}
		const json = await readJsonSafe(res);
		return parseOpenAiOauthUsage(config, json, nowMs);
	}

	const credLabel = authMode === "admin-key" ? "Admin API key" : "API key";
	const auth = requireSecret(config, secret, updatedAt, `Missing OpenAI ${credLabel} (configure in Settings)`);
	if (!auth.ok) return auth.snapshot;

	const headers = {
		Authorization: `Bearer ${auth.token}`,
		Accept: "application/json",
	};

	if (authMode === "admin-key") {
		const now = new Date(nowMs);
		const startOfMonthUnix = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000);
		const res = await fetchFn(
			`${baseUrl}/v1/organization/costs?start_time=${startOfMonthUnix}&bucket_width=1d&limit=31`,
			{ headers, signal: makeSignal(options, DEFAULT_TIMEOUT_MS) },
		);
		if (!res.ok) {
			return makeSnapshot(config, updatedAt, {
				status: "error",
				errorMessage:
					res.status === 401 || res.status === 403
						? `OpenAI Admin key rejected (HTTP ${res.status}) — verify organization admin permissions`
						: `OpenAI organization costs check failed (HTTP ${res.status})`,
			});
		}
		const json = await readJsonSafe(res);
		return parseOpenAiAdminCosts(config, json, nowMs);
	}

	// API key mode: subscription + current-month usage.
	const now = new Date(nowMs);
	const startDate = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
	const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
	const endDate = `${nextMonth.getUTCFullYear()}-${String(nextMonth.getUTCMonth() + 1).padStart(2, "0")}-01`;

	const [subRes, usageRes] = await Promise.all([
		fetchFn(`${baseUrl}/v1/dashboard/billing/subscription`, {
			headers,
			signal: makeSignal(options, DEFAULT_TIMEOUT_MS),
		}),
		fetchFn(`${baseUrl}/v1/dashboard/billing/usage?start_date=${startDate}&end_date=${endDate}`, {
			headers,
			signal: makeSignal(options, DEFAULT_TIMEOUT_MS),
		}),
	]);

	if (subRes.status === 401 || subRes.status === 403 || usageRes.status === 401 || usageRes.status === 403) {
		const code = !subRes.ok ? subRes.status : usageRes.status;
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: `OpenAI billing endpoint rejected API key (HTTP ${code}) — billing scope may require a session/admin key`,
		});
	}
	if (!subRes.ok || !usageRes.ok) {
		const code = !subRes.ok ? subRes.status : usageRes.status;
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: `OpenAI billing check failed (HTTP ${code})`,
		});
	}

	const [subJson, usageJson] = await Promise.all([readJsonSafe(subRes), readJsonSafe(usageRes)]);
	return parseOpenAiApiKeyBilling(config, subJson, usageJson, nowMs);
}

async function fetchRadius(
	config: ProviderConfig,
	secret: string | undefined,
	fetchFn: FetchLike,
	options?: FetchQuotaOptions,
): Promise<ProviderQuotaSnapshot> {
	const nowMs = options?.nowMs ?? Date.now();
	const updatedAt = new Date(nowMs).toISOString();
	const auth = requireSecret(config, secret, updatedAt, "Missing Radius bearer token (configure in Settings)");
	if (!auth.ok) return auth.snapshot;

	const baseUrl = trimTrailingSlash(config.baseUrl || defaultBaseUrlFor("radius"));
	assertSafeServerUrl(baseUrl);
	const headers = {
		Authorization: `Bearer ${auth.token}`,
		Accept: "application/json",
	};

	const candidates = ["/v1/billing/balance", "/v1/usage", "/v1/account/balance"];
	let lastStatus: number | undefined;

	for (const path of candidates) {
		const res = await fetchFn(`${baseUrl}${path}`, { headers, signal: makeSignal(options, DEFAULT_TIMEOUT_MS) });
		lastStatus = res.status;
		if (res.status === 401 || res.status === 403) {
			return makeSnapshot(config, updatedAt, {
				status: "error",
				errorMessage: `Radius token rejected (HTTP ${res.status})`,
			});
		}
		if (res.ok) {
			const json = await readJsonSafe(res);
			return parseRadiusQuota(config, json, nowMs);
		}
		if (res.status >= 500) {
			return makeSnapshot(config, updatedAt, {
				status: "error",
				errorMessage: `Radius gateway error (HTTP ${res.status})`,
			});
		}
	}

	return makeSnapshot(config, updatedAt, {
		status: "unknown",
		errorMessage: `Radius balance endpoint unavailable (last HTTP ${lastStatus ?? "unknown"})`,
	});
}

async function fetchCustomHealth(
	config: ProviderConfig,
	secret: string | undefined,
	fetchFn: FetchLike,
	options?: FetchQuotaOptions,
): Promise<ProviderQuotaSnapshot> {
	const nowMs = options?.nowMs ?? Date.now();
	const updatedAt = new Date(nowMs).toISOString();
	const baseUrl = trimTrailingSlash(config.baseUrl || defaultBaseUrlFor("custom-health"));
	const trimmedSecret = secret?.trim();
	if (config.checkQuota !== false && trimmedSecret) {
		assertSafeServerUrl(baseUrl);
	}

	const liveRes = await fetchFn(`${baseUrl}/`, {
		headers: { Accept: "application/json" },
		signal: makeSignal(options, DEFAULT_TIMEOUT_MS),
	});
	if (!liveRes.ok) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: `Health check failed (HTTP ${liveRes.status})`,
		});
	}
	await readJsonSafe(liveRes);

	if (config.checkQuota === false) {
		return parseCustomHealthQuota(config, undefined, nowMs);
	}

	const quotaHeaders: Record<string, string> = { Accept: "application/json" };
	if (trimmedSecret) {
		quotaHeaders.Authorization = `Bearer ${trimmedSecret}`;
	}

	const quotaRes = await fetchFn(`${baseUrl}/admin/api/quota`, {
		headers: quotaHeaders,
		signal: makeSignal(options, DEFAULT_TIMEOUT_MS),
	});
	if (quotaRes.status === 404) {
		return parseCustomHealthQuota(config, undefined, nowMs);
	}
	if (quotaRes.status === 401 || quotaRes.status === 403) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: `Quota endpoint requires admin secret (HTTP ${quotaRes.status})`,
		});
	}
	if (!quotaRes.ok) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: `Quota check failed (HTTP ${quotaRes.status})`,
		});
	}
	const quotaJson = await readJsonSafe(quotaRes);
	return parseCustomHealthQuota(config, quotaJson, nowMs);
}

/** Fetches and normalizes quota/health for a configured provider. */
export async function fetchProviderQuota(
	config: ProviderConfig,
	secret: string | undefined,
	fetchFn: FetchLike = fetch,
	options?: FetchQuotaOptions,
): Promise<ProviderQuotaSnapshot> {
	const nowMs = options?.nowMs ?? Date.now();
	try {
		switch (config.adapter) {
			case "openai":
				return await fetchOpenAi(config, secret, fetchFn, options);
			case "anthropic":
				return await fetchAnthropicQuota(config, secret, fetchFn, options);
			case "radius":
				return await fetchRadius(config, secret, fetchFn, options);
			case "gemini-web2api":
				return await fetchGeminiWeb2Api(config, secret, fetchFn, options);
			case "gemini-app2api":
				return await fetchGeminiApp2ApiQuota(config, secret, fetchFn, options);
			case "antigravity-acp":
				return await fetchAntigravityAcpQuota(config, {
					...(options?.nowMs !== undefined ? { now: options.nowMs } : {}),
					...(options?.signal ? { signal: options.signal } : {}),
					...(options?.execAgy ? { execAgy: options.execAgy } : {}),
					...(options?.readAntigravitySignal ? { readSignal: options.readAntigravitySignal } : {}),
				});
			case "open-design":
				return await fetchOpenDesignQuota(config, secret, fetchFn, {
					...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
					...(options?.signal ? { signal: options.signal } : {}),
					...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
					...(options?.readOpenDesignLocalAuth ? { readLocalAuth: options.readOpenDesignLocalAuth } : {}),
				});
			case "custom-health":
				return await fetchCustomHealth(config, secret, fetchFn, options);
		}
	} catch (error) {
		return makeSnapshot(config, new Date(nowMs).toISOString(), {
			status: "error",
			errorMessage: errorMessageOf(error),
		});
	}
}
