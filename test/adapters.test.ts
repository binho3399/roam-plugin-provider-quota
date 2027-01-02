import assert from "node:assert/strict";
import { createCipheriv, createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
	assertSafeServerUrl,
	decryptChromeCookieValue,
	deriveChromeKey,
	type FetchLike,
	fetchAnthropicQuota,
	fetchAntigravityAcpQuota,
	fetchProviderQuota,
	mapTierToPlanLabel,
	parseAnthropicUsage,
	parseCustomHealthQuota,
	parseGeminiWeb2ApiQuota,
	parseOpenAiAdminCosts,
	parseOpenAiApiKeyBilling,
	parseOpenAiOauthUsage,
	parseOpenDesignCredits,
	parseRadiusQuota,
	redactLabel,
	resolveOpenDesignTarget,
} from "../adapters.ts";
import { readLocalAnthropicAuth } from "../anthropic-auth.ts";
import { DEFAULT_ANTHROPIC_URL, DEFAULT_ANTIGRAVITY_ACP_URL, type ProviderConfig } from "../contract.ts";
import { readLocalOpenAiCodexAuth } from "../openai-codex-auth.ts";
import { aggregateStatus, defaultBaseUrlFor, formatResetTime, statusFromRemainingPct } from "../quota-format.ts";

const NOW_MS = Date.parse("2026-12-28T12:00:00.000Z");

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function makeConfig(overrides: Partial<ProviderConfig> & Pick<ProviderConfig, "adapter">): ProviderConfig {
	return {
		id: "p-1",
		name: "Test Provider",
		baseUrl: "https://example.test",
		enabled: true,
		hasSecret: true,
		...overrides,
	};
}

test("defaultBaseUrlFor returns pure browser-safe defaults", () => {
	assert.equal(defaultBaseUrlFor("openai", "oauth"), "https://chatgpt.com");
	assert.equal(defaultBaseUrlFor("openai", "api-key"), "https://api.openai.com");
	assert.equal(defaultBaseUrlFor("openai", "admin-key"), "https://api.openai.com");
	assert.equal(defaultBaseUrlFor("anthropic"), DEFAULT_ANTHROPIC_URL);
	assert.equal(defaultBaseUrlFor("radius"), "https://api.radius.dev");
	assert.equal(defaultBaseUrlFor("gemini-web2api"), "http://127.0.0.1:18990");
	assert.equal(defaultBaseUrlFor("gemini-app2api"), "http://127.0.0.1:18989");
	assert.equal(defaultBaseUrlFor("antigravity-acp"), DEFAULT_ANTIGRAVITY_ACP_URL);
	assert.equal(defaultBaseUrlFor("custom-health"), "http://127.0.0.1:8083");
});

test("aggregateStatus orders critical > error > warn > ok > unknown", () => {
	assert.equal(aggregateStatus([]), "unknown");
	assert.equal(aggregateStatus(["unknown", "ok"]), "ok");
	assert.equal(aggregateStatus(["ok", "warn", "unknown"]), "warn");
	assert.equal(aggregateStatus(["warn", "error", "ok"]), "error");
	assert.equal(aggregateStatus(["error", "critical", "warn"]), "critical");
});

test("statusFromRemainingPct maps thresholds cleanly", () => {
	assert.equal(statusFromRemainingPct(undefined), "unknown");
	assert.equal(statusFromRemainingPct(Number.NaN), "unknown");
	assert.equal(statusFromRemainingPct(0), "critical");
	assert.equal(statusFromRemainingPct(-5), "critical");
	assert.equal(statusFromRemainingPct(19.9), "warn");
	assert.equal(statusFromRemainingPct(20), "ok");
	assert.equal(statusFromRemainingPct(100), "ok");
});

test("formatResetTime formats relative countdowns and supports localized labels", () => {
	assert.equal(formatResetTime(undefined, NOW_MS), "");
	assert.equal(formatResetTime("not-a-date", NOW_MS), "");
	assert.equal(formatResetTime("2026-12-28T11:59:00.000Z", NOW_MS), "now");
	assert.equal(formatResetTime("2026-12-28T12:00:30.000Z", NOW_MS), "in <1m");
	assert.equal(formatResetTime("2026-12-28T12:45:00.000Z", NOW_MS), "in 45m");
	assert.equal(formatResetTime("2026-12-28T14:15:00.000Z", NOW_MS), "in 2h 15m");
	assert.equal(formatResetTime("2026-12-28T15:00:00.000Z", NOW_MS), "in 3h");
	assert.equal(formatResetTime("2026-12-30T16:00:00.000Z", NOW_MS), "in 2d 4h");

	const deLabels = {
		soon: "in <1 Min.",
		minutes: (m: number) => `in ${m} Min.`,
		hours: (h: number) => `in ${h} Std.`,
		hoursMinutes: (h: number, m: number) => `in ${h} Std. ${m} Min.`,
		days: (d: number, h: number) => (h > 0 ? `in ${d} T. ${h} Std.` : `in ${d} T.`),
	};
	assert.equal(formatResetTime("2026-12-28T14:15:00.000Z", NOW_MS, deLabels), "in 2 Std. 15 Min.");
});

test("OpenAI OAuth parser & fetcher handle 5h + weekly windows", async () => {
	const cfg = makeConfig({
		adapter: "openai",
		name: "ChatGPT Pro",
		baseUrl: "https://chatgpt.com",
		authMode: "oauth",
	});
	const payload = {
		plan_type: "plus",
		rate_limit: {
			allowed: true,
			limit_reached: false,
			primary_window: {
				used_percent: 85,
				reset_at: Math.floor(Date.parse("2026-12-28T15:00:00.000Z") / 1000),
			},
			secondary_window: {
				used_percent: 30,
				reset_at: Math.floor(Date.parse("2027-01-02T00:00:00.000Z") / 1000),
			},
		},
	};

	const parsed = parseOpenAiOauthUsage(cfg, payload, NOW_MS);
	assert.equal(parsed.status, "warn");
	assert.equal(parsed.planLabel, "Plus");
	assert.equal(parsed.remainingPct, 15);
	assert.equal(parsed.resetAt, "2026-12-28T15:00:00.000Z");
	assert.equal(parsed.windows?.length, 2);
	assert.equal(parsed.windows?.[0]?.id, "5h");
	assert.equal(parsed.windows?.[0]?.label, "5h window");
	assert.equal(parsed.windows?.[0]?.remainingPct, 15);
	assert.equal(parsed.windows?.[1]?.id, "weekly");
	assert.equal(parsed.windows?.[1]?.label, "Weekly window");
	assert.equal(parsed.windows?.[1]?.remainingPct, 70);

	let requestedUrl = "";
	let authHeader = "";
	const mockFetch: FetchLike = async (input, init) => {
		requestedUrl = String(input);
		authHeader = (init?.headers as Record<string, string>)?.Authorization ?? "";
		return jsonResponse(payload);
	};

	const fetched = await fetchProviderQuota(cfg, "tok-secret", mockFetch, { nowMs: NOW_MS });
	assert.equal(requestedUrl, "https://chatgpt.com/backend-api/wham/usage");
	assert.equal(authHeader, "Bearer tok-secret");
	assert.equal(fetched.status, "warn");
	assert.equal(fetched.remainingPct, 15);
});

test("OpenAI OAuth auto-reads local auth with chatgpt-account-id, supports manual override, parses plan_type + limit_window_seconds, and formats 401 local error", async () => {
	const cfg = makeConfig({
		adapter: "openai",
		name: "ChatGPT / Codex",
		baseUrl: "https://chatgpt.com",
		authMode: "oauth",
		hasSecret: false,
	});

	const payload = {
		plan_type: "pro",
		rate_limit: {
			allowed: true,
			limit_reached: false,
			primary_window: {
				used_percent: 25,
				limit_window_seconds: 18_000,
				reset_after_seconds: 3600,
			},
			secondary_window: {
				used_percent: 40,
				limit_window_seconds: 604_800,
				reset_at: "2027-01-02T00:00:00.000Z",
			},
		},
	};

	// 1. Auto-reads local auth and forwards chatgpt-account-id + User-Agent
	let seenHeaders: Record<string, string> = {};
	const okFetch: FetchLike = async (_input, init) => {
		seenHeaders = (init?.headers as Record<string, string>) ?? {};
		return jsonResponse(payload);
	};
	const fromLocal = await fetchProviderQuota(cfg, undefined, okFetch, {
		nowMs: NOW_MS,
		readOpenAiLocalAuth: () => ({
			accessToken: "local-oauth-token",
			accountId: "acct-123",
			source: "~/.pi/agent/auth.json",
		}),
	});
	assert.equal(seenHeaders.Authorization, "Bearer local-oauth-token");
	assert.equal(seenHeaders["User-Agent"], "pi-roam-provider-quota");
	assert.equal(seenHeaders["chatgpt-account-id"], "acct-123");
	assert.equal(fromLocal.status, "ok");
	assert.equal(fromLocal.planLabel, "Pro");
	assert.equal(fromLocal.windows?.[0]?.label, "5h");
	assert.equal(fromLocal.windows?.[1]?.label, "Weekly");

	// 2. Daily limit_window_seconds and other plan_type labels
	const dailyTeam = parseOpenAiOauthUsage(
		cfg,
		{
			plan_type: "team",
			rate_limit: {
				primary_window: { used_percent: 10, limit_window_seconds: 86_400 },
			},
		},
		NOW_MS,
	);
	assert.equal(dailyTeam.planLabel, "Team");
	assert.equal(dailyTeam.windows?.[0]?.id, "daily");
	assert.equal(dailyTeam.windows?.[0]?.label, "Daily");
	assert.equal(
		parseOpenAiOauthUsage(cfg, { plan_type: "enterprise", rate_limit: {} }, NOW_MS).planLabel,
		"Enterprise",
	);
	assert.equal(parseOpenAiOauthUsage(cfg, { plan_type: "free", rate_limit: {} }, NOW_MS).planLabel, "Free");

	// 3. Manual secret overrides local auth and does not send chatgpt-account-id
	let localCalled = false;
	const fromManual = await fetchProviderQuota(cfg, "  manual-secret  ", okFetch, {
		nowMs: NOW_MS,
		readOpenAiLocalAuth: () => {
			localCalled = true;
			return { accessToken: "local-oauth-token", accountId: "acct-123", source: "~/.pi/agent/auth.json" };
		},
	});
	assert.equal(localCalled, false);
	assert.equal(seenHeaders.Authorization, "Bearer manual-secret");
	assert.equal(seenHeaders["chatgpt-account-id"], undefined);
	assert.equal(fromManual.status, "ok");

	// 4. Missing both secret and local auth returns helpful error
	const missingSnap = await fetchProviderQuota(cfg, undefined, okFetch, {
		nowMs: NOW_MS,
		readOpenAiLocalAuth: () => undefined,
	});
	assert.equal(missingSnap.status, "error");
	assert.equal(
		missingSnap.errorMessage,
		"Missing OpenAI OAuth token (configure in Settings or sign in via Codex CLI / Pi)",
	);

	// 5. 401 with local auth vs manual secret returns distinct messages
	const unauthFetch: FetchLike = async () => new Response("Unauthorized", { status: 401 });
	const local401 = await fetchProviderQuota(cfg, undefined, unauthFetch, {
		nowMs: NOW_MS,
		readOpenAiLocalAuth: () => ({ accessToken: "expired-local", source: "~/.codex/auth.json" }),
	});
	assert.equal(local401.status, "error");
	assert.equal(
		local401.errorMessage,
		"OpenAI OAuth token expired or rejected (HTTP 401) — re-authenticate via Codex CLI or Pi",
	);

	const manual401 = await fetchProviderQuota(cfg, "bad-manual", unauthFetch, { nowMs: NOW_MS });
	assert.equal(manual401.status, "error");
	assert.equal(manual401.errorMessage, "OpenAI OAuth token rejected (HTTP 401)");
});

test("parseOpenAiOauthUsage produces unique window ids when primary and secondary map to the same duration bucket", () => {
	const cfg = makeConfig({
		adapter: "openai",
		name: "ChatGPT / Codex",
		baseUrl: "https://chatgpt.com",
		authMode: "oauth",
	});

	const parsed = parseOpenAiOauthUsage(
		cfg,
		{
			plan_type: "pro",
			rate_limit: {
				allowed: true,
				limit_reached: false,
				primary_window: {
					used_percent: 20,
					limit_window_seconds: 18_000,
					reset_after_seconds: 3600,
				},
				secondary_window: {
					used_percent: 50,
					limit_window_seconds: 18_000,
					reset_after_seconds: 7200,
				},
			},
		},
		NOW_MS,
	);

	assert.equal(parsed.windows?.length, 2);
	const ids = parsed.windows?.map((w) => w.id) ?? [];
	assert.ok(ids[0] && ids[1]);
	assert.notEqual(ids[0], ids[1]);
	assert.equal(new Set(ids).size, 2);
});

test("readLocalOpenAiCodexAuth prefers non-expired candidate, skips api_key mode, and breaks ties by mtime", () => {
	const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "roam-codex-auth-"));
	try {
		assert.equal(readLocalOpenAiCodexAuth({ homeDir: tmpHome, nowMs: NOW_MS }), undefined);

		const piDir = path.join(tmpHome, ".pi", "agent");
		const codexDir = path.join(tmpHome, ".codex");
		fs.mkdirSync(piDir, { recursive: true });
		fs.mkdirSync(codexDir, { recursive: true });

		const piFile = path.join(piDir, "auth.json");
		const codexFile = path.join(codexDir, "auth.json");

		// Codex in api_key mode is skipped; Pi expired is still returned when it is the only valid candidate
		fs.writeFileSync(
			codexFile,
			JSON.stringify({ auth_mode: "api_key", tokens: { access_token: "should-skip", account_id: "x" } }),
		);
		fs.writeFileSync(
			piFile,
			JSON.stringify({ "openai-codex": { access: "pi-expired", accountId: "pi-acct", expires: NOW_MS - 1000 } }),
		);
		const onlyPi = readLocalOpenAiCodexAuth({ homeDir: tmpHome, nowMs: NOW_MS });
		assert.equal(onlyPi?.accessToken, "pi-expired");
		assert.equal(onlyPi?.accountId, "pi-acct");

		// Valid Codex OAuth is preferred over expired Pi even if Pi has newer mtime
		fs.writeFileSync(
			codexFile,
			JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "codex-tok", account_id: "codex-acct" } }),
		);
		fs.utimesSync(codexFile, new Date(NOW_MS - 60_000), new Date(NOW_MS - 60_000));
		fs.utimesSync(piFile, new Date(NOW_MS), new Date(NOW_MS));
		const preferNonExpired = readLocalOpenAiCodexAuth({ homeDir: tmpHome, nowMs: NOW_MS });
		assert.equal(preferNonExpired?.accessToken, "codex-tok");
		assert.equal(preferNonExpired?.accountId, "codex-acct");

		// When both are non-expired, newer mtime wins
		fs.writeFileSync(
			piFile,
			JSON.stringify({ "openai-codex": { access: "pi-fresh", accountId: "pi-acct-2", expires: NOW_MS + 60_000 } }),
		);
		fs.utimesSync(codexFile, new Date(NOW_MS - 10_000), new Date(NOW_MS - 10_000));
		fs.utimesSync(piFile, new Date(NOW_MS), new Date(NOW_MS));
		const newerPi = readLocalOpenAiCodexAuth({ homeDir: tmpHome, nowMs: NOW_MS });
		assert.equal(newerPi?.accessToken, "pi-fresh");
		assert.equal(newerPi?.accountId, "pi-acct-2");
	} finally {
		fs.rmSync(tmpHome, { recursive: true, force: true });
	}
});

test("OpenAI API-key mode parses billing subscription + usage and handles 403 scope error", async () => {
	const cfg = makeConfig({ adapter: "openai", baseUrl: "https://api.openai.com", authMode: "api-key" });

	const parsed = parseOpenAiApiKeyBilling(
		cfg,
		{ hard_limit_usd: 120, plan: { title: "Pay-as-you-go" } },
		{ total_usage: 3000 },
		NOW_MS,
	);
	assert.equal(parsed.status, "ok");
	assert.equal(parsed.used, 30);
	assert.equal(parsed.limit, 120);
	assert.equal(parsed.balanceUsd, 90);
	assert.equal(parsed.remainingPct, 75);

	const forbiddenFetch: FetchLike = async () => jsonResponse({ error: "forbidden" }, 403);
	const errSnap = await fetchProviderQuota(cfg, "sk-test", forbiddenFetch, { nowMs: NOW_MS });
	assert.equal(errSnap.status, "error");
	assert.match(errSnap.errorMessage ?? "", /403/);
	assert.match(errSnap.errorMessage ?? "", /scope|session|admin/i);
});

test("OpenAI admin-key mode sums MTD organization costs and handles 403", async () => {
	const cfg = makeConfig({ adapter: "openai", baseUrl: "https://api.openai.com", authMode: "admin-key" });
	const costsPayload = {
		data: [
			{ results: [{ amount: { value: 12.34, currency: "usd" } }, { amount: { value: "5.16", currency: "usd" } }] },
			{ results: [{ amount: { value: 2.5, currency: "usd" } }] },
		],
	};

	const parsed = parseOpenAiAdminCosts(cfg, costsPayload, NOW_MS);
	assert.equal(parsed.status, "ok");
	assert.equal(parsed.used, 20);
	assert.equal(parsed.limit, undefined);
	assert.equal(parsed.updatedAt, new Date(NOW_MS).toISOString());

	let requestedUrl = "";
	let authHeader = "";
	const okFetch: FetchLike = async (input, init) => {
		requestedUrl = String(input);
		authHeader = (init?.headers as Record<string, string>)?.Authorization ?? "";
		return jsonResponse(costsPayload);
	};
	const fetched = await fetchProviderQuota(cfg, "sk-admin-secret", okFetch, { nowMs: NOW_MS });
	const expectedStart = Math.floor(Date.UTC(2026, 11, 1) / 1000);
	assert.equal(
		requestedUrl,
		`https://api.openai.com/v1/organization/costs?start_time=${expectedStart}&bucket_width=1d&limit=31`,
	);
	assert.equal(authHeader, "Bearer sk-admin-secret");
	assert.equal(fetched.status, "ok");
	assert.equal(fetched.used, 20);

	const forbiddenFetch: FetchLike = async () => jsonResponse({ error: "forbidden" }, 403);
	const errSnap = await fetchProviderQuota(cfg, "sk-admin-secret", forbiddenFetch, { nowMs: NOW_MS });
	assert.equal(errSnap.status, "error");
	assert.match(errSnap.errorMessage ?? "", /403/);
});

test("Radius adapter normalizes balance/usage and degrades gracefully on 404/401", async () => {
	const cfg = makeConfig({ adapter: "radius", baseUrl: "https://api.radius.dev" });

	const parsed = parseRadiusQuota(
		cfg,
		{ balance_usd: 18.5, used_usd: 81.5, limit_usd: 100, reset_at: "2027-01-01T00:00:00.000Z", tier: "Pro" },
		NOW_MS,
	);
	assert.equal(parsed.status, "warn");
	assert.equal(parsed.balanceUsd, 18.5);
	assert.equal(parsed.remainingPct, 18.5);
	assert.equal(parsed.resetAt, "2027-01-01T00:00:00.000Z");

	const notFoundFetch: FetchLike = async () => new Response("Not found", { status: 404 });
	const unknownSnap = await fetchProviderQuota(cfg, "rad-token", notFoundFetch, { nowMs: NOW_MS });
	assert.equal(unknownSnap.status, "unknown");
	assert.match(unknownSnap.errorMessage ?? "", /404/);

	const unauthFetch: FetchLike = async () => new Response("Unauthorized", { status: 401 });
	const unauthSnap = await fetchProviderQuota(cfg, "rad-token", unauthFetch, { nowMs: NOW_MS });
	assert.equal(unauthSnap.status, "error");
	assert.match(unauthSnap.errorMessage ?? "", /401/);
});

test("custom-health adapter parses liveness + /admin/api/quota, errors on 401/403, keeps ok on 404", async () => {
	const cfg = makeConfig({
		adapter: "custom-health",
		name: "gemini-web2api-go",
		baseUrl: "http://127.0.0.1:8083",
		hasSecret: false,
		checkQuota: true,
	});

	const liveness = { status: "ok", version: "1.4.2", models: ["gemini-2.5-pro", "gemini-2.5-flash"] };
	const quota = {
		accounts: [
			{
				name: "primary",
				buckets: [
					{ window: "5h", used_percent: 40, remaining: 60, capacity: 100, resets_in_seconds: 3600 },
					{
						window: "weekly",
						used_percent: 85,
						remaining: 15,
						capacity: 100,
						resets_at: "2027-01-03T00:00:00.000Z",
					},
				],
			},
		],
	};

	const parsed = parseCustomHealthQuota(cfg, quota, NOW_MS);
	assert.equal(parsed.status, "warn");
	assert.equal(parsed.remainingPct, 15);
	assert.equal(parsed.resetAt, "2026-12-28T13:00:00.000Z");
	assert.equal(parsed.windows?.length, 2);

	// Unauthenticated open admin mode sends no Authorization header
	let sawAuthOnQuota = false;
	const openAdminFetch: FetchLike = async (input, init) => {
		const url = String(input);
		if (url.endsWith("/admin/api/quota")) {
			sawAuthOnQuota = Boolean((init?.headers as Record<string, string>)?.Authorization);
			return jsonResponse(quota);
		}
		return jsonResponse(liveness);
	};
	const openSnap = await fetchProviderQuota(cfg, undefined, openAdminFetch, { nowMs: NOW_MS });
	assert.equal(sawAuthOnQuota, false);
	assert.equal(openSnap.status, "warn");
	assert.equal(openSnap.remainingPct, 15);

	// 401 on /admin/api/quota returns status: "error" with clear errorMessage
	const unauthFetch: FetchLike = async (input) => {
		if (String(input).endsWith("/admin/api/quota")) return new Response("Unauthorized", { status: 401 });
		return jsonResponse(liveness);
	};
	const unauthSnap = await fetchProviderQuota(cfg, undefined, unauthFetch, { nowMs: NOW_MS });
	assert.equal(unauthSnap.status, "error");
	assert.match(unauthSnap.errorMessage ?? "", /401/);
	assert.match(unauthSnap.errorMessage ?? "", /admin secret/i);

	// 403 on /admin/api/quota returns status: "error" with clear errorMessage
	const forbiddenFetch: FetchLike = async (input) => {
		if (String(input).endsWith("/admin/api/quota")) return new Response("Forbidden", { status: 403 });
		return jsonResponse(liveness);
	};
	const forbiddenSnap = await fetchProviderQuota(cfg, undefined, forbiddenFetch, { nowMs: NOW_MS });
	assert.equal(forbiddenSnap.status, "error");
	assert.match(forbiddenSnap.errorMessage ?? "", /403/);
	assert.match(forbiddenSnap.errorMessage ?? "", /admin secret/i);

	// 404 on /admin/api/quota keeps liveness status: "ok"
	const notFoundFetch: FetchLike = async (input) => {
		if (String(input).endsWith("/admin/api/quota")) return new Response("Not Found", { status: 404 });
		return jsonResponse(liveness);
	};
	const notFoundSnap = await fetchProviderQuota(cfg, undefined, notFoundFetch, { nowMs: NOW_MS });
	assert.equal(notFoundSnap.status, "ok");
	assert.equal(notFoundSnap.errorMessage, undefined);
});

test("gemini-web2api URL safety and tier mapping", () => {
	assert.doesNotThrow(() => assertSafeServerUrl("https://gemini.example.com"));
	assert.doesNotThrow(() => assertSafeServerUrl("http://127.0.0.1:18990"));
	assert.doesNotThrow(() => assertSafeServerUrl("http://127.10.20.30:8080"));
	assert.doesNotThrow(() => assertSafeServerUrl("http://localhost:18990"));
	assert.doesNotThrow(() => assertSafeServerUrl("http://[::1]:18990"));

	assert.throws(() => assertSafeServerUrl("http://192.168.1.5:18990"), /insecure/i);
	assert.throws(() => assertSafeServerUrl("http://example.com:18990"), /insecure/i);
	assert.throws(() => assertSafeServerUrl("not-a-url"), /Invalid serverUrl/i);

	assert.equal(mapTierToPlanLabel(-1), "Workspace");
	assert.equal(mapTierToPlanLabel(1), "Free");
	assert.equal(mapTierToPlanLabel(2), "Pro");
	assert.equal(mapTierToPlanLabel(6), "Ultra");
	assert.equal(mapTierToPlanLabel(4), "Pro");
	assert.equal(mapTierToPlanLabel(0), "Web");
	assert.equal(mapTierToPlanLabel(undefined), "Web");
	assert.equal(mapTierToPlanLabel(undefined, "My Ultra account"), "Ultra");
	assert.equal(mapTierToPlanLabel(undefined, "Team workspace"), "Workspace");
});

test("gemini-web2api parser handles multi-account buckets, overage credits, Workspace 1007, and actionable errors", () => {
	const cfg = makeConfig({
		adapter: "gemini-web2api",
		name: "Gemini Web2API",
		baseUrl: "http://127.0.0.1:18990",
		hasSecret: false,
	});

	const payload = {
		accounts: [
			{
				id: 1,
				label: "ultra@example.com",
				tier: 6,
				buckets: [
					{ kind: 1, window: "5h", used_percent: 25, remaining: 75, capacity: 100, resets_in_seconds: 3600 },
					{ kind: 2, window: "weekly", used_ratio: 0.85, resets_at: "2027-01-02T00:00:00.000Z" },
					{ kind: 6, window: "overage_credits", remaining: 120, capacity: 200, used_percent: 40 },
				],
			},
			{
				id: 2,
				label: "corp@workspace.test",
				tier: 2,
				error: "quota error 1007: workspace account not supported",
			},
			{
				id: 3,
				label: "expired@example.com",
				tier: 2,
				error: "SNlM0e missing: not signed in",
			},
			{
				id: 4,
				label: "cooling@example.com",
				tier: 1,
				error: "bound proxy #7 unavailable (cooling)",
			},
		],
	};

	const parsed = parseGeminiWeb2ApiQuota(cfg, payload, NOW_MS);
	assert.equal(parsed.status, "error");
	assert.equal(parsed.remainingPct, 15);
	assert.equal(parsed.resetAt, "2026-12-28T13:00:00.000Z");
	assert.equal(parsed.accounts?.length, 4);

	const acc1 = parsed.accounts?.[0];
	assert.equal(acc1?.planLabel, "Ultra");
	assert.equal(acc1?.status, "warn");
	assert.equal(acc1?.remainingPct, 15);
	assert.equal(acc1?.overageCreditsRemaining, 120);
	assert.equal(acc1?.windows?.length, 3);
	assert.equal(acc1?.windows?.[2]?.label, "Overage credits");

	const acc2 = parsed.accounts?.[1];
	assert.equal(acc2?.planLabel, "Workspace");
	assert.equal(acc2?.status, "ok");
	assert.deepEqual(acc2?.windows, []);
	assert.equal(acc2?.errorMessage, undefined);

	const acc3 = parsed.accounts?.[2];
	assert.equal(acc3?.status, "error");
	assert.equal(
		acc3?.errorMessage,
		"Google session expired. Sign in again in this account's Firefox profile, then sync.",
	);

	const acc4 = parsed.accounts?.[3];
	assert.equal(acc4?.status, "error");
	assert.equal(
		acc4?.errorMessage,
		"Paused: proxy #7 is cooling down after repeated failures. It resumes automatically.",
	);
});

test("parseGeminiWeb2ApiQuota does not mark account critical when 5h/weekly are healthy and only overage_credits is exhausted", () => {
	const cfg = makeConfig({
		adapter: "gemini-web2api",
		name: "Gemini Web2API",
		baseUrl: "http://127.0.0.1:18990",
		hasSecret: false,
	});

	const parsed = parseGeminiWeb2ApiQuota(
		cfg,
		{
			accounts: [
				{
					id: 1,
					label: "healthy@example.com",
					tier: 6,
					buckets: [
						{ kind: 1, window: "5h", used_percent: 20, remaining: 80, capacity: 100, resets_in_seconds: 3600 },
						{
							kind: 2,
							window: "weekly",
							used_percent: 30,
							remaining: 70,
							capacity: 100,
							resets_in_seconds: 86_400,
						},
						{ kind: 6, window: "overage_credits", remaining: 0, capacity: 100, used_percent: 100 },
					],
				},
			],
		},
		NOW_MS,
	);

	const acc = parsed.accounts?.[0];
	assert.ok(acc);
	assert.notEqual(acc.status, "critical");
	assert.equal(acc.status, "ok");
	assert.equal(acc.remainingPct, 70);
	assert.equal(acc.overageCreditsRemaining, 0);
	assert.notEqual(parsed.status, "critical");
	assert.equal(parsed.status, "ok");
	assert.equal(parsed.remainingPct, 70);
});

test("gemini-web2api fetcher resolves secret vs disk token, blocks insecure http, and parses JSON error detail", async () => {
	const cfg = makeConfig({
		adapter: "gemini-web2api",
		name: "Gemini Local",
		baseUrl: "http://127.0.0.1:18990",
		adminTokenPath: "~/.gemini-web2api-go/custom-token.txt",
		hasSecret: false,
	});
	const okPayload = {
		accounts: [
			{
				id: 1,
				label: "main@example.com",
				tier: 2,
				buckets: [{ kind: 1, window: "5h", used_percent: 20, resets_in_seconds: 1800 }],
			},
		],
	};

	// 1. Falls back to disk token via readToken when secret is empty
	let seenPath = "";
	let seenAuth = "";
	let seenUrl = "";
	const diskToken = "disk-admin-token-secret";
	const okFetch: FetchLike = async (input, init) => {
		seenUrl = String(input);
		seenAuth = (init?.headers as Record<string, string>)?.Authorization ?? "";
		return jsonResponse(okPayload);
	};
	const fromDisk = await fetchProviderQuota(cfg, undefined, okFetch, {
		nowMs: NOW_MS,
		readToken: (p) => {
			seenPath = p;
			return diskToken;
		},
	});
	assert.equal(seenPath, "~/.gemini-web2api-go/custom-token.txt");
	assert.equal(seenUrl, "http://127.0.0.1:18990/admin/api/quota");
	assert.equal(seenAuth, "Bearer disk-admin-token-secret");
	assert.equal(fromDisk.status, "ok");
	assert.equal(fromDisk.remainingPct, 80);
	assert.equal(JSON.stringify(fromDisk).includes(diskToken), false);

	// 2. Prefers explicit secret over disk token
	let diskCalled = false;
	const fromSecret = await fetchProviderQuota(cfg, "  override-secret  ", okFetch, {
		nowMs: NOW_MS,
		readToken: () => {
			diskCalled = true;
			return diskToken;
		},
	});
	assert.equal(diskCalled, false);
	assert.equal(seenAuth, "Bearer override-secret");
	assert.equal(fromSecret.status, "ok");

	// 3. Rejects non-loopback http:// before calling fetch
	let fetchCalled = false;
	const insecureCfg = makeConfig({
		adapter: "gemini-web2api",
		baseUrl: "http://10.0.0.5:18990",
	});
	const insecureSnap = await fetchProviderQuota(
		insecureCfg,
		"tok",
		async () => {
			fetchCalled = true;
			return jsonResponse(okPayload);
		},
		{ nowMs: NOW_MS },
	);
	assert.equal(fetchCalled, false);
	assert.equal(insecureSnap.status, "error");
	assert.match(insecureSnap.errorMessage ?? "", /insecure/i);

	// 4. Extracts JSON error detail on HTTP failure
	const errFetch: FetchLike = async () => jsonResponse({ error: "invalid admin token" }, 401);
	const errSnap = await fetchProviderQuota(cfg, "bad-tok", errFetch, { nowMs: NOW_MS });
	assert.equal(errSnap.status, "error");
	assert.equal(errSnap.errorMessage, "Quota endpoint failed: invalid admin token");
});

test("fetchProviderQuota rejects non-loopback http:// URLs for openai, radius, and custom-health (with secret) without invoking fetchFn", async () => {
	const cases: ReadonlyArray<{
		readonly label: string;
		readonly config: ProviderConfig;
		readonly secret: string | undefined;
	}> = [
		{
			label: "openai oauth",
			config: makeConfig({
				adapter: "openai",
				authMode: "oauth",
				baseUrl: "http://192.168.1.20:8080",
			}),
			secret: "oauth-secret",
		},
		{
			label: "openai api-key",
			config: makeConfig({
				adapter: "openai",
				authMode: "api-key",
				baseUrl: "http://example.com",
			}),
			secret: "sk-secret",
		},
		{
			label: "openai admin-key",
			config: makeConfig({
				adapter: "openai",
				authMode: "admin-key",
				baseUrl: "http://example.com",
			}),
			secret: "sk-admin-secret",
		},
		{
			label: "radius",
			config: makeConfig({
				adapter: "radius",
				baseUrl: "http://10.0.0.12:8080",
			}),
			secret: "rad-secret",
		},
		{
			label: "custom-health with secret",
			config: makeConfig({
				adapter: "custom-health",
				baseUrl: "http://192.168.1.50:8083",
				checkQuota: true,
			}),
			secret: "admin-secret",
		},
	];

	for (const { label, config, secret } of cases) {
		let fetchCalled = false;
		const failFetch: FetchLike = async () => {
			fetchCalled = true;
			return jsonResponse({});
		};
		const snap = await fetchProviderQuota(config, secret, failFetch, { nowMs: NOW_MS });
		assert.equal(fetchCalled, false, `${label} should not invoke fetchFn`);
		assert.equal(snap.status, "error", `${label} should return error snapshot`);
		assert.match(snap.errorMessage ?? "", /insecure/i, `${label} error should mention insecure URL`);
	}
});

test("readLocalOpenAiCodexAuth decodes base64url JWT exp claim in ~/.codex/auth.json", () => {
	const makeJwt = (expSeconds: number): string => {
		const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
		const payload = Buffer.from(JSON.stringify({ sub: "user-1", exp: expSeconds })).toString("base64url");
		return `${header}.${payload}.signature`;
	};

	const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "roam-codex-jwt-"));
	try {
		const piDir = path.join(tmpHome, ".pi", "agent");
		const codexDir = path.join(tmpHome, ".codex");
		fs.mkdirSync(piDir, { recursive: true });
		fs.mkdirSync(codexDir, { recursive: true });

		const piFile = path.join(piDir, "auth.json");
		const codexFile = path.join(codexDir, "auth.json");

		const expiredJwt = makeJwt(Math.floor((NOW_MS - 60_000) / 1000));
		fs.writeFileSync(
			codexFile,
			JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: expiredJwt, account_id: "codex-expired" } }),
		);
		fs.writeFileSync(
			piFile,
			JSON.stringify({
				"openai-codex": { access: "pi-valid-tok", accountId: "pi-valid", expires: NOW_MS + 300_000 },
			}),
		);
		// Give Codex a newer mtime to verify JWT exp beats mtime tie-breaking
		fs.utimesSync(piFile, new Date(NOW_MS - 30_000), new Date(NOW_MS - 30_000));
		fs.utimesSync(codexFile, new Date(NOW_MS), new Date(NOW_MS));

		const chosen = readLocalOpenAiCodexAuth({ homeDir: tmpHome, nowMs: NOW_MS });
		assert.equal(chosen?.accessToken, "pi-valid-tok");
		assert.equal(chosen?.accountId, "pi-valid");
		assert.equal(chosen?.source, "~/.pi/agent/auth.json");
	} finally {
		fs.rmSync(tmpHome, { recursive: true, force: true });
	}
});

const SAMPLE_AGY_USAGE_JSON = JSON.stringify({
	status: "SUCCESS",
	command: {
		name: "usage",
		data: {
			groups: [
				{
					name: "Gemini Models",
					buckets: [
						{
							id: "gemini-weekly",
							name: "Weekly Limit Remaining",
							window: "weekly",
							remaining_fraction: 0.99,
							reset_time: "2027-01-04T09:25:38Z",
						},
						{
							id: "gemini-5h",
							name: "5-Hour Limit Remaining",
							window: "5h",
							remaining_fraction: 1.0,
							reset_time: "2026-12-28T17:00:00Z",
						},
					],
				},
				{
					name: "Claude / GPT",
					buckets: [
						{
							id: "claude-5h",
							name: "5-Hour Limit Remaining",
							window: "5h",
							remaining_fraction: 0.45,
							reset_time: "2026-12-28T15:00:00Z",
						},
					],
				},
			],
		},
	},
});

test("antigravity-acp parses agy usage --json groups, buckets, and merges latestQuota tier", async () => {
	const cfg = makeConfig({
		adapter: "antigravity-acp",
		name: "Antigravity ACP",
		baseUrl: DEFAULT_ANTIGRAVITY_ACP_URL,
		hasSecret: false,
	});

	const snap = await fetchAntigravityAcpQuota(cfg, {
		now: NOW_MS,
		execAgy: async () => SAMPLE_AGY_USAGE_JSON,
		readSignal: () => ({
			version: 1,
			updatedAt: new Date(NOW_MS - 60_000).toISOString(),
			state: "ok",
			latestQuota: { tier: "Ultra" },
		}),
	});

	assert.equal(snap.status, "ok");
	assert.equal(snap.planLabel, "Ultra");
	assert.equal(snap.remainingPct, 45);
	assert.equal(snap.resetAt, "2026-12-28T15:00:00.000Z");
	assert.equal(snap.accounts?.length, 2);

	const gemini = snap.accounts?.[0];
	assert.equal(gemini?.id, "gemini-models");
	assert.equal(gemini?.label, "Gemini Models");
	assert.equal(gemini?.status, "ok");
	assert.equal(gemini?.remainingPct, 99);
	assert.equal(gemini?.windows?.length, 2);
	assert.equal(gemini?.windows?.[0]?.label, "Weekly");
	assert.equal(gemini?.windows?.[0]?.remainingPct, 99);
	assert.equal(gemini?.windows?.[0]?.usedPct, 1);
	assert.equal(gemini?.windows?.[1]?.label, "5h");
	assert.equal(gemini?.windows?.[1]?.remainingPct, 100);

	const claude = snap.accounts?.[1];
	assert.equal(claude?.id, "claude-gpt");
	assert.equal(claude?.remainingPct, 45);

	// Also verify dispatch via fetchProviderQuota
	const viaDispatch = await fetchProviderQuota(cfg, undefined, fetch, {
		nowMs: NOW_MS,
		execAgy: async () => SAMPLE_AGY_USAGE_JSON,
		readAntigravitySignal: () => undefined,
	});
	assert.equal(viaDispatch.status, "ok");
	assert.equal(viaDispatch.remainingPct, 45);
});

test("antigravity-acp merges active exhausted signal (future resetAt or recent without resetAt)", async () => {
	const cfg = makeConfig({
		adapter: "antigravity-acp",
		name: "Antigravity ACP",
		baseUrl: DEFAULT_ANTIGRAVITY_ACP_URL,
		hasSecret: false,
	});

	const withFutureReset = await fetchAntigravityAcpQuota(cfg, {
		now: NOW_MS,
		execAgy: async () => SAMPLE_AGY_USAGE_JSON,
		readSignal: () => ({
			version: 1,
			updatedAt: new Date(NOW_MS - 45 * 60_000).toISOString(),
			state: "exhausted",
			resetAt: "2026-12-28T13:30:00.000Z",
			errorMessage: "Quota exhausted for gemini-3-pro",
			latestQuota: { tier: "Pro" },
		}),
	});
	assert.equal(withFutureReset.status, "critical");
	assert.equal(withFutureReset.resetAt, "2026-12-28T13:30:00.000Z");
	assert.equal(withFutureReset.errorMessage, "Quota exhausted for gemini-3-pro");
	assert.equal(withFutureReset.planLabel, "Pro");

	const recentNoReset = await fetchAntigravityAcpQuota(cfg, {
		now: NOW_MS,
		execAgy: async () => SAMPLE_AGY_USAGE_JSON,
		readSignal: () => ({
			version: 1,
			updatedAt: new Date(NOW_MS - 15 * 60_000).toISOString(),
			state: "exhausted",
			reason: "quota_exceeded",
		}),
	});
	assert.equal(recentNoReset.status, "critical");
	assert.equal(recentNoReset.resetAt, "2026-12-28T15:00:00.000Z");
	assert.match(recentNoReset.errorMessage ?? "", /quota_exceeded/i);
});

test("antigravity-acp escalates active rate_limited to warn and preserves critical", async () => {
	const cfg = makeConfig({
		adapter: "antigravity-acp",
		name: "Antigravity ACP",
		baseUrl: DEFAULT_ANTIGRAVITY_ACP_URL,
		hasSecret: false,
	});

	const escalated = await fetchAntigravityAcpQuota(cfg, {
		now: NOW_MS,
		execAgy: async () => SAMPLE_AGY_USAGE_JSON,
		readSignal: () => ({
			version: 1,
			updatedAt: new Date(NOW_MS - 5 * 60_000).toISOString(),
			state: "rate_limited",
			errorMessage: "HTTP 429 Too Many Requests",
		}),
	});
	assert.equal(escalated.status, "warn");
	assert.equal(escalated.errorMessage, "HTTP 429 Too Many Requests");

	const zeroUsageJson = JSON.stringify({
		status: "SUCCESS",
		command: {
			name: "usage",
			data: {
				groups: [
					{
						name: "Gemini Models",
						buckets: [{ id: "g-5h", window: "5h", remaining_fraction: 0, reset_time: "2026-12-28T14:00:00Z" }],
					},
				],
			},
		},
	});
	const staysCritical = await fetchAntigravityAcpQuota(cfg, {
		now: NOW_MS,
		execAgy: async () => zeroUsageJson,
		readSignal: () => ({
			version: 1,
			updatedAt: new Date(NOW_MS - 2 * 60_000).toISOString(),
			state: "rate_limited",
			errorMessage: "HTTP 429",
		}),
	});
	assert.equal(staysCritical.status, "critical");
	assert.equal(staysCritical.errorMessage, "HTTP 429");
});

test("antigravity-acp ignores stale exhausted and rate_limited signals", async () => {
	const cfg = makeConfig({
		adapter: "antigravity-acp",
		name: "Antigravity ACP",
		baseUrl: DEFAULT_ANTIGRAVITY_ACP_URL,
		hasSecret: false,
	});

	const pastReset = await fetchAntigravityAcpQuota(cfg, {
		now: NOW_MS,
		execAgy: async () => SAMPLE_AGY_USAGE_JSON,
		readSignal: () => ({
			version: 1,
			updatedAt: new Date(NOW_MS - 5 * 60_000).toISOString(),
			state: "exhausted",
			resetAt: new Date(NOW_MS - 1_000).toISOString(),
			errorMessage: "Old exhaustion",
		}),
	});
	assert.equal(pastReset.status, "ok");
	assert.equal(pastReset.errorMessage, undefined);

	const staleExhausted = await fetchAntigravityAcpQuota(cfg, {
		now: NOW_MS,
		execAgy: async () => SAMPLE_AGY_USAGE_JSON,
		readSignal: () => ({
			version: 1,
			updatedAt: new Date(NOW_MS - 31 * 60_000).toISOString(),
			state: "exhausted",
			errorMessage: "Stale exhaustion",
		}),
	});
	assert.equal(staleExhausted.status, "ok");
	assert.equal(staleExhausted.errorMessage, undefined);

	const staleRateLimited = await fetchAntigravityAcpQuota(cfg, {
		now: NOW_MS,
		execAgy: async () => SAMPLE_AGY_USAGE_JSON,
		readSignal: () => ({
			version: 1,
			updatedAt: new Date(NOW_MS - 11 * 60_000).toISOString(),
			state: "rate_limited",
			errorMessage: "Stale 429",
		}),
	});
	assert.equal(staleRateLimited.status, "ok");
	assert.equal(staleRateLimited.errorMessage, undefined);
});

test("antigravity-acp handles agy CLI failure with and without active live signal", async () => {
	const cfg = makeConfig({
		adapter: "antigravity-acp",
		name: "Antigravity ACP",
		baseUrl: DEFAULT_ANTIGRAVITY_ACP_URL,
		hasSecret: false,
	});

	const failingExec = async () => {
		throw new Error("agy CLI not found (~/.local/bin/agy or PATH). Install Antigravity CLI and sign in.");
	};

	// With active live signal -> preserves signal snapshot
	const withSignal = await fetchAntigravityAcpQuota(cfg, {
		now: NOW_MS,
		execAgy: failingExec,
		readSignal: () => ({
			version: 1,
			updatedAt: new Date(NOW_MS - 2 * 60_000).toISOString(),
			state: "exhausted",
			resetAt: "2026-12-28T16:00:00.000Z",
			errorMessage: "Daily quota depleted",
			latestQuota: { tier: "Ultra", remaining: 0, limit: 100 },
		}),
	});
	assert.equal(withSignal.status, "critical");
	assert.equal(withSignal.planLabel, "Ultra");
	assert.equal(withSignal.remainingPct, 0);
	assert.equal(withSignal.resetAt, "2026-12-28T16:00:00.000Z");
	assert.equal(withSignal.errorMessage, "Daily quota depleted");

	// Without active live signal -> returns error snapshot
	const withoutSignal = await fetchAntigravityAcpQuota(cfg, {
		now: NOW_MS,
		execAgy: failingExec,
		readSignal: () => undefined,
	});
	assert.equal(withoutSignal.status, "error");
	assert.match(withoutSignal.errorMessage ?? "", /agy CLI not found/i);
});

test("antigravity-acp falls back to fresh ok live signal on agy failure and merges latestQuota limit/remaining on success", async () => {
	const cfg = makeConfig({
		adapter: "antigravity-acp",
		name: "Antigravity ACP",
		baseUrl: DEFAULT_ANTIGRAVITY_ACP_URL,
		hasSecret: false,
	});

	const failingExec = async () => {
		throw new Error("agy CLI failed");
	};

	// 1. Fresh state: "ok" live signal with remaining/limit/resetAt/tier falls back cleanly
	const okFallback = await fetchAntigravityAcpQuota(cfg, {
		now: NOW_MS,
		execAgy: failingExec,
		readSignal: () => ({
			version: 1,
			updatedAt: new Date(NOW_MS - 5 * 60_000).toISOString(),
			state: "ok",
			latestQuota: {
				remaining: 15,
				limit: 100,
				resetAt: "2026-12-28T16:00:00.000Z",
				tier: "Ultra",
			},
		}),
	});
	assert.equal(okFallback.status, "warn");
	assert.equal(okFallback.planLabel, "Ultra");
	assert.equal(okFallback.limit, 100);
	assert.equal(okFallback.used, 85);
	assert.equal(okFallback.remainingPct, 15);
	assert.equal(okFallback.resetAt, "2026-12-28T16:00:00.000Z");
	assert.equal(okFallback.errorMessage, undefined);

	// 2. Fresh state: "ok" live signal with tier only (no remaining/limit) defaults status to "ok"
	const tierOnlyFallback = await fetchAntigravityAcpQuota(cfg, {
		now: NOW_MS,
		execAgy: failingExec,
		readSignal: () => ({
			version: 1,
			updatedAt: new Date(NOW_MS - 2 * 60_000).toISOString(),
			state: "ok",
			latestQuota: { tier: "Pro" },
		}),
	});
	assert.equal(tierOnlyFallback.status, "ok");
	assert.equal(tierOnlyFallback.planLabel, "Pro");
	assert.equal(tierOnlyFallback.remainingPct, undefined);
	assert.equal(tierOnlyFallback.errorMessage, undefined);

	// 3. Stale state: "ok" live signal does not mask agy failure
	const staleFallback = await fetchAntigravityAcpQuota(cfg, {
		now: NOW_MS,
		execAgy: failingExec,
		readSignal: () => ({
			version: 1,
			updatedAt: new Date(NOW_MS - 31 * 60_000).toISOString(),
			state: "ok",
			latestQuota: { remaining: 80, limit: 100, tier: "Ultra" },
		}),
	});
	assert.equal(staleFallback.status, "error");
	assert.match(staleFallback.errorMessage ?? "", /agy CLI failed/i);

	// 4. When agy succeeds, merges latestQuota.limit and derives used from limit - remaining
	const merged = await fetchAntigravityAcpQuota(cfg, {
		now: NOW_MS,
		execAgy: async () => SAMPLE_AGY_USAGE_JSON,
		readSignal: () => ({
			version: 1,
			updatedAt: new Date(NOW_MS - 60_000).toISOString(),
			state: "ok",
			latestQuota: { remaining: 30, limit: 120, tier: "Ultra" },
		}),
	});
	assert.equal(merged.status, "ok");
	assert.equal(merged.planLabel, "Ultra");
	assert.equal(merged.limit, 120);
	assert.equal(merged.used, 90);
});

test("parseAnthropicUsage maps 5h, Weekly, Sonnet, and extra_usage windows", () => {
	const cfg = makeConfig({
		adapter: "anthropic",
		name: "Claude / Anthropic",
		baseUrl: DEFAULT_ANTHROPIC_URL,
		hasSecret: false,
	});

	const snap = parseAnthropicUsage(
		cfg,
		{
			five_hour: { utilization: 25, resets_at: "2026-12-28T17:00:00.000Z" },
			seven_day: { utilization: 42, resets_at: "2026-12-30T12:00:00.000Z" },
			seven_day_sonnet: { utilization: 85, resets_at: "2026-12-30T12:00:00.000Z" },
			extra_usage: {
				is_enabled: true,
				utilization: 100,
				used_credits: 20,
				monthly_limit: 20,
				resets_at: "2027-01-01T00:00:00.000Z",
			},
		},
		NOW_MS,
	);

	assert.equal(snap.status, "warn");
	assert.equal(snap.remainingPct, 15);
	assert.equal(snap.resetAt, "2026-12-28T17:00:00.000Z");
	assert.equal(snap.windows?.length, 4);
	assert.deepEqual(snap.windows?.[0], {
		id: "5h",
		label: "5h",
		usedPct: 25,
		remainingPct: 75,
		resetAt: "2026-12-28T17:00:00.000Z",
	});
	assert.deepEqual(snap.windows?.[1], {
		id: "weekly",
		label: "Weekly",
		usedPct: 42,
		remainingPct: 58,
		resetAt: "2026-12-30T12:00:00.000Z",
	});
	assert.deepEqual(snap.windows?.[2], {
		id: "weekly-sonnet",
		label: "Weekly (Sonnet)",
		usedPct: 85,
		remainingPct: 15,
		resetAt: "2026-12-30T12:00:00.000Z",
	});
	assert.deepEqual(snap.windows?.[3], {
		id: "extra-usage",
		label: "Extra usage",
		usedPct: 100,
		remainingPct: 0,
		used: 20,
		limit: 20,
		resetAt: "2027-01-01T00:00:00.000Z",
	});

	// Sub-1% utilization is already on a 0-100 scale (0.5 -> 0.5% used, 99.5% remaining)
	const subOnePct = parseAnthropicUsage(
		cfg,
		{
			five_hour: { utilization: 0.5, resets_at: "2026-12-28T17:00:00.000Z" },
		},
		NOW_MS,
	);
	assert.equal(subOnePct.status, "ok");
	assert.equal(subOnePct.remainingPct, 99.5);
	assert.equal(subOnePct.windows?.[0]?.usedPct, 0.5);
	assert.equal(subOnePct.windows?.[0]?.remainingPct, 99.5);
});

test("readLocalAnthropicAuth reads pi auth, claude credentials, keychain, skips non-OAuth tokens, and sorts by expiry", async () => {
	const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "roam-anthropic-auth-"));
	const noKeychain = async () => undefined;
	try {
		assert.equal(
			await readLocalAnthropicAuth({ homeDir: tmpHome, nowMs: NOW_MS, readKeychain: noKeychain }),
			undefined,
		);

		const piDir = path.join(tmpHome, ".pi", "agent");
		const claudeDir = path.join(tmpHome, ".claude");
		fs.mkdirSync(piDir, { recursive: true });
		fs.mkdirSync(claudeDir, { recursive: true });

		const piFile = path.join(piDir, "auth.json");
		const claudeFile = path.join(claudeDir, ".credentials.json");

		// Skips non-OAuth tokens (API key and token where sk-ant-oat is not a prefix)
		fs.writeFileSync(
			piFile,
			JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-api03-not-oauth", expires: NOW_MS + 60_000 } }),
		);
		fs.writeFileSync(
			claudeFile,
			JSON.stringify({
				claudeAiOauth: { accessToken: "prefix-sk-ant-oat01-embedded", expiresAt: NOW_MS + 60_000 },
			}),
		);
		assert.equal(
			await readLocalAnthropicAuth({ homeDir: tmpHome, nowMs: NOW_MS, readKeychain: noKeychain }),
			undefined,
		);

		// Reads ~/.pi/agent/auth.json OAuth token
		fs.writeFileSync(
			piFile,
			JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-oat01-pi", expires: NOW_MS + 60_000 } }),
		);
		const fromPi = await readLocalAnthropicAuth({ homeDir: tmpHome, nowMs: NOW_MS, readKeychain: noKeychain });
		assert.equal(fromPi?.accessToken, "sk-ant-oat01-pi");
		assert.equal(fromPi?.source, "~/.pi/agent/auth.json");

		// Reads ~/.claude/.credentials.json and prefers newer expires over pi
		fs.writeFileSync(
			claudeFile,
			JSON.stringify({
				claudeAiOauth: { accessToken: "sk-ant-oat01-claude", expiresAt: NOW_MS + 120_000 },
			}),
		);
		const fromClaude = await readLocalAnthropicAuth({ homeDir: tmpHome, nowMs: NOW_MS, readKeychain: noKeychain });
		assert.equal(fromClaude?.accessToken, "sk-ant-oat01-claude");
		assert.equal(fromClaude?.source, "~/.claude/.credentials.json");

		// Reads macOS Keychain via readKeychain and prefers it when expiry is newest
		const fromKeychain = await readLocalAnthropicAuth({
			homeDir: tmpHome,
			nowMs: NOW_MS,
			readKeychain: async () =>
				JSON.stringify({
					claudeAiOauth: { accessToken: "sk-ant-oat01-keychain", expiresAt: NOW_MS + 180_000 },
				}),
		});
		assert.equal(fromKeychain?.accessToken, "sk-ant-oat01-keychain");
		assert.equal(fromKeychain?.source, "macOS Keychain (Claude Code-credentials)");

		// Prefers non-expired candidate over expired candidate
		fs.writeFileSync(
			claudeFile,
			JSON.stringify({
				claudeAiOauth: { accessToken: "sk-ant-oat01-claude-expired", expiresAt: NOW_MS - 1_000 },
			}),
		);
		const nonExpired = await readLocalAnthropicAuth({ homeDir: tmpHome, nowMs: NOW_MS, readKeychain: noKeychain });
		assert.equal(nonExpired?.accessToken, "sk-ant-oat01-pi");
	} finally {
		fs.rmSync(tmpHome, { recursive: true, force: true });
	}
});

test("readLocalAnthropicAuth prefers known non-expired expiry over newer mtime and does not penalize Keychain without expiresAt", async () => {
	const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "roam-anthropic-sort-"));
	const noKeychain = async () => undefined;
	try {
		const piDir = path.join(tmpHome, ".pi", "agent");
		const claudeDir = path.join(tmpHome, ".claude");
		fs.mkdirSync(piDir, { recursive: true });
		fs.mkdirSync(claudeDir, { recursive: true });

		const piFile = path.join(piDir, "auth.json");
		const claudeFile = path.join(claudeDir, ".credentials.json");

		// Non-expired candidate with known expiresMs beats a file with only a newer mtimeMs
		fs.writeFileSync(
			piFile,
			JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-oat01-pi-exp", expires: NOW_MS + 60_000 } }),
		);
		fs.writeFileSync(claudeFile, JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-claude-no-exp" } }));
		fs.utimesSync(piFile, new Date(NOW_MS - 60_000), new Date(NOW_MS - 60_000));
		fs.utimesSync(claudeFile, new Date(NOW_MS + 120_000), new Date(NOW_MS + 120_000));

		const preferKnownExpiry = await readLocalAnthropicAuth({
			homeDir: tmpHome,
			nowMs: NOW_MS,
			readKeychain: noKeychain,
		});
		assert.equal(preferKnownExpiry?.accessToken, "sk-ant-oat01-pi-exp");
		assert.equal(preferKnownExpiry?.source, "~/.pi/agent/auth.json");

		// When no candidate has expiresMs, higher mtime wins among files, and Keychain is preferred over files without expiry
		fs.writeFileSync(piFile, JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-oat01-pi-no-exp" } }));
		fs.utimesSync(piFile, new Date(NOW_MS - 10_000), new Date(NOW_MS - 10_000));
		fs.utimesSync(claudeFile, new Date(NOW_MS), new Date(NOW_MS));

		const newerFileNoExpiry = await readLocalAnthropicAuth({
			homeDir: tmpHome,
			nowMs: NOW_MS,
			readKeychain: noKeychain,
		});
		assert.equal(newerFileNoExpiry?.accessToken, "sk-ant-oat01-claude-no-exp");

		const keychainNoExpiry = await readLocalAnthropicAuth({
			homeDir: tmpHome,
			nowMs: NOW_MS,
			readKeychain: async () =>
				JSON.stringify({
					claudeAiOauth: { accessToken: "sk-ant-oat01-keychain-no-exp" },
				}),
		});
		assert.equal(keychainNoExpiry?.accessToken, "sk-ant-oat01-keychain-no-exp");
		assert.equal(keychainNoExpiry?.source, "macOS Keychain (Claude Code-credentials)");
	} finally {
		fs.rmSync(tmpHome, { recursive: true, force: true });
	}
});

test("fetchAnthropicQuota handles valid response, 401 expired token, missing token, and unsafe URL", async () => {
	const cfg = makeConfig({
		adapter: "anthropic",
		name: "Claude / Anthropic",
		baseUrl: DEFAULT_ANTHROPIC_URL,
		hasSecret: false,
	});

	// 1. Valid response with local OAuth token and expected headers
	let seenUrl = "";
	let seenHeaders: Record<string, string> = {};
	const okSnap = await fetchProviderQuota(
		cfg,
		undefined,
		async (input, init) => {
			seenUrl = String(input);
			seenHeaders = Object.fromEntries(new Headers(init?.headers).entries());
			return jsonResponse({
				five_hour: { utilization: 10, resets_at: "2026-12-28T17:00:00.000Z" },
				seven_day: { utilization: 30, resets_at: "2026-12-30T12:00:00.000Z" },
			});
		},
		{
			nowMs: NOW_MS,
			readAnthropicLocalAuth: async () => ({ accessToken: "sk-ant-oat01-test", source: "test" }),
		},
	);
	assert.equal(seenUrl, "https://api.anthropic.com/api/oauth/usage");
	assert.equal(seenHeaders.authorization, "Bearer sk-ant-oat01-test");
	assert.equal(seenHeaders["anthropic-beta"], "oauth-2025-04-20");
	assert.equal(seenHeaders["user-agent"], "claude-code/2.0.32");
	assert.equal(seenHeaders.accept, "application/json");
	assert.equal(okSnap.status, "ok");
	assert.equal(okSnap.remainingPct, 70);

	// 2. 401 expired token error
	const expiredSnap = await fetchAnthropicQuota(
		cfg,
		"sk-ant-oat01-expired",
		async () => jsonResponse({ error: "unauthorized" }, 401),
		{ nowMs: NOW_MS },
	);
	assert.equal(expiredSnap.status, "error");
	assert.match(expiredSnap.errorMessage ?? "", /401/);
	assert.match(expiredSnap.errorMessage ?? "", /expired or rejected/i);

	// 3. Missing token error
	let fetchCalled = false;
	const missingSnap = await fetchAnthropicQuota(
		cfg,
		undefined,
		async () => {
			fetchCalled = true;
			return jsonResponse({});
		},
		{
			nowMs: NOW_MS,
			readAnthropicLocalAuth: async () => undefined,
		},
	);
	assert.equal(fetchCalled, false);
	assert.equal(missingSnap.status, "error");
	assert.match(missingSnap.errorMessage ?? "", /No Anthropic OAuth token found/i);

	// 4. Unsafe non-loopback http:// URL blocked before fetch
	const insecureCfg = makeConfig({
		adapter: "anthropic",
		name: "Claude / Anthropic",
		baseUrl: "http://example.com:8080",
		hasSecret: true,
	});
	const insecureSnap = await fetchAnthropicQuota(
		insecureCfg,
		"sk-ant-oat01-test",
		async () => {
			fetchCalled = true;
			return jsonResponse({});
		},
		{ nowMs: NOW_MS },
	);
	assert.equal(fetchCalled, false);
	assert.equal(insecureSnap.status, "error");
	assert.match(insecureSnap.errorMessage ?? "", /insecure/i);
});

test("redactLabel masks all email tokens while preserving non-email handles", () => {
	assert.equal(redactLabel(undefined, 2), "Account #2");
	assert.equal(redactLabel("   ", 3), "Account #3");
	assert.equal(redactLabel("@ops alice@example.com", 1), "@ops a***@example.com");
	assert.equal(redactLabel("a@b.com / c@d.com", 1), "a***@b.com / c***@d.com");
	assert.equal(redactLabel("Alice <alice@example.com>", 1), "Alice <a***@example.com>");
});

test("fetchGeminiApp2ApiQuota handles loopback session bootstrap, login with secret, missing secret, email redaction, and tier summaries", async () => {
	const cfg = makeConfig({
		adapter: "gemini-app2api",
		name: "Gemini App2API",
		baseUrl: "http://127.0.0.1:18989",
		hasSecret: false,
	});

	// 1. Loopback auto-bootstrap via GET /admin/api/session -> forwards Cookie to /admin/api/accounts
	let seenAccountsCookie = "";
	let seenSessionSecFetch = "";
	const seenRedirects: string[] = [];
	const bootstrapSnap = await fetchProviderQuota(
		cfg,
		undefined,
		async (input, init) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			seenRedirects.push(init?.redirect ?? "");
			if (url.endsWith("/admin/api/session")) {
				seenSessionSecFetch = headers.get("sec-fetch-site") ?? "";
				return new Response(
					JSON.stringify({ authenticated: true, csrf: "secret-csrf-token", authRequired: false }),
					{
						status: 200,
						headers: {
							"content-type": "application/json",
							"set-cookie":
								"gateway_admin=sess-cookie-123; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=28800",
						},
					},
				);
			}
			if (url.endsWith("/admin/api/accounts")) {
				seenAccountsCookie = headers.get("cookie") ?? "";
				return jsonResponse({
					accounts: [
						{
							id: "acc-1",
							label: "alice.smith@gmail.com",
							enabled: true,
							status: "ready",
							authenticationStatus: "signed_in",
							routingEligible: true,
							subscription: { tier: "pro" },
							requests: 20,
							successes: 19,
							failures: 1,
							lastUsedAt: NOW_MS - 600_000,
							modelTelemetry: {
								"gemini-neon": { outputBytes: 10_000 },
								"gemini-auto": { outputBytes: 4_254 },
							},
							modelStates: {
								"gemini-neon": { state: "verified" },
								"gemini-carbon": { state: "unverified" },
								"gemini-helium": { state: "rejected" },
							},
							planExcludedModels: ["gemini-auto"],
							quota: {
								usageRows: [
									{
										groupType: 1,
										label: "Current usage",
										providerPercent: 12,
										percentMeaning: "used",
										providerTimestamp: "2026-12-28T16:00:00.000Z",
									},
									{
										groupType: 2,
										label: "Weekly limit",
										providerPercent: 35,
										percentMeaning: "used",
										providerTimestamp: "2027-01-02T12:00:00.000Z",
									},
								],
							},
						},
						{
							id: "acc-2",
							label: "bob@gmail.com",
							enabled: true,
							status: "ready",
							authenticationStatus: "signed_in",
							routingEligible: true,
							routingEligibilityByModel: { "gemini-carbon": false },
							subscription: { tier: "pro" },
							requests: 0,
							successes: 0,
							failures: 0,
							lastUsedAt: 9e15,
							quota: {
								usageRows: [
									{ groupType: 1, label: "Current usage", percent: 3, percentMeaning: "used" },
									{ groupType: 2, label: "Weekly limit", providerPercent: 90, percentMeaning: "remaining" },
									{ label: "Extra", providerPercent: 50, percentMeaning: "unspecified" },
								],
							},
						},
						{
							id: "acc-3",
							label: "disabled@gmail.com",
							enabled: false,
							status: "disabled",
							authenticationStatus: "signed_in",
							subscription: { tier: "pro" },
							quota: {
								usageRows: [
									{ groupType: 1, label: "Current usage", providerPercent: 99, percentMeaning: "used" },
								],
							},
						},
						{
							id: "acc-4",
							label: "expired@gmail.com",
							enabled: true,
							status: "login_required",
							authenticationStatus: "login_required",
							subscription: { tier: "pro" },
							lastError: { code: "AUTH_EXPIRED" },
							quota: {
								usageRows: [
									{ groupType: 1, label: "Current usage", providerPercent: 25, percentMeaning: "used" },
								],
							},
						},
					],
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		},
		{ nowMs: NOW_MS },
	);

	assert.deepEqual(seenRedirects, ["error", "error"]);
	assert.equal(seenSessionSecFetch, "same-origin");
	assert.equal(seenAccountsCookie, "gateway_admin=sess-cookie-123");
	assert.equal(bootstrapSnap.status, "error");
	// Disabled account (1% remaining) must NOT drag down top-level remainingPct (lowest active is acc-1 at 65% weekly)
	assert.equal(bootstrapSnap.remainingPct, 65);
	assert.equal(bootstrapSnap.accounts?.length, 4);

	const serialized = JSON.stringify(bootstrapSnap);
	assert.equal(serialized.includes("alice.smith@gmail.com"), false, "Raw email must be redacted");
	assert.equal(serialized.includes("sess-cookie-123"), false, "Cookie must never appear in snapshot");
	assert.equal(serialized.includes("secret-csrf-token"), false, "CSRF token must never appear in snapshot");

	const acc1 = bootstrapSnap.accounts?.[0];
	assert.equal(acc1?.label, "a***@gmail.com");
	assert.equal(acc1?.planLabel, "Pro");
	assert.equal(acc1?.remainingPct, 65);
	assert.equal(acc1?.windows?.[0]?.label, "Now");
	assert.equal(acc1?.windows?.[0]?.remainingPct, 88);
	assert.equal(acc1?.windows?.[1]?.label, "Week");
	assert.equal(acc1?.windows?.[1]?.remainingPct, 65);
	assert.equal(acc1?.telemetry?.outputBytes, 14_254);
	assert.equal(acc1?.telemetry?.successRatePct, 95);
	assert.equal(acc1?.telemetry?.lastUsedAt, new Date(NOW_MS - 600_000).toISOString());
	assert.deepEqual(
		acc1?.modelChips?.map((c) => [c.label, c.state]),
		[
			["neon", "verified"],
			["carbon", "unverified"],
			["helium", "blocked"],
			["auto", "blocked"],
		],
	);

	const acc2 = bootstrapSnap.accounts?.[1];
	assert.equal(acc2?.windows?.[0]?.remainingPct, 97);
	assert.equal(acc2?.windows?.[1]?.remainingPct, 90);
	assert.equal(acc2?.windows?.[2]?.remainingPct, undefined);
	assert.equal(acc2?.telemetry?.lastUsedAt, undefined);
	assert.equal(acc2?.modelChips?.find((c) => c.label === "carbon")?.state, "blocked");

	const acc3 = bootstrapSnap.accounts?.[2];
	assert.equal(acc3?.status, "unknown");
	assert.equal(acc3?.enabled, false);
	const acc4 = bootstrapSnap.accounts?.[3];
	assert.equal(acc4?.status, "error");
	assert.equal(acc4?.errorMessage, "AUTH_EXPIRED");

	// Pro tier summary: 4 total, 2 ready, avgCurrentUsedPct = (12 + 3) / 2 = 7.5 (excludes disabled & login_required)
	assert.equal(bootstrapSnap.tierSummaries?.length, 1);
	assert.deepEqual(bootstrapSnap.tierSummaries?.[0], {
		tier: "pro",
		label: "Google AI Pro",
		totalAccounts: 4,
		readyAccounts: 2,
		avgCurrentUsedPct: 7.5,
	});

	// 2. authRequired: true with secret -> calls POST /admin/api/login then GET /admin/api/accounts
	let loginCalled = false;
	let postLoginCookie = "";
	const loginRedirects: string[] = [];
	const loginSnap = await fetchProviderQuota(
		{ ...cfg, hasSecret: true },
		"my-admin-pass",
		async (input, init) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			loginRedirects.push(init?.redirect ?? "");
			if (url.endsWith("/admin/api/session")) {
				return jsonResponse({ authenticated: false, authRequired: true });
			}
			if (url.endsWith("/admin/api/login")) {
				loginCalled = true;
				assert.equal(headers.get("origin"), "http://127.0.0.1:18989");
				assert.equal(headers.get("sec-fetch-site"), "same-origin");
				assert.equal(init?.body, JSON.stringify({ password: "my-admin-pass" }));
				return new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "set-cookie": "gateway_admin=logged-in-cookie; Path=/admin; HttpOnly" },
				});
			}
			if (url.endsWith("/admin/api/accounts")) {
				postLoginCookie = headers.get("cookie") ?? "";
				return jsonResponse({ accounts: [] });
			}
			throw new Error(`Unexpected URL: ${url}`);
		},
		{ nowMs: NOW_MS },
	);
	assert.equal(loginCalled, true);
	assert.deepEqual(loginRedirects, ["error", "error", "error"]);
	assert.equal(postLoginCookie, "gateway_admin=logged-in-cookie");
	assert.equal(loginSnap.status, "ok");
	assert.equal(JSON.stringify(loginSnap).includes("my-admin-pass"), false);

	// 3. Already authenticated session with secret configured -> does NOT call POST /admin/api/login
	let redundantLoginCalled = false;
	const alreadyAuthSnap = await fetchProviderQuota(
		{ ...cfg, hasSecret: true },
		"my-admin-pass",
		async (input) => {
			const url = String(input);
			if (url.endsWith("/admin/api/session")) {
				return new Response(JSON.stringify({ authenticated: true, authRequired: true }), {
					status: 200,
					headers: { "set-cookie": "gateway_admin=existing-sess; Path=/admin" },
				});
			}
			if (url.endsWith("/admin/api/login")) {
				redundantLoginCalled = true;
			}
			if (url.endsWith("/admin/api/accounts")) {
				return jsonResponse({ accounts: [] });
			}
			throw new Error(`Unexpected URL: ${url}`);
		},
		{ nowMs: NOW_MS },
	);
	assert.equal(redundantLoginCalled, false);
	assert.equal(alreadyAuthSnap.status, "ok");

	// 4. Non-2xx /admin/api/session returns error immediately
	const badSessionSnap = await fetchProviderQuota(
		cfg,
		undefined,
		async () => jsonResponse({ error: "forbidden" }, 403),
		{ nowMs: NOW_MS },
	);
	assert.equal(badSessionSnap.status, "error");
	assert.match(badSessionSnap.errorMessage ?? "", /Session endpoint failed \(HTTP 403\)/);

	// 5. authRequired: true without secret -> returns status "error" without calling /admin/api/accounts
	let accountsCalledWhenMissingSecret = false;
	const unauthSnap = await fetchProviderQuota(
		cfg,
		undefined,
		async (input) => {
			const url = String(input);
			if (url.endsWith("/admin/api/session")) {
				return jsonResponse({ authenticated: false, authRequired: true });
			}
			if (url.endsWith("/admin/api/accounts")) {
				accountsCalledWhenMissingSecret = true;
			}
			return jsonResponse({}, 401);
		},
		{ nowMs: NOW_MS },
	);
	assert.equal(accountsCalledWhenMissingSecret, false);
	assert.equal(unauthSnap.status, "error");
	assert.match(unauthSnap.errorMessage ?? "", /Admin password required/i);

	// 6. Unsafe non-loopback http:// URL rejected before fetch
	let unsafeFetchCalled = false;
	const unsafeSnap = await fetchProviderQuota(
		{ ...cfg, baseUrl: "http://example.com:18989" },
		undefined,
		async () => {
			unsafeFetchCalled = true;
			return jsonResponse({});
		},
		{ nowMs: NOW_MS },
	);
	assert.equal(unsafeFetchCalled, false);
	assert.equal(unsafeSnap.status, "error");
	assert.match(unsafeSnap.errorMessage ?? "", /insecure/i);
});

test("fetchGeminiApp2ApiQuota forceRefresh triggers upstream job, polls until completed, and falls back on 404", async () => {
	const cfg = makeConfig({
		adapter: "gemini-app2api",
		name: "Gemini App2API",
		baseUrl: "http://127.0.0.1:18989",
		hasSecret: false,
	});

	// 1. forceRefresh: true -> POST /admin/api/accounts/quota-refresh + poll GET job + GET /admin/api/accounts
	const calls: Array<{ method: string; path: string; redirect: string }> = [];
	let jobPollCount = 0;
	const refreshedSnap = await fetchProviderQuota(
		cfg,
		undefined,
		async (input, init) => {
			const url = new URL(String(input));
			const method = init?.method ?? "GET";
			const headers = new Headers(init?.headers);
			calls.push({ method, path: url.pathname, redirect: init?.redirect ?? "" });

			if (url.pathname === "/admin/api/session") {
				return new Response(
					JSON.stringify({ authenticated: true, csrf: "csrf-refresh-token", authRequired: false }),
					{
						status: 200,
						headers: {
							"content-type": "application/json",
							"set-cookie": "gateway_admin=refresh-sess; HttpOnly; SameSite=Strict; Path=/admin",
						},
					},
				);
			}
			if (url.pathname === "/admin/api/accounts/quota-refresh" && method === "POST") {
				assert.equal(headers.get("x-csrf-token"), "csrf-refresh-token");
				assert.equal(headers.get("origin"), "http://127.0.0.1:18989");
				assert.equal(headers.get("sec-fetch-site"), "same-origin");
				assert.equal(headers.get("cookie"), "gateway_admin=refresh-sess");
				assert.equal(init?.body, JSON.stringify({ trigger: "manual" }));
				return jsonResponse({ job: { id: "quota_refresh_job-1", status: "running" }, reused: false }, 202);
			}
			if (url.pathname === "/admin/api/accounts/quota-refresh/quota_refresh_job-1" && method === "GET") {
				jobPollCount++;
				assert.equal(headers.get("cookie"), "gateway_admin=refresh-sess");
				assert.equal(headers.get("sec-fetch-site"), "same-origin");
				return jsonResponse({
					job: {
						id: "quota_refresh_job-1",
						status: jobPollCount >= 2 ? "completed" : "running",
					},
				});
			}
			if (url.pathname === "/admin/api/accounts" && method === "GET") {
				return jsonResponse({
					accounts: [
						{
							id: "acc-1",
							label: "fresh@example.com",
							enabled: true,
							status: "ready",
							authenticationStatus: "signed_in",
							subscription: { tier: "pro" },
							quota: {
								usageRows: [
									{ groupType: 1, label: "Current usage", providerPercent: 10, percentMeaning: "used" },
								],
							},
						},
					],
				});
			}
			throw new Error(`Unexpected request: ${method} ${url.pathname}`);
		},
		{ nowMs: NOW_MS, forceRefresh: true, refreshPollIntervalMs: 10, refreshWaitTimeoutMs: 1_000 },
	);

	assert.equal(jobPollCount, 2);
	assert.deepEqual(calls, [
		{ method: "GET", path: "/admin/api/session", redirect: "error" },
		{ method: "POST", path: "/admin/api/accounts/quota-refresh", redirect: "error" },
		{ method: "GET", path: "/admin/api/accounts/quota-refresh/quota_refresh_job-1", redirect: "error" },
		{ method: "GET", path: "/admin/api/accounts/quota-refresh/quota_refresh_job-1", redirect: "error" },
		{ method: "GET", path: "/admin/api/accounts", redirect: "error" },
	]);
	assert.equal(refreshedSnap.status, "ok");
	assert.equal(refreshedSnap.remainingPct, 90);
	assert.equal(refreshedSnap.accounts?.[0]?.label, "f***@example.com");

	// 2. Default (forceRefresh unset) does NOT call POST /admin/api/accounts/quota-refresh
	let postRefreshCalled = false;
	const passiveSnap = await fetchProviderQuota(
		cfg,
		undefined,
		async (input, init) => {
			const url = new URL(String(input));
			if (url.pathname === "/admin/api/session") {
				return jsonResponse({ authenticated: true, csrf: "csrf-1" });
			}
			if (url.pathname === "/admin/api/accounts/quota-refresh") {
				postRefreshCalled = true;
			}
			if (url.pathname === "/admin/api/accounts") {
				return jsonResponse({ accounts: [] });
			}
			throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url.pathname}`);
		},
		{ nowMs: NOW_MS },
	);
	assert.equal(postRefreshCalled, false);
	assert.equal(passiveSnap.status, "ok");

	// 3. 404 on POST /admin/api/accounts/quota-refresh gracefully falls back to GET /admin/api/accounts
	const fallbackSnap = await fetchProviderQuota(
		cfg,
		undefined,
		async (input) => {
			const url = new URL(String(input));
			if (url.pathname === "/admin/api/session") {
				return jsonResponse({ authenticated: true, csrf: "csrf-1" });
			}
			if (url.pathname === "/admin/api/accounts/quota-refresh") {
				return jsonResponse({ error: "not found" }, 404);
			}
			if (url.pathname === "/admin/api/accounts") {
				return jsonResponse({ accounts: [] });
			}
			throw new Error(`Unexpected request: ${url.pathname}`);
		},
		{ nowMs: NOW_MS, forceRefresh: true },
	);
	assert.equal(fallbackSnap.status, "ok");
});

test("resolveOpenDesignTarget maps dashboard/workspace URLs and rejects insecure hosts", () => {
	assert.deepEqual(
		resolveOpenDesignTarget("https://open-design.ai/cloud/dashboard?workspaceId=h2et55u7jj3nq2omb9m2vqlp"),
		{
			apiBase: "https://amr-api.open-design.ai",
			workspaceId: "h2et55u7jj3nq2omb9m2vqlp",
		},
	);
	assert.deepEqual(resolveOpenDesignTarget("https://www.open-design.ai/cloud/workspaces/ws_custom-123/credits/me"), {
		apiBase: "https://amr-api.open-design.ai",
		workspaceId: "ws_custom-123",
	});
	assert.deepEqual(resolveOpenDesignTarget("http://127.0.0.1:9090/api/v1/workspaces/current"), {
		apiBase: "http://127.0.0.1:9090",
	});
	assert.throws(() => resolveOpenDesignTarget("http://open-design.ai/cloud/dashboard"), /insecure/i);
	assert.throws(() => resolveOpenDesignTarget("http://example.com"), /insecure/i);
});

test("parseOpenDesignCredits normalizes codingPlan windows, string credits, wallet balance, and fundingCheck", () => {
	const cfg = makeConfig({
		adapter: "open-design",
		name: "OpenDesign Cloud",
		baseUrl: "https://amr-api.open-design.ai",
		hasSecret: true,
	});

	const snap = parseOpenDesignCredits(
		cfg,
		{
			data: {
				apiWallet: {
					balanceUsd: "12.50",
					memberGrantBalanceUsd: "2.50",
				},
				codingPlan: {
					tier: "pro",
					windows: [
						{
							policyId: "pol-5h",
							durationSeconds: 18000,
							usedCredits: "1200",
							limitCredits: "4000",
							remainingCredits: "2800",
							resetsAt: "2027-01-02T17:00:00.000Z",
						},
						{
							policyId: "pol-weekly",
							durationSeconds: 604800,
							usedCredits: 25000,
							limitCredits: 100000,
							remainingCredits: 75000,
							resetsAt: "2027-01-07T00:00:00.000Z",
						},
					],
				},
			},
		},
		NOW_MS,
	);

	assert.equal(snap.status, "ok");
	assert.equal(snap.planLabel, "Pro");
	assert.equal(snap.balanceUsd, 15);
	assert.equal(snap.remainingPct, 70);
	assert.equal(snap.resetAt, "2027-01-02T17:00:00.000Z");
	assert.equal(snap.windows?.length, 2);
	assert.deepEqual(snap.windows?.[0], {
		id: "pol-5h",
		label: "5h",
		usedPct: 30,
		remainingPct: 70,
		used: 1200,
		limit: 4000,
		resetAt: "2027-01-02T17:00:00.000Z",
	});
	assert.equal(snap.windows?.[1]?.label, "Weekly");
	assert.equal(snap.windows?.[1]?.remainingPct, 75);

	const insufficientSnap = parseOpenDesignCredits(
		cfg,
		{ fundingCheck: "insufficient", nextFundingExpiryAt: "2027-01-03T00:00:00.000Z" },
		NOW_MS,
	);
	assert.equal(insufficientSnap.status, "critical");
	assert.equal(insufficientSnap.resetAt, "2027-01-03T00:00:00.000Z");
});

test("fetchOpenDesignQuota validates cookie, strips Cookie prefix, resolves current workspace, sends headers, and handles 401", async () => {
	const cfg = makeConfig({
		adapter: "open-design",
		name: "OpenDesign Cloud",
		baseUrl: "https://amr-api.open-design.ai",
		hasSecret: true,
	});

	// 1. Missing secret -> delegates to local auth reader
	const missingSnap = await fetchProviderQuota(cfg, undefined, async () => jsonResponse({}), {
		nowMs: NOW_MS,
		readOpenDesignLocalAuth: async () => ({
			ok: false,
			reason: "not_found",
			message:
				"No open-design.ai session cookie found in Chrome — sign in at open-design.ai/cloud or paste Cookie in Settings",
		}),
	});
	assert.equal(missingSnap.status, "error");
	assert.match(missingSnap.errorMessage ?? "", /No open-design\.ai session cookie found/);

	// 2. Header injection rejected without network call
	let fetchedOnInject = false;
	const injectSnap = await fetchProviderQuota(
		cfg,
		"__Secure-better-auth.session_token=abc\r\nX-Evil: 1",
		async () => {
			fetchedOnInject = true;
			return jsonResponse({});
		},
		{ nowMs: NOW_MS },
	);
	assert.equal(fetchedOnInject, false);
	assert.equal(injectSnap.status, "error");
	assert.match(injectSnap.errorMessage ?? "", /newline/i);

	// 3. Strips 'Cookie:' prefix, resolves /workspaces/current, sends x-vela-workspace-id + redirect: error
	const calls: Array<{ pathname: string; redirect: string; cookie: string; workspaceHeader: string | null }> = [];
	const okSnap = await fetchProviderQuota(
		cfg,
		"Cookie: __Secure-better-auth.session_token=tok_live_123; theme=dark",
		async (input, init) => {
			const url = new URL(String(input));
			const headers = new Headers(init?.headers);
			calls.push({
				pathname: url.pathname,
				redirect: init?.redirect ?? "",
				cookie: headers.get("cookie") ?? "",
				workspaceHeader: headers.get("x-vela-workspace-id"),
			});
			if (url.pathname === "/api/v1/workspaces/current") {
				return jsonResponse({ workspaceId: "ws_resolved_99" });
			}
			if (url.pathname === "/api/v1/workspaces/ws_resolved_99/credits/me") {
				return jsonResponse({
					balanceUsd: "8.40",
					codingPlan: {
						tier: "ultra",
						windows: [
							{
								policyId: "p1",
								durationSeconds: 18000,
								usedCredits: "100",
								limitCredits: "1000",
								remainingCredits: "900",
								resetsAt: "2027-01-02T18:00:00.000Z",
							},
						],
					},
				});
			}
			throw new Error(`Unexpected path: ${url.pathname}`);
		},
		{ nowMs: NOW_MS },
	);

	assert.equal(okSnap.status, "ok");
	assert.equal(okSnap.planLabel, "Ultra");
	assert.equal(okSnap.balanceUsd, 8.4);
	assert.equal(okSnap.remainingPct, 90);
	assert.deepEqual(calls, [
		{
			pathname: "/api/v1/workspaces/current",
			redirect: "error",
			cookie: "__Secure-better-auth.session_token=tok_live_123; theme=dark",
			workspaceHeader: null,
		},
		{
			pathname: "/api/v1/workspaces/ws_resolved_99/credits/me",
			redirect: "error",
			cookie: "__Secure-better-auth.session_token=tok_live_123; theme=dark",
			workspaceHeader: "ws_resolved_99",
		},
	]);
	assert.equal(JSON.stringify(okSnap).includes("tok_live_123"), false);

	// 4. Dashboard URL with ?workspaceId=... skips /workspaces/current and handles 401
	let currentCalled = false;
	const unauthSnap = await fetchProviderQuota(
		{ ...cfg, baseUrl: "https://open-design.ai/cloud/dashboard?workspaceId=ws_direct_7" },
		"__Secure-better-auth.session_token=expired",
		async (input) => {
			const url = new URL(String(input));
			if (url.pathname === "/api/v1/workspaces/current") currentCalled = true;
			if (url.pathname === "/api/v1/workspaces/ws_direct_7/credits/me") {
				return jsonResponse({ error: "unauthorized" }, 401);
			}
			throw new Error(`Unexpected path: ${url.pathname}`);
		},
		{ nowMs: NOW_MS },
	);
	assert.equal(currentCalled, false);
	assert.equal(unauthSnap.status, "error");
	assert.match(unauthSnap.errorMessage ?? "", /OpenDesign session expired or unauthorized \(HTTP 401\)/);
});

test("deriveChromeKey and decryptChromeCookieValue handle v10/v11, meta version >= 24 host hash prefix, and invalid values", () => {
	const key = deriveChromeKey("test-safe-storage-password");
	assert.equal(key.length, 16);
	const iv = Buffer.alloc(16, 0x20);

	const encrypt = (prefix: "v10" | "v11", payload: Buffer): Uint8Array => {
		const cipher = createCipheriv("aes-128-cbc", key, iv);
		const enc = Buffer.concat([cipher.update(payload), cipher.final()]);
		return Buffer.concat([Buffer.from(prefix, "ascii"), enc]);
	};

	// dbMetaVersion < 24: no SHA-256(hostKey) prefix
	const v20Enc = encrypt("v10", Buffer.from("session_abc_123", "utf8"));
	assert.equal(decryptChromeCookieValue(v20Enc, key, ".open-design.ai", 20), "session_abc_123");

	// dbMetaVersion >= 24: strips 32-byte SHA-256(hostKey) prefix
	const hostHash = createHash("sha256").update(".open-design.ai").digest();
	const v24Enc = encrypt("v11", Buffer.concat([hostHash, Buffer.from("session_v24_xyz", "utf8")]));
	assert.equal(decryptChromeCookieValue(v24Enc, key, ".open-design.ai", 24), "session_v24_xyz");

	// Wrong prefix or CR/LF/NUL rejected
	assert.equal(decryptChromeCookieValue(Buffer.from("v99bad"), key, ".open-design.ai", 24), undefined);
	const crlfEnc = encrypt("v10", Buffer.from("bad\r\nvalue", "utf8"));
	assert.equal(decryptChromeCookieValue(crlfEnc, key, ".open-design.ai", 20), undefined);
	const nulEnc = encrypt("v10", Buffer.from("bad\x00value", "utf8"));
	assert.equal(decryptChromeCookieValue(nulEnc, key, ".open-design.ai", 20), undefined);
});

test("fetchOpenDesignQuota auto-reads local Chrome cookies via readOpenDesignLocalAuth when secret is blank", async () => {
	const cfg = makeConfig({
		adapter: "open-design",
		name: "OpenDesign Cloud",
		baseUrl: "https://open-design.ai/cloud/dashboard?workspaceId=ws_auto_1",
		hasSecret: false,
	});

	// 1. Success via auto-read
	let seenCookie = "";
	const okSnap = await fetchProviderQuota(
		cfg,
		undefined,
		async (input, init) => {
			const url = new URL(String(input));
			seenCookie = new Headers(init?.headers).get("cookie") ?? "";
			if (url.pathname === "/api/v1/workspaces/ws_auto_1/credits/me") {
				return jsonResponse({
					balanceUsd: "5.00",
					codingPlan: {
						tier: "pro",
						windows: [
							{
								policyId: "p1",
								durationSeconds: 18000,
								usedCredits: "200",
								limitCredits: "1000",
								remainingCredits: "800",
								resetsAt: "2027-01-02T18:00:00.000Z",
							},
						],
					},
				});
			}
			throw new Error(`Unexpected path: ${url.pathname}`);
		},
		{
			nowMs: NOW_MS,
			readOpenDesignLocalAuth: async () => ({
				ok: true,
				cookieHeader: "__Secure-better-auth.session_token=auto_tok_999",
				source: "Google Chrome (Default)",
			}),
		},
	);
	assert.equal(okSnap.status, "ok");
	assert.equal(okSnap.remainingPct, 80);
	assert.equal(okSnap.balanceUsd, 5);
	assert.equal(seenCookie, "__Secure-better-auth.session_token=auto_tok_999");

	// 2. permission_denied surfaces actionable message
	const permSnap = await fetchProviderQuota(cfg, "   ", async () => jsonResponse({}), {
		nowMs: NOW_MS,
		readOpenDesignLocalAuth: async () => ({
			ok: false,
			reason: "permission_denied",
			message:
				"Cannot auto-read Chrome cookies (macOS Full Disk Access required for Pi) — grant Full Disk Access in System Settings or paste Cookie in Settings",
		}),
	});
	assert.equal(permSnap.status, "error");
	assert.match(permSnap.errorMessage ?? "", /Full Disk Access/);

	// 3. not_found surfaces actionable message
	const notFoundSnap = await fetchProviderQuota(cfg, undefined, async () => jsonResponse({}), {
		nowMs: NOW_MS,
		readOpenDesignLocalAuth: async () => ({
			ok: false,
			reason: "not_found",
			message:
				"No open-design.ai session cookie found in Chrome — sign in at open-design.ai/cloud or paste Cookie in Settings",
		}),
	});
	assert.equal(notFoundSnap.status, "error");
	assert.match(notFoundSnap.errorMessage ?? "", /No open-design\.ai session cookie found/);
});
