// Server-only OpenDesign Cloud quota adapter: dashboard/API URL resolution, session cookie auth, and codingPlan + wallet parsing.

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
} from "./adapter-helpers.ts";
import {
	DEFAULT_OPEN_DESIGN_URL,
	type ProviderConfig,
	type ProviderQuotaSnapshot,
	type QuotaStatus,
	type QuotaWindow,
} from "./contract.ts";
import { type LocalOpenDesignAuthResult, readLocalOpenDesignAuth } from "./open-design-auth.ts";
import { earliestResetAt, lowestNumber, parseTimestampIso, statusFromRemainingPct } from "./quota-format.ts";

export const OPEN_DESIGN_TIMEOUT_MS = 15_000;

const WORKSPACE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export type OpenDesignFetchOptions = {
	readonly nowMs?: number;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly readLocalAuth?: () => Promise<LocalOpenDesignAuthResult>;
};

export type ResolvedOpenDesignTarget = {
	readonly apiBase: string;
	readonly workspaceId?: string;
};

function validWorkspaceId(raw: string | undefined | null): string | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.toLowerCase() === "current") return undefined;
	return WORKSPACE_ID_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * Resolves an OpenDesign dashboard URL (e.g. `https://open-design.ai/cloud/dashboard?workspaceId=...`),
 * workspace API URL, or base API URL into a safe `apiBase` and optional `workspaceId`.
 */
export function resolveOpenDesignTarget(rawBaseUrl: string): ResolvedOpenDesignTarget {
	const trimmed = rawBaseUrl.trim() || DEFAULT_OPEN_DESIGN_URL;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error(`Invalid OpenDesign URL: "${rawBaseUrl}"`);
	}

	assertSafeServerUrl(parsed.origin);
	const host = parsed.hostname.toLowerCase();
	const apiBase = host === "open-design.ai" || host === "www.open-design.ai" ? DEFAULT_OPEN_DESIGN_URL : parsed.origin;
	assertSafeServerUrl(apiBase);

	let workspaceId = validWorkspaceId(parsed.searchParams.get("workspaceId"));
	if (!workspaceId) {
		const pathMatch = /\/workspaces\/([^/?#]+)/.exec(parsed.pathname);
		if (pathMatch?.[1]) {
			let decoded = pathMatch[1];
			try {
				decoded = decodeURIComponent(pathMatch[1]);
			} catch {
				// Keep raw segment if percent-decoding fails
			}
			workspaceId = validWorkspaceId(decoded);
		}
	}

	return workspaceId ? { apiBase, workspaceId } : { apiBase };
}

function titleCaseTier(rawTier: string | undefined): string | undefined {
	if (!rawTier) return undefined;
	const parts = rawTier
		.trim()
		.split(/[_\s-]+/)
		.filter((p) => p.length > 0);
	if (parts.length === 0) return undefined;
	return parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()).join(" ");
}

function formatOpenDesignWindowLabel(
	durationSeconds: number | undefined,
	policyId: string | undefined,
	index: number,
): string {
	if (durationSeconds !== undefined && durationSeconds > 0) {
		if (durationSeconds === 18_000) return "5h";
		if (durationSeconds < 18_000) return `${Math.max(1, Math.round(durationSeconds / 3600))}h`;
		if (durationSeconds === 86_400) return "Daily";
		if (durationSeconds === 604_800) return "Weekly";
		if (durationSeconds >= 2_419_200) return "Monthly";
		return `${Math.max(1, Math.round(durationSeconds / 3600))}h`;
	}
	return policyId ?? `Window ${index + 1}`;
}

function slugifyId(label: string, fallback: string): string {
	const slug = label
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || fallback;
}

/** Parses OpenDesign `/api/v1/workspaces/:workspaceId/credits/me` payload into a normalized snapshot. */
export function parseOpenDesignCredits(
	config: ProviderConfig,
	payload: unknown,
	nowMs = Date.now(),
): ProviderQuotaSnapshot {
	const updatedAt = new Date(nowMs).toISOString();
	const outer = asRecord(payload);
	const root = asRecord(outer?.data) ?? outer;
	if (!root) {
		return makeSnapshot(config, updatedAt, { status: "unknown" });
	}

	const codingPlan = asRecord(root.codingPlan) ?? (Array.isArray(root.windows) ? root : undefined);
	const planLabel = titleCaseTier(asString(codingPlan?.tier) ?? asString(root.tier));

	const rawWindows = Array.isArray(codingPlan?.windows) ? codingPlan.windows : [];
	const windows: QuotaWindow[] = [];
	const usedWindowIds = new Set<string>();

	for (let i = 0; i < rawWindows.length; i++) {
		const item = asRecord(rawWindows[i]);
		if (!item) continue;
		const policyId = asString(item.policyId);
		const durationSeconds = asNumber(item.durationSeconds);
		const label = asString(item.label) ?? formatOpenDesignWindowLabel(durationSeconds, policyId, i);
		const baseId = policyId ?? slugifyId(label, `window-${i + 1}`);
		let winId = baseId;
		let suffix = 2;
		while (usedWindowIds.has(winId)) {
			winId = `${baseId}-${suffix}`;
			suffix++;
		}
		usedWindowIds.add(winId);

		const limit = asNumber(item.limitCredits ?? item.limit);
		const rawUsed = asNumber(item.usedCredits ?? item.used);
		const rawRemaining = asNumber(item.remainingCredits ?? item.remaining);

		const effectiveRemaining =
			rawRemaining !== undefined
				? Math.max(0, rawRemaining)
				: limit !== undefined && rawUsed !== undefined
					? Math.max(0, limit - rawUsed)
					: undefined;
		const effectiveUsed =
			rawUsed !== undefined
				? Math.max(0, rawUsed)
				: limit !== undefined && effectiveRemaining !== undefined
					? Math.max(0, limit - effectiveRemaining)
					: undefined;

		let remainingPct: number | undefined;
		let usedPct: number | undefined;
		if (limit !== undefined && limit > 0) {
			if (effectiveRemaining !== undefined) {
				remainingPct = clampPct((effectiveRemaining / limit) * 100);
			}
			if (effectiveUsed !== undefined) {
				usedPct = clampPct((effectiveUsed / limit) * 100);
			} else if (remainingPct !== undefined) {
				usedPct = clampPct(100 - remainingPct);
			}
		} else {
			const pctRem = asNumber(item.remainingPercent ?? item.remainingPct);
			const pctUsed = asNumber(item.usedPercent ?? item.usedPct);
			if (pctRem !== undefined) {
				remainingPct = clampPct(pctRem);
				usedPct = pctUsed !== undefined ? clampPct(pctUsed) : clampPct(100 - remainingPct);
			} else if (pctUsed !== undefined) {
				usedPct = clampPct(pctUsed);
				remainingPct = clampPct(100 - usedPct);
			}
		}

		const resetAt = parseTimestampIso(item.resetsAt ?? item.resetAt, nowMs);

		windows.push({
			id: winId,
			label,
			...(usedPct !== undefined ? { usedPct } : {}),
			...(remainingPct !== undefined ? { remainingPct } : {}),
			...(effectiveUsed !== undefined ? { used: effectiveUsed } : {}),
			...(limit !== undefined ? { limit } : {}),
			...(resetAt !== undefined ? { resetAt } : {}),
		});
	}

	let balanceUsd = asNumber(root.balanceUsd);
	if (balanceUsd === undefined) {
		const apiWallet = asRecord(root.apiWallet);
		const walletBal = asNumber(apiWallet?.balanceUsd);
		const grantBal = asNumber(apiWallet?.memberGrantBalanceUsd ?? root.memberGrantBalanceUsd);
		if (walletBal !== undefined || grantBal !== undefined) {
			balanceUsd = Math.round(((walletBal ?? 0) + (grantBal ?? 0)) * 1_000_000) / 1_000_000;
		}
	}

	const remainingPct = lowestNumber(windows.map((w) => w.remainingPct));
	const resetAt = earliestResetAt(windows) ?? parseTimestampIso(root.resetAt ?? root.nextFundingExpiryAt, nowMs);
	const fundingCheck = asString(root.fundingCheck)?.toLowerCase();

	const status: QuotaStatus =
		remainingPct !== undefined
			? statusFromRemainingPct(remainingPct)
			: fundingCheck === "insufficient"
				? "critical"
				: balanceUsd !== undefined
					? balanceUsd <= 0
						? "critical"
						: "ok"
					: "unknown";

	return makeSnapshot(config, updatedAt, {
		status,
		...(planLabel !== undefined ? { planLabel } : {}),
		...(remainingPct !== undefined ? { remainingPct } : {}),
		...(balanceUsd !== undefined ? { balanceUsd } : {}),
		...(resetAt !== undefined ? { resetAt } : {}),
		...(windows.length > 0 ? { windows } : {}),
	});
}

/** Fetches OpenDesign Cloud coding-plan windows and wallet balance using a browser session Cookie header. */
export async function fetchOpenDesignQuota(
	config: ProviderConfig,
	secret: string | undefined,
	fetchImpl: FetchLike = fetch,
	options?: OpenDesignFetchOptions,
): Promise<ProviderQuotaSnapshot> {
	const nowMs = options?.nowMs ?? Date.now();
	const updatedAt = new Date(nowMs).toISOString();

	let authHeaders: Record<string, string>;
	const rawSecret = secret?.trim();
	if (!rawSecret) {
		const local = await (options?.readLocalAuth ?? readLocalOpenDesignAuth)();
		if (!local.ok) {
			return makeSnapshot(config, updatedAt, {
				status: "error",
				errorMessage: local.message,
			});
		}
		authHeaders = { Cookie: local.cookieHeader };
	} else {
		if (/[\r\n]/.test(rawSecret)) {
			return makeSnapshot(config, updatedAt, {
				status: "error",
				errorMessage: "Invalid OpenDesign session cookie (newline characters are not allowed)",
			});
		}
		const cleanedSecret = rawSecret.replace(/^cookie:\s*/i, "").trim();
		if (!cleanedSecret) {
			return makeSnapshot(config, updatedAt, {
				status: "error",
				errorMessage:
					"Missing OpenDesign session cookie (copy Cookie header from open-design.ai/cloud in Settings)",
			});
		}
		authHeaders = /^bearer\s+/i.test(cleanedSecret) ? { Authorization: cleanedSecret } : { Cookie: cleanedSecret };
	}

	let target: ResolvedOpenDesignTarget;
	try {
		target = resolveOpenDesignTarget(config.baseUrl || DEFAULT_OPEN_DESIGN_URL);
	} catch (error) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: error instanceof Error ? error.message || error.name : String(error),
		});
	}

	const signal = makeSignal(options, OPEN_DESIGN_TIMEOUT_MS);
	let workspaceId = target.workspaceId;

	if (!workspaceId) {
		const currentRes = await fetchImpl(`${target.apiBase}/api/v1/workspaces/current`, {
			method: "GET",
			headers: {
				Accept: "application/json",
				...authHeaders,
			},
			redirect: "error",
			signal,
		});
		if (currentRes.status === 401 || currentRes.status === 403) {
			return makeSnapshot(config, updatedAt, {
				status: "error",
				errorMessage: `OpenDesign session expired or unauthorized (HTTP ${currentRes.status}) — update Cookie in Settings`,
			});
		}
		if (!currentRes.ok) {
			return makeSnapshot(config, updatedAt, {
				status: "error",
				errorMessage: `OpenDesign workspace lookup failed (HTTP ${currentRes.status})`,
			});
		}
		const currentJson = asRecord(await readJsonSafe(currentRes));
		const currentData = asRecord(currentJson?.data);
		const currentWorkspace = asRecord(currentJson?.workspace) ?? asRecord(currentData?.workspace);
		workspaceId = validWorkspaceId(
			asString(currentJson?.id) ??
				asString(currentJson?.workspaceId) ??
				asString(currentWorkspace?.id) ??
				asString(currentData?.id) ??
				asString(currentData?.workspaceId),
		);
		if (!workspaceId) {
			return makeSnapshot(config, updatedAt, {
				status: "error",
				errorMessage: "Could not resolve OpenDesign workspace ID",
			});
		}
	}

	const creditsRes = await fetchImpl(
		`${target.apiBase}/api/v1/workspaces/${encodeURIComponent(workspaceId)}/credits/me`,
		{
			method: "GET",
			headers: {
				Accept: "application/json",
				"x-vela-workspace-id": workspaceId,
				...authHeaders,
			},
			redirect: "error",
			signal,
		},
	);
	if (creditsRes.status === 401 || creditsRes.status === 403) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: `OpenDesign session expired or unauthorized (HTTP ${creditsRes.status}) — update Cookie in Settings`,
		});
	}
	if (!creditsRes.ok) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: `OpenDesign credits check failed (HTTP ${creditsRes.status})`,
		});
	}

	const creditsJson = await readJsonSafe(creditsRes);
	return parseOpenDesignCredits(config, creditsJson, nowMs);
}
