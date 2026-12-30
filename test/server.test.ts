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

test("migrateConfig: v1, v2, and v3 -> v4 preserve providers, clamp pollIntervalSeconds, fall back to default, and reject unsupported versions", () => {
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

	for (const fromVersion of [1, 2, 3]) {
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
