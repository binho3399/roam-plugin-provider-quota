// Server-only Antigravity ACP quota adapter: polls local `agy usage --json` and merges live ACP quota signals.
// Never import this file from web.tsx or other browser-side modules.

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { asNumber, asRecord, asString, clampPct, expandHome, makeSnapshot } from "./adapter-helpers.ts";
import type {
	ProviderAccountQuota,
	ProviderConfig,
	ProviderQuotaSnapshot,
	QuotaStatus,
	QuotaWindow,
} from "./contract.ts";
import { earliestResetAt, lowestNumber, parseTimestampIso, statusFromRemainingPct } from "./quota-format.ts";

const AGY_TIMEOUT_MS = 15_000;
const AGY_MAX_BUFFER_BYTES = 1024 * 1024;
const EXHAUSTED_FRESHNESS_MS = 30 * 60_000;
const RATE_LIMITED_FRESHNESS_MS = 10 * 60_000;
const OK_FRESHNESS_MS = 30 * 60_000;

export type LiveQuotaDetails = {
	readonly remaining?: number;
	readonly limit?: number;
	readonly resetAt?: string;
	readonly tier?: string;
	readonly model?: string;
};

export type LiveQuotaSignal = {
	readonly version: 1;
	readonly updatedAt: string;
	readonly state: "ok" | "rate_limited" | "exhausted";
	readonly model?: string;
	readonly reason?: string;
	readonly resetAt?: string;
	readonly nextRetryMs?: number;
	readonly retries?: number;
	readonly errorMessage?: string;
	readonly latestQuota?: LiveQuotaDetails;
};

export type AntigravityAcpDeps = {
	readonly execAgy?: () => Promise<string>;
	readonly readSignal?: () => unknown;
	readonly now?: number;
	readonly signal?: AbortSignal;
};

/** Resolves the Pi agent config directory from PI_CODING_AGENT_DIR or ~/.pi/agent. */
export function resolvePiAgentDir(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string {
	const configured = env.PI_CODING_AGENT_DIR?.trim();
	if (configured) {
		return expandHome(configured, homeDir);
	}
	return path.join(homeDir, ".pi", "agent");
}

function resolveAgyBinary(homeDir = os.homedir()): { readonly bin: string; readonly env: NodeJS.ProcessEnv } {
	const localBinDir = path.join(homeDir, ".local", "bin");
	const localAgy = path.join(localBinDir, "agy");
	const currentPath = process.env.PATH ?? "";
	const pathParts = currentPath.split(path.delimiter).filter(Boolean);
	const envPath = pathParts.includes(localBinDir) ? currentPath : [localBinDir, ...pathParts].join(path.delimiter);
	const env: NodeJS.ProcessEnv = { ...process.env, PATH: envPath };
	if (fs.existsSync(localAgy)) {
		return { bin: localAgy, env };
	}
	return { bin: "agy", env };
}

function defaultExecAgy(abortSignal?: AbortSignal): Promise<string> {
	const { bin, env } = resolveAgyBinary();
	return new Promise((resolve, reject) => {
		execFile(
			bin,
			["usage", "--json"],
			{
				timeout: AGY_TIMEOUT_MS,
				maxBuffer: AGY_MAX_BUFFER_BYTES,
				env,
				...(abortSignal ? { signal: abortSignal } : {}),
			},
			(error, stdout, stderr) => {
				if (error) {
					const code = (error as NodeJS.ErrnoException).code;
					if (code === "ENOENT") {
						reject(
							new Error("agy CLI not found (~/.local/bin/agy or PATH). Install Antigravity CLI and sign in."),
						);
						return;
					}
					const detail = stderr?.trim() || error.message || String(error);
					reject(new Error(`agy usage failed: ${detail}`));
					return;
				}
				resolve(stdout);
			},
		);
	});
}

function defaultReadSignal(): unknown {
	const signalPath = path.join(resolvePiAgentDir(), "antigravity-acp-provider", "live-quota-signal.json");
	try {
		if (!fs.existsSync(signalPath)) return undefined;
		const raw = fs.readFileSync(signalPath, "utf8").trim();
		if (!raw) return undefined;
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

function slugify(label: string, fallback: string): string {
	const slug = label
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || fallback;
}

function uniqueId(base: string, used: Set<string>): string {
	let id = base;
	let suffix = 2;
	while (used.has(id)) {
		id = `${base}-${suffix++}`;
	}
	used.add(id);
	return id;
}

function formatAgyBucketLabel(bucket: Record<string, unknown>): string {
	const win = asString(bucket.window)?.toLowerCase();
	if (win === "5h") return "5h";
	if (win === "weekly") return "Weekly";
	return asString(bucket.name) ?? asString(bucket.window) ?? asString(bucket.id) ?? "Quota";
}

function parseLiveQuotaSignal(raw: unknown): LiveQuotaSignal | undefined {
	const root = asRecord(raw);
	if (!root) return undefined;
	const state = asString(root.state);
	if (state !== "ok" && state !== "rate_limited" && state !== "exhausted") return undefined;
	const updatedAt = asString(root.updatedAt);
	if (!updatedAt) return undefined;

	const rawLatest = asRecord(root.latestQuota);
	const latestQuota: LiveQuotaDetails | undefined = rawLatest
		? {
				...(asNumber(rawLatest.remaining) !== undefined ? { remaining: asNumber(rawLatest.remaining) } : {}),
				...(asNumber(rawLatest.limit) !== undefined ? { limit: asNumber(rawLatest.limit) } : {}),
				...(asString(rawLatest.resetAt) ? { resetAt: asString(rawLatest.resetAt) } : {}),
				...(asString(rawLatest.tier) ? { tier: asString(rawLatest.tier) } : {}),
				...(asString(rawLatest.model) ? { model: asString(rawLatest.model) } : {}),
			}
		: undefined;

	return {
		version: 1,
		updatedAt,
		state,
		...(asString(root.model) ? { model: asString(root.model) } : {}),
		...(asString(root.reason) ? { reason: asString(root.reason) } : {}),
		...(asString(root.resetAt) ? { resetAt: asString(root.resetAt) } : {}),
		...(asNumber(root.nextRetryMs) !== undefined ? { nextRetryMs: asNumber(root.nextRetryMs) } : {}),
		...(asNumber(root.retries) !== undefined ? { retries: asNumber(root.retries) } : {}),
		...(asString(root.errorMessage) ? { errorMessage: asString(root.errorMessage) } : {}),
		...(latestQuota ? { latestQuota } : {}),
	};
}

type EvaluatedSignal = {
	readonly signal: LiveQuotaSignal;
	readonly activeState: "exhausted" | "rate_limited" | undefined;
	readonly isFreshOk: boolean;
	readonly resetAt: string | undefined;
	readonly tier: string | undefined;
};

function hasLatestQuotaDetails(latestQuota: LiveQuotaDetails | undefined): boolean {
	if (!latestQuota) return false;
	return (
		latestQuota.remaining !== undefined ||
		latestQuota.limit !== undefined ||
		latestQuota.resetAt !== undefined ||
		latestQuota.tier !== undefined
	);
}

function evaluateLiveSignal(raw: unknown, nowMs: number): EvaluatedSignal | undefined {
	const signal = parseLiveQuotaSignal(raw);
	if (!signal) return undefined;

	const updatedAtMs = Date.parse(signal.updatedAt);
	const resetAt = parseTimestampIso(signal.resetAt ?? signal.latestQuota?.resetAt, nowMs);
	const resetAtMs = resetAt ? Date.parse(resetAt) : Number.NaN;

	let activeState: "exhausted" | "rate_limited" | undefined;
	if (signal.state === "exhausted") {
		if (Number.isFinite(resetAtMs)) {
			if (resetAtMs > nowMs) activeState = "exhausted";
		} else if (Number.isFinite(updatedAtMs) && nowMs - updatedAtMs <= EXHAUSTED_FRESHNESS_MS) {
			activeState = "exhausted";
		}
	} else if (signal.state === "rate_limited") {
		if (Number.isFinite(updatedAtMs) && nowMs - updatedAtMs <= RATE_LIMITED_FRESHNESS_MS) {
			activeState = "rate_limited";
		}
	}

	const isFreshOk =
		signal.state === "ok" &&
		hasLatestQuotaDetails(signal.latestQuota) &&
		Number.isFinite(updatedAtMs) &&
		nowMs - updatedAtMs <= OK_FRESHNESS_MS;

	return {
		signal,
		activeState,
		isFreshOk,
		resetAt,
		tier: signal.latestQuota?.tier,
	};
}

function fallbackSignalError(state: "exhausted" | "rate_limited", signal: LiveQuotaSignal): string {
	if (signal.errorMessage) return signal.errorMessage;
	if (state === "exhausted") {
		return signal.reason ? `Antigravity quota exhausted (${signal.reason})` : "Antigravity quota exhausted";
	}
	return signal.reason ? `Antigravity rate limited (${signal.reason})` : "Antigravity rate limited (429)";
}

/** Parses raw `agy usage --json` stdout into a base ProviderQuotaSnapshot. */
export function parseAgyUsageOutput(provider: ProviderConfig, stdout: string, nowMs: number): ProviderQuotaSnapshot {
	const updatedAt = new Date(nowMs).toISOString();
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		throw new Error("Invalid JSON output from agy usage --json");
	}

	const root = asRecord(parsed);
	if (!root) {
		throw new Error("Unexpected output from agy usage --json");
	}

	const statusStr = asString(root.status);
	if (statusStr && statusStr.toUpperCase() !== "SUCCESS") {
		const errMsg = asString(root.error) ?? asString(root.message) ?? `status ${statusStr}`;
		throw new Error(`agy usage returned ${errMsg}`);
	}

	const command = asRecord(root.command);
	const data = asRecord(command?.data);
	const rawGroups = Array.isArray(data?.groups) ? data.groups : undefined;
	if (!rawGroups) {
		throw new Error("Missing command.data.groups in agy usage --json output");
	}

	const accounts: ProviderAccountQuota[] = [];
	const allWindows: QuotaWindow[] = [];
	const usedGroupIds = new Set<string>();

	for (let gi = 0; gi < rawGroups.length; gi++) {
		const group = asRecord(rawGroups[gi]);
		if (!group) continue;
		const label = asString(group.name) ?? `Group #${gi + 1}`;
		const groupId = uniqueId(slugify(label, `group-${gi + 1}`), usedGroupIds);

		const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
		const windows: QuotaWindow[] = [];
		const usedWindowIds = new Set<string>();

		for (let bi = 0; bi < rawBuckets.length; bi++) {
			const bucket = asRecord(rawBuckets[bi]);
			if (!bucket) continue;
			const winId = uniqueId(
				asString(bucket.id) ?? asString(bucket.window) ?? `${groupId}-${bi + 1}`,
				usedWindowIds,
			);

			const fraction = asNumber(bucket.remaining_fraction);
			const remainingPct = fraction !== undefined ? clampPct(fraction * 100) : undefined;
			const usedPct = remainingPct !== undefined ? clampPct(100 - remainingPct) : undefined;
			const resetAt = parseTimestampIso(bucket.reset_time ?? bucket.reset_at ?? bucket.resets_at, nowMs);

			const win: QuotaWindow = {
				id: winId,
				label: formatAgyBucketLabel(bucket),
				...(usedPct !== undefined ? { usedPct } : {}),
				...(remainingPct !== undefined ? { remainingPct } : {}),
				...(resetAt !== undefined ? { resetAt } : {}),
			};
			windows.push(win);
			allWindows.push(win);
		}

		const groupRemainingPct = lowestNumber(windows.map((w) => w.remainingPct));
		const groupResetAt = earliestResetAt(windows);
		const groupStatus = statusFromRemainingPct(groupRemainingPct);

		accounts.push({
			id: groupId,
			label,
			status: groupStatus,
			...(groupRemainingPct !== undefined ? { remainingPct: groupRemainingPct } : {}),
			...(groupResetAt !== undefined ? { resetAt: groupResetAt } : {}),
			windows,
		});
	}

	const remainingPct = lowestNumber(allWindows.map((w) => w.remainingPct));
	const resetAt = earliestResetAt(allWindows);
	const status = statusFromRemainingPct(remainingPct);

	return makeSnapshot(provider, updatedAt, {
		status,
		...(remainingPct !== undefined ? { remainingPct } : {}),
		...(resetAt !== undefined ? { resetAt } : {}),
		accounts,
	});
}

function buildSignalOnlySnapshot(
	provider: ProviderConfig,
	evaluated: EvaluatedSignal,
	updatedAt: string,
	options?: { readonly status?: QuotaStatus; readonly errorMessage?: string },
): ProviderQuotaSnapshot {
	const { signal, resetAt, tier } = evaluated;
	const remaining = signal.latestQuota?.remaining;
	const limit = signal.latestQuota?.limit;
	const remainingPct =
		remaining !== undefined && limit !== undefined && limit > 0 ? clampPct((remaining / limit) * 100) : undefined;
	const used = remaining !== undefined && limit !== undefined ? Math.max(0, limit - remaining) : undefined;
	const status: QuotaStatus =
		options?.status ?? (remainingPct !== undefined ? statusFromRemainingPct(remainingPct) : "ok");

	return makeSnapshot(provider, updatedAt, {
		status,
		...(tier ? { planLabel: tier } : {}),
		...(used !== undefined ? { used } : {}),
		...(limit !== undefined ? { limit } : {}),
		...(remainingPct !== undefined ? { remainingPct } : {}),
		...(resetAt ? { resetAt } : {}),
		...(options?.errorMessage ? { errorMessage: options.errorMessage } : {}),
	});
}

function mergeLiveSignal(
	snapshot: ProviderQuotaSnapshot,
	evaluated: EvaluatedSignal | undefined,
): ProviderQuotaSnapshot {
	if (!evaluated) return snapshot;

	let status = snapshot.status;
	let resetAt = snapshot.resetAt;
	let errorMessage = snapshot.errorMessage;
	const planLabel = snapshot.planLabel ?? evaluated.tier;

	let limit = snapshot.limit;
	let used = snapshot.used;
	const latestLimit = evaluated.signal.latestQuota?.limit;
	const latestRemaining = evaluated.signal.latestQuota?.remaining;
	if (limit === undefined && used === undefined && latestLimit !== undefined) {
		limit = latestLimit;
		if (latestRemaining !== undefined) {
			used = Math.max(0, latestLimit - latestRemaining);
		}
	}

	if (evaluated.activeState === "exhausted") {
		status = "critical";
		resetAt = earliestResetAt([
			...(resetAt ? [{ resetAt }] : []),
			...(evaluated.resetAt ? [{ resetAt: evaluated.resetAt }] : []),
		]);
		errorMessage = fallbackSignalError("exhausted", evaluated.signal);
	} else if (evaluated.activeState === "rate_limited") {
		if (status !== "critical") {
			status = "warn";
		}
		errorMessage = fallbackSignalError("rate_limited", evaluated.signal);
	}

	return {
		...snapshot,
		status,
		...(planLabel ? { planLabel } : {}),
		...(used !== undefined ? { used } : {}),
		...(limit !== undefined ? { limit } : {}),
		...(resetAt ? { resetAt } : {}),
		...(errorMessage ? { errorMessage } : {}),
	};
}

/** Polls local `agy usage --json` and merges live Antigravity ACP 429/exhaustion signals. */
export async function fetchAntigravityAcpQuota(
	provider: ProviderConfig,
	deps?: AntigravityAcpDeps,
): Promise<ProviderQuotaSnapshot> {
	const nowMs = deps?.now ?? Date.now();
	const updatedAt = new Date(nowMs).toISOString();

	let rawSignal: unknown;
	try {
		rawSignal = deps?.readSignal ? deps.readSignal() : defaultReadSignal();
	} catch {
		rawSignal = undefined;
	}
	const evaluatedSignal = evaluateLiveSignal(rawSignal, nowMs);

	try {
		const stdout = deps?.execAgy ? await deps.execAgy() : await defaultExecAgy(deps?.signal);
		const baseSnapshot = parseAgyUsageOutput(provider, stdout, nowMs);
		return mergeLiveSignal(baseSnapshot, evaluatedSignal);
	} catch (error) {
		if (evaluatedSignal?.activeState) {
			return buildSignalOnlySnapshot(provider, evaluatedSignal, updatedAt, {
				status: evaluatedSignal.activeState === "exhausted" ? "critical" : "warn",
				errorMessage: fallbackSignalError(evaluatedSignal.activeState, evaluatedSignal.signal),
			});
		}
		if (evaluatedSignal?.isFreshOk) {
			return buildSignalOnlySnapshot(provider, evaluatedSignal, updatedAt);
		}
		const message = error instanceof Error ? error.message || error.name : String(error);
		return makeSnapshot(provider, updatedAt, {
			status: "error",
			errorMessage: message,
		});
	}
}
