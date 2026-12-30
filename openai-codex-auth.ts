// Server-only local OAuth credential reader for OpenAI / ChatGPT / Codex.
// Never import this file from web.tsx or quota-format.ts.

import * as os from "node:os";
import * as path from "node:path";
import { asRecord, asString, readJsonFileWithMtime, readPiAgentAuthEntry } from "./adapter-helpers.ts";

export type LocalOpenAiCodexAuth = {
	readonly accessToken: string;
	readonly accountId?: string;
	readonly source: string;
};

type Candidate = {
	readonly auth: LocalOpenAiCodexAuth;
	readonly expired: boolean;
	readonly mtimeMs: number;
};

function readPiAgentCandidate(homeDir: string, nowMs: number): Candidate | undefined {
	const loaded = readPiAgentAuthEntry(homeDir, "openai-codex");
	if (!loaded) return undefined;
	const accessToken = asString(loaded.entry.access);
	if (!accessToken) return undefined;
	const accountId = asString(loaded.entry.accountId);
	const expired =
		typeof loaded.entry.expires === "number" &&
		Number.isFinite(loaded.entry.expires) &&
		loaded.entry.expires <= nowMs;
	return {
		auth: {
			accessToken,
			...(accountId ? { accountId } : {}),
			source: "~/.pi/agent/auth.json",
		},
		expired,
		mtimeMs: loaded.mtimeMs,
	};
}

function isJwtExpired(token: string, nowMs: number): boolean | undefined {
	const parts = token.split(".");
	if (parts.length < 2 || !parts[1]) return undefined;
	try {
		const payloadJson = Buffer.from(parts[1], "base64url").toString("utf8");
		const payload = asRecord(JSON.parse(payloadJson));
		return typeof payload?.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1000 <= nowMs : undefined;
	} catch {
		return undefined;
	}
}

function readCodexCliCandidate(homeDir: string, nowMs: number): Candidate | undefined {
	const filePath = path.join(homeDir, ".codex", "auth.json");
	const loaded = readJsonFileWithMtime(filePath);
	if (!loaded) return undefined;
	const root = asRecord(loaded.json);
	if (!root || root.auth_mode === "api_key") return undefined;
	const tokens = asRecord(root.tokens);
	if (!tokens) return undefined;
	const accessToken = asString(tokens.access_token);
	if (!accessToken) return undefined;
	const accountId = asString(tokens.account_id);
	return {
		auth: {
			accessToken,
			...(accountId ? { accountId } : {}),
			source: "~/.codex/auth.json",
		},
		expired: isJwtExpired(accessToken, nowMs) ?? false,
		mtimeMs: loaded.mtimeMs,
	};
}

/**
 * Reads local OpenAI/ChatGPT Codex OAuth credentials on demand from
 * `~/.pi/agent/auth.json` and `~/.codex/auth.json`. Never logs or returns raw secrets in errors.
 */
export function readLocalOpenAiCodexAuth(options?: {
	readonly homeDir?: string;
	readonly nowMs?: number;
}): LocalOpenAiCodexAuth | undefined {
	const homeDir = options?.homeDir ?? os.homedir();
	const nowMs = options?.nowMs ?? Date.now();
	const candidates: Candidate[] = [];
	const piCandidate = readPiAgentCandidate(homeDir, nowMs);
	if (piCandidate) candidates.push(piCandidate);
	const codexCandidate = readCodexCliCandidate(homeDir, nowMs);
	if (codexCandidate) candidates.push(codexCandidate);

	if (candidates.length === 0) return undefined;
	if (candidates.length === 1) return candidates[0]?.auth;

	candidates.sort((a, b) => {
		if (a.expired !== b.expired) return a.expired ? 1 : -1;
		return b.mtimeMs - a.mtimeMs;
	});
	return candidates[0]?.auth;
}
