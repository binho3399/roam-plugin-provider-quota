// Server facet tests: pi.secrets round-trip, no secret leakage, setPollInterval, and per-provider batch-poll isolation.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { owner, testServer } from "@earendil-works/pi-roam/v1/testing";
import {
	DEFAULT_POLL_INTERVAL_SECONDS,
	MAX_POLL_INTERVAL_SECONDS,
	MIN_POLL_INTERVAL_SECONDS,
	ProviderQuota,
} from "../contract.ts";
import { migrateConfig } from "../server.ts";
import { copyPluginFixture } from "./fixture.ts";

async function startMockProxy(
	t: TestContext,
	options: { readonly requiredToken?: string; readonly remainingPct?: number },
): Promise<string> {
	const server = createServer((req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.url === "/admin/api/quota") {
			if (options.requiredToken && req.headers.authorization !== `Bearer ${options.requiredToken}`) {
				res.statusCode = 401;
				res.end(JSON.stringify({ error: "unauthorized" }));
				return;
			}
			const rem = options.remainingPct ?? 80;
			res.end(
				JSON.stringify({
					accounts: [
						{
							name: "local",
							buckets: [
								{
									window: "5h",
									used_percent: 100 - rem,
									remaining: rem,
									capacity: 100,
									resets_in_seconds: 3600,
								},
							],
						},
					],
				}),
			);
			return;
		}
		res.end(JSON.stringify({ status: "ok" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const address = server.address();
	assert.ok(address && typeof address === "object");
	return `http://127.0.0.1:${address.port}`;
}

test("server facet: pi.secrets round-trip, clearSecret, deleteProvider, setPollInterval, and batch-poll isolation", async (t) => {
	const secretValue = "super-secret-admin-token-xyz";
	const authProxyUrl = await startMockProxy(t, { requiredToken: secretValue, remainingPct: 80 });
	const healthyProxyUrl = await startMockProxy(t, { remainingPct: 65 });

	// Reserve an unreachable localhost port by binding and immediately closing.
	const closedServer = createServer();
	await new Promise<void>((resolve) => closedServer.listen(0, "127.0.0.1", resolve));
	const closedAddr = closedServer.address();
	assert.ok(closedAddr && typeof closedAddr === "object");
	const unreachableUrl = `http://127.0.0.1:${closedAddr.port}`;
	await new Promise<void>((resolve) => closedServer.close(() => resolve()));

	const fixture = await mkdtemp(join(tmpdir(), "roam-provider-quota-server-"));
	t.after(() => rm(fixture, { recursive: true, force: true }));
	await copyPluginFixture(fixture);
	const srv = await testServer({ plugins: [fixture] }, context);
	t.after(() => srv.close(context));

	const me = await owner(srv, context);
	const client = await srv.client(me, context);

	await client.root(async (ctx) => {
		const quota = await ctx.get(ProviderQuota, {});

		// 1. Save provider with secret -> stored encrypted in pi.secrets, used on poll, never leaked.
		const saved = await quota.saveProvider(
			{
				name: "Secured Proxy",
				adapter: "custom-health",
				baseUrl: authProxyUrl,
				enabled: true,
				checkQuota: true,
				secret: secretValue,
			},
			ctx,
		);
		assert.equal(saved.providers.length, 1);
		const providerId = saved.providers[0]?.id;
		assert.ok(providerId);
		assert.equal(saved.providers[0]?.hasSecret, true);
		assert.equal(saved.snapshots[0]?.status, "ok");
		assert.equal(saved.snapshots[0]?.remainingPct, 80);

		const serialized = JSON.stringify(saved);
		assert.equal(serialized.includes(secretValue), false, "Secret plaintext must never appear in QuotaState");
		assert.equal(serialized.includes("secretToken"), false, "Vault token must never appear in QuotaState");

		// 2. Clear secret -> hasSecret becomes false, subsequent poll gets 401 error.
		const cleared = await quota.saveProvider(
			{
				id: providerId,
				name: "Secured Proxy",
				adapter: "custom-health",
				baseUrl: authProxyUrl,
				enabled: true,
				checkQuota: true,
				clearSecret: true,
			},
			ctx,
		);
		assert.equal(cleared.providers[0]?.hasSecret, false);
		assert.equal(cleared.snapshots[0]?.status, "error");
		assert.match(cleared.snapshots[0]?.errorMessage ?? "", /401/);

		// 3. Delete provider -> removes provider and its snapshot.
		const deleted = await quota.deleteProvider({ id: providerId }, ctx);
		assert.equal(deleted.providers.length, 0);
		assert.equal(deleted.snapshots.length, 0);

		// 4. setPollInterval updates interval and rejects out-of-range values.
		const updatedInterval = await quota.setPollInterval({ seconds: 45 }, ctx);
		assert.equal(updatedInterval.pollIntervalSeconds, 45);
		await assert.rejects(() => quota.setPollInterval({ seconds: 5 }, ctx));

		// 5. Batch-poll failure isolation: failing provider gets error snapshot while healthy provider still updates.
		await quota.saveProvider(
			{
				id: "healthy",
				name: "Healthy Proxy",
				adapter: "custom-health",
				baseUrl: healthyProxyUrl,
				enabled: true,
				checkQuota: true,
			},
			ctx,
		);
		await quota.saveProvider(
			{
				id: "broken",
				name: "Broken Proxy",
				adapter: "custom-health",
				baseUrl: unreachableUrl,
				enabled: true,
				checkQuota: true,
			},
			ctx,
		);

		const batch = await quota.refresh({}, ctx);
		assert.equal(batch.polling, false);
		assert.ok(batch.lastPollAt, "Expected lastPollAt to be updated after batch poll");
		const healthySnap = batch.snapshots.find((s) => s.providerId === "healthy");
		const brokenSnap = batch.snapshots.find((s) => s.providerId === "broken");
		assert.equal(healthySnap?.status, "ok");
		assert.equal(healthySnap?.remainingPct, 65);
		assert.equal(brokenSnap?.status, "error");
		assert.ok(brokenSnap?.errorMessage && brokenSnap.errorMessage.length > 0);
	}, context);
});

test("migrateConfig: v1, v2, v3, v4, and v5 -> v6 preserve providers, clamp pollIntervalSeconds, fall back to default, and reject unsupported versions", () => {
	const providers = [
		{
			id: "p-1",
			name: "ChatGPT / Codex",
			adapter: "openai" as const,
			baseUrl: "https://chatgpt.com",
			enabled: true,
			authMode: "oauth" as const,
		},
	];

	for (const fromVersion of [1, 2, 3, 4, 5]) {
		const clampedLow = migrateConfig({ pollIntervalSeconds: 3, providers }, fromVersion);
		assert.equal(clampedLow.pollIntervalSeconds, MIN_POLL_INTERVAL_SECONDS);
		assert.deepEqual(clampedLow.providers, providers);

		const clampedHigh = migrateConfig(
			{ pollIntervalSeconds: MAX_POLL_INTERVAL_SECONDS + 5000, providers },
			fromVersion,
		);
		assert.equal(clampedHigh.pollIntervalSeconds, MAX_POLL_INTERVAL_SECONDS);
		assert.deepEqual(clampedHigh.providers, providers);

		const missingInterval = migrateConfig({ providers }, fromVersion);
		assert.equal(missingInterval.pollIntervalSeconds, DEFAULT_POLL_INTERVAL_SECONDS);
		assert.deepEqual(missingInterval.providers, providers);
	}

	assert.throws(() => migrateConfig({ providers }, 99), /unsupported config schema version/i);
});

test("server facet: saveProvider with empty or whitespace id generates a valid non-empty UUID", async (t) => {
	const fixture = await mkdtemp(join(tmpdir(), "roam-provider-quota-server-id-"));
	t.after(() => rm(fixture, { recursive: true, force: true }));
	await copyPluginFixture(fixture);
	const srv = await testServer({ plugins: [fixture] }, context);
	t.after(() => srv.close(context));

	const me = await owner(srv, context);
	const client = await srv.client(me, context);
	const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

	await client.root(async (ctx) => {
		const quota = await ctx.get(ProviderQuota, {});

		const emptyIdState = await quota.saveProvider(
			{
				id: "",
				name: "Empty ID Provider",
				adapter: "custom-health",
				baseUrl: "http://127.0.0.1:8083",
				enabled: false,
			},
			ctx,
		);
		const firstId = emptyIdState.providers[0]?.id ?? "";
		assert.notEqual(firstId, "");
		assert.match(firstId, uuidPattern);

		const whitespaceIdState = await quota.saveProvider(
			{
				id: "   ",
				name: "Whitespace ID Provider",
				adapter: "custom-health",
				baseUrl: "http://127.0.0.1:8083",
				enabled: false,
			},
			ctx,
		);
		assert.equal(whitespaceIdState.providers.length, 2);
		const secondId = whitespaceIdState.providers[1]?.id ?? "";
		assert.notEqual(secondId.trim(), "");
		assert.match(secondId, uuidPattern);
		assert.notEqual(secondId, firstId);
	}, context);
});

test("server facet: saves gemini-app2api provider and polls accounts via session cookie", async (t) => {
	const mockApp2Api = createServer((req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.url === "/admin/api/session") {
			res.setHeader("set-cookie", "gateway_admin=srv-cookie; HttpOnly; SameSite=Strict; Path=/admin");
			res.end(JSON.stringify({ authenticated: true, csrf: "csrf-1", authRequired: false }));
			return;
		}
		if (req.url === "/admin/api/accounts") {
			if (req.headers.cookie !== "gateway_admin=srv-cookie") {
				res.statusCode = 401;
				res.end(JSON.stringify({ error: "unauthorized" }));
				return;
			}
			res.end(
				JSON.stringify({
					accounts: [
						{
							id: "a1",
							label: "user@example.com",
							enabled: true,
							status: "ready",
							authenticationStatus: "signed_in",
							routingEligible: true,
							subscription: { tier: "pro" },
							requests: 10,
							successes: 10,
							failures: 0,
							quota: {
								usageRows: [
									{ groupType: 1, label: "Current usage", providerPercent: 15, percentMeaning: "used" },
								],
							},
						},
					],
				}),
			);
			return;
		}
		res.statusCode = 404;
		res.end(JSON.stringify({ error: "not found" }));
	});
	await new Promise<void>((resolve) => mockApp2Api.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => mockApp2Api.close(() => resolve())));
	const addr = mockApp2Api.address();
	assert.ok(addr && typeof addr === "object");
	const app2ApiUrl = `http://127.0.0.1:${addr.port}`;

	const fixture = await mkdtemp(join(tmpdir(), "roam-provider-quota-app2api-"));
	t.after(() => rm(fixture, { recursive: true, force: true }));
	await copyPluginFixture(fixture);
	const srv = await testServer({ plugins: [fixture] }, context);
	t.after(() => srv.close(context));

	const me = await owner(srv, context);
	const client = await srv.client(me, context);
	await client.root(async (ctx) => {
		const quota = await ctx.get(ProviderQuota, {});
		const state = await quota.saveProvider(
			{
				name: "Gemini App2API",
				adapter: "gemini-app2api",
				baseUrl: app2ApiUrl,
				enabled: true,
			},
			ctx,
		);
		assert.equal(state.providers[0]?.adapter, "gemini-app2api");
		const snap = state.snapshots[0];
		assert.equal(snap?.status, "ok");
		assert.equal(snap?.remainingPct, 85);
		assert.equal(snap?.accounts?.[0]?.label, "u***@example.com");
	}, context);
});

test("server facet: saves open-design provider with encrypted cookie secret and polls credits/me", async (t) => {
	const sessionCookie = "__Secure-better-auth.session_token=secret-session-cookie-xyz";
	const mockOpenDesign = createServer((req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.headers.cookie !== sessionCookie) {
			res.statusCode = 401;
			res.end(JSON.stringify({ error: "unauthenticated" }));
			return;
		}
		if (req.url === "/api/v1/workspaces/ws_test_1/credits/me") {
			assert.equal(req.headers["x-vela-workspace-id"], "ws_test_1");
			res.end(
				JSON.stringify({
					balanceUsd: "14.25",
					codingPlan: {
						tier: "pro",
						windows: [
							{
								policyId: "pol-5h",
								durationSeconds: 18000,
								usedCredits: "500",
								limitCredits: "2000",
								remainingCredits: "1500",
								resetsAt: "2027-01-02T19:00:00.000Z",
							},
						],
					},
				}),
			);
			return;
		}
		res.statusCode = 404;
		res.end(JSON.stringify({ error: "not found" }));
	});
	await new Promise<void>((resolve) => mockOpenDesign.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => mockOpenDesign.close(() => resolve())));
	const addr = mockOpenDesign.address();
	assert.ok(addr && typeof addr === "object");
	const openDesignUrl = `http://127.0.0.1:${addr.port}/cloud/dashboard?workspaceId=ws_test_1`;

	const fixture = await mkdtemp(join(tmpdir(), "roam-provider-quota-opendesign-"));
	t.after(() => rm(fixture, { recursive: true, force: true }));
	await copyPluginFixture(fixture);
	const srv = await testServer({ plugins: [fixture] }, context);
	t.after(() => srv.close(context));

	const me = await owner(srv, context);
	const client = await srv.client(me, context);
	await client.root(async (ctx) => {
		const quota = await ctx.get(ProviderQuota, {});
		const state = await quota.saveProvider(
			{
				name: "OpenDesign Cloud",
				adapter: "open-design",
				baseUrl: openDesignUrl,
				enabled: true,
				secret: sessionCookie,
			},
			ctx,
		);
		assert.equal(state.providers[0]?.adapter, "open-design");
		assert.equal(state.providers[0]?.hasSecret, true);
		const serialized = JSON.stringify(state);
		assert.equal(serialized.includes(sessionCookie), false, "Cookie plaintext must never leak into QuotaState");
		const snap = state.snapshots[0];
		assert.equal(snap?.status, "ok");
		assert.equal(snap?.planLabel, "Pro");
		assert.equal(snap?.balanceUsd, 14.25);
		assert.equal(snap?.remainingPct, 75);
	}, context);
});
