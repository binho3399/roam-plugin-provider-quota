// Server-only local OAuth credential reader for Claude / Anthropic.
// Never import this file from web.tsx or quota-format.ts.

import { execFile } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { asNumber, asRecord, asString, readJsonFileWithMtime, readPiAgentAuthEntry } from "./adapter-helpers.ts";
import { normalizeEpochMs } from "./quota-format.ts";

const execFileAsync = promisify(execFile);

export type LocalAnthropicAuth = {
	readonly accessToken: string;
	readonly source: string;
};

type Candidate = {
	readonly auth: LocalAnthropicAuth;
	readonly expired: boolean;
	readonly expiresMs?: number;
	readonly mtimeMs?: number;
	readonly sourcePriority: number;
};

function isAnthropicOAuthToken(token: string): boolean {
	return token.startsWith("sk-ant-oat");
}

function readPiAgentCandidate(homeDir: string, nowMs: number): Candidate | undefined {
	const loaded = readPiAgentAuthEntry(homeDir, "anthropic");
	if (!loaded || loaded.entry.type !== "oauth") return undefined;
	const accessToken = asString(loaded.entry.access);
	if (!accessToken || !isAnthropicOAuthToken(accessToken)) return undefined;
	const rawExpires = asNumber(loaded.entry.expires);
	const expiresMs = rawExpires !== undefined && rawExpires > 0 ? normalizeEpochMs(rawExpires) : undefined;
	const expired = expiresMs !== undefined && expiresMs <= nowMs;
	return {
		auth: {
			accessToken,
			source: "~/.pi/agent/auth.json",
		},
		expired,
		expiresMs,
		mtimeMs: loaded.mtimeMs,
		sourcePriority: 0,
	};
}

function parseClaudeOAuthPayload(
	payload: unknown,
	source: string,
	nowMs: number,
	mtimeMs: number | undefined,
	sourcePriority: number,
): Candidate | undefined {
	const root = asRecord(payload);
	const oauth = asRecord(root?.claudeAiOauth);
	if (!oauth) return undefined;
	const accessToken = asString(oauth.accessToken);
	if (!accessToken || !isAnthropicOAuthToken(accessToken)) return undefined;
	const rawExpires = asNumber(oauth.expiresAt);
	const expiresMs = rawExpires !== undefined && rawExpires > 0 ? normalizeEpochMs(rawExpires) : undefined;
	const expired = expiresMs !== undefined && expiresMs <= nowMs;
	return {
		auth: {
			accessToken,
			source,
		},
		expired,
		expiresMs,
		mtimeMs,
		sourcePriority,
	};
}

function readClaudeCredentialsCandidate(homeDir: string, nowMs: number): Candidate | undefined {
	const filePath = path.join(homeDir, ".claude", ".credentials.json");
	const loaded = readJsonFileWithMtime(filePath);
	if (!loaded) return undefined;
	return parseClaudeOAuthPayload(loaded.json, "~/.claude/.credentials.json", nowMs, loaded.mtimeMs, 0);
}

async function readMacOsKeychainRaw(): Promise<string | undefined> {
	if (process.platform !== "darwin") return undefined;
	try {
		const { stdout } = await execFileAsync(
			"security",
			["find-generic-password", "-s", "Claude Code-credentials", "-w"],
			{ timeout: 5_000, encoding: "utf8" },
		);
		const trimmed = stdout.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	} catch {
		return undefined;
	}
}

async function readKeychainCandidate(
	nowMs: number,
	readKeychain?: () => Promise<string | undefined>,
): Promise<Candidate | undefined> {
	let raw: string | undefined;
	try {
		raw = await (readKeychain ?? readMacOsKeychainRaw)();
	} catch {
		return undefined;
	}
	if (!raw || !raw.trim()) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		return parseClaudeOAuthPayload(parsed, "macOS Keychain (Claude Code-credentials)", nowMs, undefined, 1);
	} catch {
		return undefined;
	}
}

/**
 * Reads local Claude / Anthropic OAuth credentials on demand from
 * `~/.pi/agent/auth.json`, `~/.claude/.credentials.json`, and macOS Keychain.
 * Never logs or returns raw secrets in errors.
 */
export async function readLocalAnthropicAuth(options?: {
	readonly homeDir?: string;
	readonly nowMs?: number;
	readonly readKeychain?: () => Promise<string | undefined>;
}): Promise<LocalAnthropicAuth | undefined> {
	const homeDir = options?.homeDir ?? os.homedir();
	const nowMs = options?.nowMs ?? Date.now();
	const candidates: Candidate[] = [];

	const piCandidate = readPiAgentCandidate(homeDir, nowMs);
	if (piCandidate) candidates.push(piCandidate);

	const claudeCandidate = readClaudeCredentialsCandidate(homeDir, nowMs);
	if (claudeCandidate) candidates.push(claudeCandidate);

	const keychainCandidate = await readKeychainCandidate(nowMs, options?.readKeychain);
	if (keychainCandidate) candidates.push(keychainCandidate);

	if (candidates.length === 0) return undefined;
	if (candidates.length === 1) return candidates[0]?.auth;

	candidates.sort((a, b) => {
		if (a.expired !== b.expired) return a.expired ? 1 : -1;
		if (a.expiresMs !== undefined && b.expiresMs !== undefined) {
			if (b.expiresMs !== a.expiresMs) return b.expiresMs - a.expiresMs;
		} else if (a.expiresMs !== undefined || b.expiresMs !== undefined) {
			return a.expiresMs !== undefined ? -1 : 1;
		}
		if (a.mtimeMs !== undefined && b.mtimeMs !== undefined) {
			if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
		}
		return b.sourcePriority - a.sourcePriority;
	});
	return candidates[0]?.auth;
}
