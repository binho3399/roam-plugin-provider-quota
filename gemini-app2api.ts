// Server-only Gemini App2API quota adapter: loopback/HTTPS safety, in-memory cookie session auth, and multi-account parsing.

import {
	asNumber,
	asRecord,
	asString,
	assertSafeServerUrl,
	clampPct,
	type FetchLike,
	makeSignal,
	makeSnapshot,
	readJsonSafe,
	trimTrailingSlash,
} from "./adapter-helpers.ts";
import {
	type AccountModelChip,
	type AccountModelState,
	type AccountTelemetrySummary,
	DEFAULT_GEMINI_APP2API_URL,
	type ProviderAccountQuota,
	type ProviderConfig,
	type ProviderQuotaSnapshot,
	type QuotaStatus,
	type QuotaTierSummary,
	type QuotaWindow,
} from "./contract.ts";
import {
	aggregateStatus,
	earliestResetAt,
	lowestNumber,
	parseTimestampIso,
	statusFromRemainingPct,
} from "./quota-format.ts";

export const GEMINI_APP2API_TIMEOUT_MS = 20_000;
const DEFAULT_REFRESH_POLL_INTERVAL_MS = 400;
const DEFAULT_REFRESH_WAIT_TIMEOUT_MS = 15_000;

const TRACKED_MODEL_IDS = ["gemini-neon", "gemini-carbon", "gemini-helium", "gemini-auto"] as const;
const MAX_DATE_EPOCH_MS = 8.64e15;
const COOKIE_OCTETS_RE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/;

export type GeminiApp2ApiFetchOptions = {
	readonly nowMs?: number;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly forceRefresh?: boolean;
	readonly refreshPollIntervalMs?: number;
	readonly refreshWaitTimeoutMs?: number;
};

/** Redacts email local-parts (e.g. "alice.smith@gmail.com" -> "a***@gmail.com") and trims labels. */
export function redactLabel(rawLabel: string | undefined, fallbackIndex: number): string {
	const trimmed = rawLabel?.trim();
	if (!trimmed) return `Account #${fallbackIndex}`;
	return trimmed.replace(
		/([^\s@<>"',;()]+)@([^\s@<>"',;()]+)/g,
		(_m, local: string, domain: string) => `${local.charAt(0)}***@${domain}`,
	);
}

function mapTierPlanLabel(tier: string | undefined): string | undefined {
	switch (tier?.toLowerCase()) {
		case "ultra_neon":
			return "Ultra Neon";
		case "ultra":
			return "Ultra";
		case "pro":
			return "Pro";
		case "plus":
			return "Plus";
		case "free":
			return "Free";
		default:
			return undefined;
	}
}

function mapTierSummaryLabel(tier: string): string {
	switch (tier) {
		case "ultra_neon":
			return "Google AI Ultra Neon";
		case "ultra":
			return "Google AI Ultra";
		case "pro":
			return "Google AI Pro";
		case "plus":
			return "Google AI Plus";
		case "free":
			return "Google AI Free";
		default:
			return "Other";
	}
}

function extractGatewayAdminCookie(headers: Headers): string | undefined {
	const list: string[] =
		typeof headers.getSetCookie === "function"
			? headers.getSetCookie()
			: (() => {
					const single = headers.get("set-cookie");
					return single ? [single] : [];
				})();
	for (const raw of list) {
		const firstSegment = raw.split(";", 1)[0]?.trim() ?? "";
		if (!firstSegment.startsWith("gateway_admin=")) continue;
		const value = firstSegment.slice("gateway_admin=".length);
		if (COOKIE_OCTETS_RE.test(value)) {
			return `gateway_admin=${value}`;
		}
	}
	return undefined;
}

function slugifyId(label: string, fallback: string): string {
	const slug = label
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || fallback;
}

function nonNegativeInt(value: unknown): number {
	const num = asNumber(value);
	if (num === undefined || num < 0) return 0;
	return Math.floor(num);
}

function buildModelChips(acc: Record<string, unknown>): AccountModelChip[] {
	const excluded = new Set<string>(
		Array.isArray(acc.planExcludedModels)
			? acc.planExcludedModels.filter((item): item is string => typeof item === "string")
			: [],
	);
	const routingByModel = asRecord(acc.routingEligibilityByModel);
	const modelStates = asRecord(acc.modelStates);

	return TRACKED_MODEL_IDS.map((modelId) => {
		const stateRecord = asRecord(modelStates?.[modelId]);
		const rawState = asString(stateRecord?.state)?.toLowerCase();
		let state: AccountModelState;
		if (
			excluded.has(modelId) ||
			routingByModel?.[modelId] === false ||
			rawState === "rejected" ||
			rawState === "blocked"
		) {
			state = "blocked";
		} else if (rawState === "verified") {
			state = "verified";
		} else {
			state = "unverified";
		}
		return {
			id: modelId,
			label: modelId.replace(/^gemini-/, ""),
			state,
		};
	});
}

function sumOutputBytes(modelTelemetry: Record<string, unknown> | undefined): number {
	if (!modelTelemetry) return 0;
	let total = 0;
	for (const entry of Object.values(modelTelemetry)) {
		const rec = asRecord(entry);
		const bytes = asNumber(rec?.outputBytes);
		if (bytes !== undefined && bytes > 0) {
			total += bytes;
		}
	}
	return Math.round(total);
}

/** Parses gemini-app2api `/admin/api/accounts` payload into a multi-account ProviderQuotaSnapshot. */
export function parseGeminiApp2ApiAccounts(
	config: ProviderConfig,
	payload: unknown,
	nowMs = Date.now(),
): ProviderQuotaSnapshot {
	const updatedAt = new Date(nowMs).toISOString();
	const root = asRecord(payload);
	if (!root || !Array.isArray(root.accounts)) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: "Invalid response from /admin/api/accounts",
		});
	}

	const accounts: ProviderAccountQuota[] = [];
	const tierGroups = new Map<string, { totalAccounts: number; readyAccounts: number; currentUsedPcts: number[] }>();

	for (let i = 0; i < root.accounts.length; i++) {
		const acc = asRecord(root.accounts[i]);
		if (!acc) continue;

		const rawId = asString(acc.id) ?? (typeof acc.id === "number" ? String(acc.id) : undefined);
		const id = rawId ?? String(i + 1);
		const rawLabel = asString(acc.label) ?? asString(acc.email) ?? asString(acc.name);
		const label = redactLabel(rawLabel, i + 1);

		const subscription = asRecord(acc.subscription);
		const rawTier = (asString(subscription?.tier) ?? asString(acc.tier))?.toLowerCase();
		const tierKey = rawTier && ["ultra_neon", "ultra", "pro", "plus", "free"].includes(rawTier) ? rawTier : "other";
		const planLabel = mapTierPlanLabel(rawTier);

		const enabled = acc.enabled !== false;
		const rawStatus = asString(acc.status)?.toLowerCase();
		const authStatus = asString(acc.authenticationStatus)?.toLowerCase();
		const routingEligible = acc.routingEligible !== false;
		const isDisabled = !enabled || rawStatus === "disabled";
		const isAuthError =
			authStatus === "login_required" ||
			authStatus === "auth_error" ||
			rawStatus === "login_required" ||
			rawStatus === "auth_error";
		const ready = !isDisabled && routingEligible && authStatus === "signed_in";

		const quota = asRecord(acc.quota);
		const usageRows = Array.isArray(quota?.usageRows) ? quota.usageRows : [];
		const windows: QuotaWindow[] = [];
		const usedWindowIds = new Set<string>();

		for (let j = 0; j < usageRows.length; j++) {
			const row = asRecord(usageRows[j]);
			if (!row) continue;
			const groupType = asNumber(row.groupType);
			const rowLabelRaw = asString(row.label) ?? "";
			let baseId: string;
			let winLabel: string;
			if (groupType === 1 || /current/i.test(rowLabelRaw)) {
				baseId = "current";
				winLabel = "Now";
			} else if (groupType === 2 || /weekly/i.test(rowLabelRaw)) {
				baseId = "weekly";
				winLabel = "Week";
			} else {
				baseId = slugifyId(rowLabelRaw, `window-${j + 1}`);
				winLabel = rowLabelRaw || `Window ${j + 1}`;
			}
			let winId = baseId;
			let suffix = 2;
			while (usedWindowIds.has(winId)) {
				winId = `${baseId}-${suffix}`;
				suffix++;
			}
			usedWindowIds.add(winId);

			const rawPct = asNumber(row.providerPercent ?? row.percent ?? row.usedPercent ?? row.value);
			const meaning = asString(row.percentMeaning)?.toLowerCase();
			let usedPct: number | undefined;
			let remainingPct: number | undefined;
			if (rawPct !== undefined && meaning !== "unspecified") {
				if (meaning === "remaining") {
					remainingPct = clampPct(rawPct);
					usedPct = clampPct(100 - remainingPct);
				} else {
					usedPct = clampPct(rawPct);
					remainingPct = clampPct(100 - usedPct);
				}
			}
			const resetAt = parseTimestampIso(row.providerTimestamp, nowMs);

			windows.push({
				id: winId,
				label: winLabel,
				...(usedPct !== undefined ? { usedPct } : {}),
				...(remainingPct !== undefined ? { remainingPct } : {}),
				...(resetAt !== undefined ? { resetAt } : {}),
			});
		}

		const quotaRemainingPct = asNumber(quota?.remainingPercent);
		const currentWindow = windows.find((w) => w.id === "current");
		const accountRemainingPct =
			lowestNumber(windows.map((w) => w.remainingPct)) ??
			(quotaRemainingPct !== undefined ? clampPct(quotaRemainingPct) : undefined);
		const accountResetAt = earliestResetAt(windows);

		const requests = nonNegativeInt(acc.requests);
		const successes = nonNegativeInt(acc.successes);
		const failures = nonNegativeInt(acc.failures);
		const outputBytes = sumOutputBytes(asRecord(acc.modelTelemetry));
		const successRatePct =
			requests > 0 ? Math.max(0, Math.min(100, Math.round((successes / requests) * 100))) : undefined;
		const lastUsedRaw = asNumber(acc.lastUsedAt);
		const lastUsedAt =
			lastUsedRaw !== undefined && lastUsedRaw > 0 && lastUsedRaw <= MAX_DATE_EPOCH_MS
				? new Date(lastUsedRaw).toISOString()
				: undefined;

		const telemetry: AccountTelemetrySummary = {
			requests,
			successes,
			failures,
			outputBytes,
			...(successRatePct !== undefined ? { successRatePct } : {}),
			...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
			ready,
		};

		const modelChips = buildModelChips(acc);

		let status: QuotaStatus;
		let errorMessage: string | undefined;
		if (isDisabled) {
			status = "unknown";
		} else if (isAuthError) {
			status = "error";
			const lastError = asRecord(acc.lastError);
			errorMessage = asString(lastError?.code) ?? asString(acc.authenticationStatus) ?? "Login required";
		} else {
			status = statusFromRemainingPct(accountRemainingPct);
		}

		accounts.push({
			id,
			label,
			...(planLabel !== undefined ? { planLabel } : {}),
			status,
			...(accountRemainingPct !== undefined ? { remainingPct: accountRemainingPct } : {}),
			...(accountResetAt !== undefined ? { resetAt: accountResetAt } : {}),
			...(windows.length > 0 ? { windows } : {}),
			...(errorMessage !== undefined ? { errorMessage } : {}),
			enabled,
			modelChips,
			telemetry,
		});

		let group = tierGroups.get(tierKey);
		if (!group) {
			group = { totalAccounts: 0, readyAccounts: 0, currentUsedPcts: [] };
			tierGroups.set(tierKey, group);
		}
		group.totalAccounts += 1;
		if (ready) group.readyAccounts += 1;
		if (!isDisabled && authStatus === "signed_in" && currentWindow?.usedPct !== undefined) {
			group.currentUsedPcts.push(currentWindow.usedPct);
		}
	}

	const tierSummaries: QuotaTierSummary[] = [];
	for (const [tier, group] of tierGroups.entries()) {
		const avgCurrentUsedPct =
			group.currentUsedPcts.length > 0
				? Math.round((group.currentUsedPcts.reduce((a, b) => a + b, 0) / group.currentUsedPcts.length) * 10) / 10
				: undefined;
		tierSummaries.push({
			tier,
			label: mapTierSummaryLabel(tier),
			totalAccounts: group.totalAccounts,
			readyAccounts: group.readyAccounts,
			...(avgCurrentUsedPct !== undefined ? { avgCurrentUsedPct } : {}),
		});
	}

	const activeAccounts = accounts.filter((a) => a.enabled !== false);
	const remainingPct = lowestNumber(activeAccounts.map((a) => a.remainingPct));
	const resetAt = earliestResetAt(activeAccounts);
	const status: QuotaStatus = accounts.length > 0 ? aggregateStatus(accounts.map((a) => a.status)) : "ok";

	return makeSnapshot(config, updatedAt, {
		status,
		...(remainingPct !== undefined ? { remainingPct } : {}),
		...(resetAt !== undefined ? { resetAt } : {}),
		accounts,
		...(tierSummaries.length > 0 ? { tierSummaries } : {}),
	});
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted || ms <= 0) return Promise.resolve();
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

/** Fetches quota from a local or HTTPS gemini-app2api instance using in-memory session cookie auth. */
export async function fetchGeminiApp2ApiQuota(
	config: ProviderConfig,
	secret: string | undefined,
	fetchImpl: FetchLike = fetch,
	options?: GeminiApp2ApiFetchOptions,
): Promise<ProviderQuotaSnapshot> {
	const nowMs = options?.nowMs ?? Date.now();
	const updatedAt = new Date(nowMs).toISOString();
	const baseUrl = trimTrailingSlash(config.baseUrl || DEFAULT_GEMINI_APP2API_URL);

	try {
		assertSafeServerUrl(baseUrl);
	} catch (error) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: error instanceof Error ? error.message || error.name : String(error),
		});
	}

	const waitTimeoutMs = Math.max(0, options?.refreshWaitTimeoutMs ?? DEFAULT_REFRESH_WAIT_TIMEOUT_MS);
	const defaultTimeoutMs = options?.forceRefresh
		? Math.max(GEMINI_APP2API_TIMEOUT_MS, waitTimeoutMs + 5_000)
		: GEMINI_APP2API_TIMEOUT_MS;
	const signal = makeSignal(options, defaultTimeoutMs);
	const origin = new URL(baseUrl).origin;

	// 1. Bootstrap or inspect admin session cookie (kept strictly in-memory for this request).
	const sessionRes = await fetchImpl(`${baseUrl}/admin/api/session`, {
		method: "GET",
		headers: {
			"Sec-Fetch-Site": "same-origin",
			Accept: "application/json",
		},
		redirect: "error",
		signal,
	});
	if (!sessionRes.ok) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: `Session endpoint failed (HTTP ${sessionRes.status})`,
		});
	}
	let cookiePair = extractGatewayAdminCookie(sessionRes.headers);
	const sessionBody = asRecord(await readJsonSafe(sessionRes));
	const authenticated = sessionBody?.authenticated === true;
	let csrf = asString(sessionBody?.csrf);
	const trimmedSecret = secret?.trim();

	if (!authenticated && trimmedSecret) {
		const loginRes = await fetchImpl(`${baseUrl}/admin/api/login`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
				Origin: origin,
				"Sec-Fetch-Site": "same-origin",
			},
			body: JSON.stringify({ password: trimmedSecret }),
			redirect: "error",
			signal,
		});
		const loginCookie = extractGatewayAdminCookie(loginRes.headers);
		if (loginCookie) cookiePair = loginCookie;
		if (!loginRes.ok) {
			return makeSnapshot(config, updatedAt, {
				status: "error",
				errorMessage: `Admin login failed (HTTP ${loginRes.status})`,
			});
		}
		const loginBody = asRecord(await readJsonSafe(loginRes));
		const loginCsrf = asString(loginBody?.csrf);
		if (loginCsrf) csrf = loginCsrf;
	} else if (!authenticated && !trimmedSecret) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: "Admin password required",
		});
	}

	// 2. When explicitly requested, trigger upstream quota refresh and wait for the job to finish.
	if (options?.forceRefresh === true) {
		const refreshHeaders: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "application/json",
			Origin: origin,
			"Sec-Fetch-Site": "same-origin",
		};
		if (cookiePair) refreshHeaders.Cookie = cookiePair;
		if (csrf) refreshHeaders["X-CSRF-Token"] = csrf;

		const refreshRes = await fetchImpl(`${baseUrl}/admin/api/accounts/quota-refresh`, {
			method: "POST",
			headers: refreshHeaders,
			body: JSON.stringify({ trigger: "manual" }),
			redirect: "error",
			signal,
		});
		if (refreshRes.status === 401 || refreshRes.status === 403) {
			return makeSnapshot(config, updatedAt, {
				status: "error",
				errorMessage: `Quota refresh unauthorized (HTTP ${refreshRes.status})`,
			});
		}
		if (!refreshRes.ok && refreshRes.status !== 404 && refreshRes.status !== 405) {
			return makeSnapshot(config, updatedAt, {
				status: "error",
				errorMessage: `Quota refresh failed (HTTP ${refreshRes.status})`,
			});
		}
		if (refreshRes.ok) {
			const refreshBody = asRecord(await readJsonSafe(refreshRes));
			const job = asRecord(refreshBody?.job);
			const jobId = asString(job?.id);
			let jobStatus = asString(job?.status);
			const pollIntervalMs = Math.max(10, options.refreshPollIntervalMs ?? DEFAULT_REFRESH_POLL_INTERVAL_MS);
			const waitStartMs = Date.now();
			const pollHeaders: Record<string, string> = {
				"Sec-Fetch-Site": "same-origin",
				Accept: "application/json",
			};
			if (cookiePair) pollHeaders.Cookie = cookiePair;

			while (jobId && jobStatus === "running" && Date.now() - waitStartMs < waitTimeoutMs && !signal.aborted) {
				await sleepAbortable(pollIntervalMs, signal);
				if (signal.aborted) break;
				const pollRes = await fetchImpl(
					`${baseUrl}/admin/api/accounts/quota-refresh/${encodeURIComponent(jobId)}`,
					{
						method: "GET",
						headers: pollHeaders,
						redirect: "error",
						signal,
					},
				);
				if (!pollRes.ok) break;
				const pollBody = asRecord(await readJsonSafe(pollRes));
				const polledJob = asRecord(pollBody?.job);
				jobStatus = asString(polledJob?.status);
			}
		}
	}

	const accountsHeaders: Record<string, string> = {
		"Sec-Fetch-Site": "same-origin",
		Accept: "application/json",
	};
	if (cookiePair) {
		accountsHeaders.Cookie = cookiePair;
	}

	const accountsRes = await fetchImpl(`${baseUrl}/admin/api/accounts`, {
		method: "GET",
		headers: accountsHeaders,
		redirect: "error",
		signal,
	});
	if (!accountsRes.ok) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: `Accounts endpoint failed (HTTP ${accountsRes.status})`,
		});
	}

	const accountsJson = await readJsonSafe(accountsRes);
	return parseGeminiApp2ApiAccounts(config, accountsJson, nowMs);
}
