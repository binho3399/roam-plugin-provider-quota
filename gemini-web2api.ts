// Server-only Gemini Web2API quota adapter: loopback/HTTPS safety, on-demand disk token read, and multi-account parsing.

import * as fs from "node:fs";
import {
	asNumber,
	asRecord,
	asString,
	assertSafeServerUrl,
	clampPct,
	expandHome,
	type FetchLike,
	makeSignal,
	makeSnapshot,
	parseBucketQuotaWindow,
	readJsonSafe,
	trimTrailingSlash,
} from "./adapter-helpers.ts";

export { assertSafeServerUrl, isLoopbackHostname } from "./adapter-helpers.ts";

import {
	DEFAULT_GEMINI_ADMIN_TOKEN_PATH,
	DEFAULT_GEMINI_WEB2API_URL,
	type ProviderAccountQuota,
	type ProviderConfig,
	type ProviderQuotaSnapshot,
	type QuotaStatus,
	type QuotaWindow,
} from "./contract.ts";
import { aggregateStatus, earliestResetAt, lowestNumber, statusFromRemainingPct } from "./quota-format.ts";

export const GEMINI_WEB2API_TIMEOUT_MS = 20_000;

export type PlanLabel = "Workspace" | "Ultra" | "Pro" | "Free" | "Web";

export type GeminiFetchOptions = {
	readonly nowMs?: number;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly readToken?: (tokenPath: string) => string;
};

/** Reads and trims the admin bearer token from disk on demand; never logs or returns it in snapshots. */
export function readAdminTokenFromDisk(adminTokenPath: string): string {
	const resolved = expandHome(adminTokenPath);
	if (!fs.existsSync(resolved)) {
		throw new Error(`Admin token file not found at ${resolved}`);
	}
	const token = fs.readFileSync(resolved, "utf8").trim();
	if (!token) {
		throw new Error(`Admin token file is empty at ${resolved}`);
	}
	return token;
}

/** Infers a plan label from a free-text note or account label when numeric tier is unavailable. */
export function inferPlanLabel(note?: string): PlanLabel {
	const text = (note ?? "").toLowerCase();
	if (text.includes("workspace")) return "Workspace";
	if (text.includes("ultra")) return "Ultra";
	if (text.includes("pro")) return "Pro";
	if (text.includes("free")) return "Free";
	return "Web";
}

/** Maps numeric gemini-web2api-go tier codes to human-readable plan labels, falling back to note inference. */
export function mapTierToPlanLabel(tier: number | null | undefined, fallbackNote?: string): PlanLabel {
	if (tier === -1) return "Workspace";
	if (tier === 1) return "Free";
	if (tier === 2) return "Pro";
	if (tier === 6) return "Ultra";
	if (typeof tier === "number" && Number.isFinite(tier) && tier > 1) return "Pro";
	return inferPlanLabel(fallbackNote);
}

export function isWorkspaceQuotaError(message: string | undefined): boolean {
	if (!message) return false;
	return /\b1007\b|workspace account/i.test(message);
}

export function isAuthOrCookieError(message: string | undefined): boolean {
	if (!message) return false;
	return /snlm0e|not signed in|no xsrf|cookie|auth|unauth|expired|login|401|403|psid|session|sign[\s-]?in|invalid.*token/i.test(
		message,
	);
}

export function formatActionableAccountError(message: string): string {
	const trimmed = message.trim();
	if (isAuthOrCookieError(trimmed)) {
		return "Google session expired. Sign in again in this account's Firefox profile, then sync.";
	}
	const cooling = /bound proxy (#\d+) unavailable \(cooling\)/.exec(trimmed);
	if (cooling) {
		return `Paused: proxy ${cooling[1]} is cooling down after repeated failures. It resumes automatically.`;
	}
	return trimmed;
}

function bucketUsedPct(bucket: Record<string, unknown>): number | undefined {
	const usedPercent = asNumber(bucket.used_percent);
	if (usedPercent !== undefined) return clampPct(usedPercent);
	const usedRatio = asNumber(bucket.used_ratio);
	if (usedRatio !== undefined) return clampPct(usedRatio * 100);
	return undefined;
}

function makeWindow(
	id: string,
	label: string,
	bucket: Record<string, unknown>,
	usedPct: number,
	nowMs: number,
): QuotaWindow {
	return parseBucketQuotaWindow({
		id,
		label,
		bucket,
		nowMs,
		usedPct,
		clampRemainingNonNegative: true,
		requireNonNegativeCapacity: true,
	});
}

/** Parses gemini-web2api-go `/admin/api/quota` payload into a multi-account ProviderQuotaSnapshot. */
export function parseGeminiWeb2ApiQuota(
	config: ProviderConfig,
	payload: unknown,
	nowMs = Date.now(),
): ProviderQuotaSnapshot {
	const updatedAt = new Date(nowMs).toISOString();
	const root = asRecord(payload);
	if (!root || !Array.isArray(root.accounts)) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: "Invalid response from /admin/api/quota",
		});
	}

	const accounts: ProviderAccountQuota[] = [];

	for (let i = 0; i < root.accounts.length; i++) {
		const acc = asRecord(root.accounts[i]);
		if (!acc) continue;

		const rawId = acc.id;
		const id =
			rawId !== undefined && rawId !== null && String(rawId).trim().length > 0 ? String(rawId) : String(i + 1);
		const label = asString(acc.label) ?? `Account #${id}`;
		const tier = asNumber(acc.tier);
		const rawError = typeof acc.error === "string" ? acc.error.trim() : "";
		const isWorkspace = tier === -1 || isWorkspaceQuotaError(rawError);

		if (isWorkspace) {
			accounts.push({
				id,
				label,
				planLabel: "Workspace",
				status: "ok",
				windows: [],
			});
			continue;
		}

		const planLabel = mapTierToPlanLabel(tier, asString(acc.note) ?? asString(acc.label));
		if (rawError.length > 0) {
			accounts.push({
				id,
				label,
				planLabel,
				status: "error",
				errorMessage: formatActionableAccountError(rawError),
			});
			continue;
		}

		const windows: QuotaWindow[] = [];
		let overageCreditsRemaining: number | undefined;
		const rawBuckets = Array.isArray(acc.buckets) ? acc.buckets : [];

		for (const rawBucket of rawBuckets) {
			const bucket = asRecord(rawBucket);
			if (!bucket) continue;
			const kind = asNumber(bucket.kind);
			const winName = asString(bucket.window);

			if (kind === 1 || winName === "5h") {
				const pct = bucketUsedPct(bucket) ?? 0;
				windows.push(makeWindow("5h", "5h", bucket, pct, nowMs));
			} else if (kind === 2 || winName === "weekly") {
				const pct = bucketUsedPct(bucket) ?? 0;
				windows.push(makeWindow("weekly", "Weekly", bucket, pct, nowMs));
			} else if (kind === 6 || winName === "overage_credits") {
				const remaining = asNumber(bucket.remaining);
				if (remaining !== undefined) {
					overageCreditsRemaining = Math.max(0, remaining);
				}
				const pct = bucketUsedPct(bucket);
				const capacity = asNumber(bucket.capacity);
				if (pct !== undefined && capacity !== undefined && capacity > 0) {
					windows.push(makeWindow("overage-credits", "Overage credits", bucket, pct, nowMs));
				}
			}
		}

		const nonOverageWindows = windows.filter((w) => w.id !== "overage-credits");
		const primaryWindows = nonOverageWindows.length > 0 ? nonOverageWindows : windows;
		const remainingPct = lowestNumber(primaryWindows.map((w) => w.remainingPct));
		const resetAt = earliestResetAt(primaryWindows);
		const status: QuotaStatus = remainingPct !== undefined ? statusFromRemainingPct(remainingPct) : "ok";

		accounts.push({
			id,
			label,
			planLabel,
			status,
			...(remainingPct !== undefined ? { remainingPct } : {}),
			...(resetAt !== undefined ? { resetAt } : {}),
			...(overageCreditsRemaining !== undefined ? { overageCreditsRemaining } : {}),
			windows,
		});
	}

	const remainingPct = lowestNumber(accounts.map((a) => a.remainingPct));
	const resetAt = earliestResetAt(accounts);
	const status: QuotaStatus = accounts.length > 0 ? aggregateStatus(accounts.map((a) => a.status)) : "ok";

	return makeSnapshot(config, updatedAt, {
		status,
		...(remainingPct !== undefined ? { remainingPct } : {}),
		...(resetAt !== undefined ? { resetAt } : {}),
		accounts,
	});
}

/** Fetches quota from a local or HTTPS gemini-web2api-go instance using secret or on-demand disk token. */
export async function fetchGeminiWeb2Api(
	config: ProviderConfig,
	secret: string | undefined,
	fetchFn: FetchLike,
	options?: GeminiFetchOptions,
): Promise<ProviderQuotaSnapshot> {
	const nowMs = options?.nowMs ?? Date.now();
	const updatedAt = new Date(nowMs).toISOString();
	const baseUrl = trimTrailingSlash(config.baseUrl || DEFAULT_GEMINI_WEB2API_URL);

	let token: string;
	try {
		assertSafeServerUrl(baseUrl);
		if (secret && secret.trim().length > 0) {
			token = secret.trim();
		} else {
			const readToken = options?.readToken ?? readAdminTokenFromDisk;
			const tokenPath = config.adminTokenPath?.trim() || DEFAULT_GEMINI_ADMIN_TOKEN_PATH;
			token = readToken(tokenPath);
		}
	} catch (error) {
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: error instanceof Error ? error.message || error.name : String(error),
		});
	}

	const response = await fetchFn(`${baseUrl}/admin/api/quota`, {
		method: "GET",
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/json",
		},
		signal: makeSignal(options, GEMINI_WEB2API_TIMEOUT_MS),
	});

	if (!response.ok) {
		let detail = `HTTP ${response.status} ${response.statusText}`.trim();
		try {
			const parsed = asRecord(await readJsonSafe(response));
			const errMsg = asString(parsed?.error) ?? asString(parsed?.message);
			if (errMsg) {
				detail = errMsg;
			}
		} catch {
			// ignore non-JSON error body
		}
		return makeSnapshot(config, updatedAt, {
			status: "error",
			errorMessage: `Quota endpoint failed: ${detail}`,
		});
	}

	let json: unknown;
	try {
		json = await readJsonSafe(response);
	} catch {
		json = undefined;
	}
	return parseGeminiWeb2ApiQuota(config, json, nowMs);
}
