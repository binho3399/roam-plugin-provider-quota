// Shared server-only helper utilities for provider quota adapters.
// Never import this file from web.tsx or other browser-side modules.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ProviderConfig, ProviderQuotaSnapshot, QuotaWindow } from "./contract.ts";
import { parseTimestampIso } from "./quota-format.ts";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type SnapshotRest = Omit<ProviderQuotaSnapshot, "providerId" | "name" | "adapter" | "updatedAt">;

export function makeSnapshot(config: ProviderConfig, updatedAt: string, rest: SnapshotRest): ProviderQuotaSnapshot {
	return {
		providerId: config.id,
		name: config.name,
		adapter: config.adapter,
		updatedAt,
		...rest,
	};
}

export type SignalOptions = {
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
};

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return undefined;
}

export function asNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

export function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function clampPct(value: number): number {
	return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

export function trimTrailingSlash(url: string): string {
	return url.trim().replace(/\/+$/, "");
}

/** Returns true for localhost, 127.0.0.0/8, and IPv6 loopback hostnames. */
export function isLoopbackHostname(hostname: string): boolean {
	const h = hostname.trim().toLowerCase();
	if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]") {
		return true;
	}
	const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
	if (!match) return false;
	return match.slice(1).every((part) => Number(part) <= 255);
}

/** Rejects insecure non-loopback http:// URLs before transmitting bearer credentials. */
export function assertSafeServerUrl(serverUrl: string): void {
	let parsed: URL;
	try {
		parsed = new URL(serverUrl);
	} catch {
		throw new Error(`Invalid serverUrl: "${serverUrl}"`);
	}
	if (parsed.protocol === "https:") return;
	if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) return;
	throw new Error(
		`Refusing to send credentials over insecure "${parsed.protocol}" to non-loopback host "${parsed.hostname}". Use https:// for remote servers.`,
	);
}

export function makeSignal(options: SignalOptions | undefined, defaultTimeoutMs: number): AbortSignal {
	const timeoutSignal = AbortSignal.timeout(options?.timeoutMs ?? defaultTimeoutMs);
	if (!options?.signal) return timeoutSignal;
	return AbortSignal.any([timeoutSignal, options.signal]);
}

export async function readJsonSafe(response: Response): Promise<unknown> {
	const text = await response.text();
	if (!text.trim()) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

export function expandHome(inputPath: string, homeDir = os.homedir()): string {
	const trimmed = inputPath.trim();
	if (trimmed === "~") return homeDir;
	if (trimmed.startsWith("~/")) {
		return path.join(homeDir, trimmed.slice(2));
	}
	return trimmed;
}

export type ParseBucketWindowOptions = {
	readonly id: string;
	readonly label: string;
	readonly bucket: Record<string, unknown>;
	readonly nowMs: number;
	readonly usedPct?: number;
	readonly clampRemainingNonNegative?: boolean;
	readonly requireNonNegativeCapacity?: boolean;
};

export function parseBucketQuotaWindow(options: ParseBucketWindowOptions): QuotaWindow {
	const { id, label, bucket, nowMs } = options;
	const remaining = asNumber(bucket.remaining);
	const capacity = asNumber(bucket.capacity);
	const limit =
		capacity !== undefined && (!options.requireNonNegativeCapacity || capacity >= 0) ? capacity : undefined;

	let usedPct: number | undefined;
	let remainingPct: number | undefined;
	if (options.usedPct !== undefined) {
		usedPct = options.usedPct;
		remainingPct = clampPct(100 - usedPct);
	} else {
		const usedPctRaw = asNumber(bucket.used_percent);
		usedPct = usedPctRaw !== undefined ? clampPct(usedPctRaw) : undefined;
		remainingPct = usedPct !== undefined ? clampPct(100 - usedPct) : undefined;
		if (remainingPct === undefined && remaining !== undefined && capacity !== undefined && capacity > 0) {
			remainingPct = clampPct((remaining / capacity) * 100);
			usedPct = clampPct(100 - remainingPct);
		}
	}

	const effectiveRemaining =
		remaining !== undefined ? (options.clampRemainingNonNegative ? Math.max(0, remaining) : remaining) : undefined;
	const used =
		limit !== undefined && effectiveRemaining !== undefined ? Math.max(0, limit - effectiveRemaining) : undefined;
	const resetAt = parseTimestampIso(bucket.resets_at ?? bucket.reset_at, nowMs, bucket.resets_in_seconds);

	return {
		id,
		label,
		...(usedPct !== undefined ? { usedPct } : {}),
		...(remainingPct !== undefined ? { remainingPct } : {}),
		...(used !== undefined ? { used } : {}),
		...(limit !== undefined ? { limit } : {}),
		...(resetAt !== undefined ? { resetAt } : {}),
	};
}

export function readJsonFileWithMtime(
	filePath: string,
): { readonly json: unknown; readonly mtimeMs: number } | undefined {
	try {
		const stat = fs.statSync(filePath);
		if (!stat.isFile()) return undefined;
		const raw = fs.readFileSync(filePath, "utf8");
		if (!raw.trim()) return undefined;
		return { json: JSON.parse(raw), mtimeMs: stat.mtimeMs };
	} catch {
		return undefined;
	}
}

export function readPiAgentAuthEntry(
	homeDir: string,
	providerKey: string,
): { readonly entry: Record<string, unknown>; readonly mtimeMs: number } | undefined {
	const filePath = path.join(homeDir, ".pi", "agent", "auth.json");
	const loaded = readJsonFileWithMtime(filePath);
	if (!loaded) return undefined;
	const root = asRecord(loaded.json);
	const entry = asRecord(root?.[providerKey]);
	if (!entry) return undefined;
	return { entry, mtimeMs: loaded.mtimeMs };
}
