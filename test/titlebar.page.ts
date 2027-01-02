// Full-page browser test: proves the Title Bar chip renders inside [data-title-bar], opens the Popover,
// reflects live quota, supports Refresh, poll-interval validation, edit/toggle/delete, and has zero horizontal overflow.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { openPage, owner } from "@earendil-works/pi-roam/v1/testing";
import { copyPluginFixture } from "./fixture.ts";

test("Title Bar chip, popover status, refresh, settings CRUD, poll validation, and zero overflow", async (t) => {
	let remainingPct = 75;
	const mockProxy = createServer((req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.url === "/admin/api/quota") {
			res.end(
				JSON.stringify({
					accounts: [
						{
							name: "local",
							buckets: [
								{
									window: "5h",
									used_percent: 100 - remainingPct,
									remaining: remainingPct,
									capacity: 100,
									resets_in_seconds: 7200,
								},
							],
						},
					],
				}),
			);
			return;
		}
		res.end(JSON.stringify({ status: "ok", version: "2.0.0", models: ["gemini-2.5-pro"] }));
	});
	await new Promise<void>((resolve) => mockProxy.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => mockProxy.close(() => resolve())));
	const address = mockProxy.address();
	assert.ok(address && typeof address === "object");
	const mockUrl = `http://127.0.0.1:${address.port}`;

	const fixture = await mkdtemp(join(tmpdir(), "roam-provider-quota-"));
	t.after(() => rm(fixture, { recursive: true, force: true }));
	await copyPluginFixture(fixture);

	const page = await openPage(
		{
			plugins: [fixture],
			as: owner,
			viewport: { width: 1280, height: 900, phone: false },
		},
		context,
	);
	try {
		await page.open("/");
		await page.browser.wait("Boolean(document.querySelector('[data-title-bar] [data-provider-quota-chip]'))");

		// Open popover from Title Bar chip.
		await page.browser.click("[data-title-bar] [data-provider-quota-chip]");
		await page.browser.wait("Boolean(document.querySelector('[data-provider-quota-panel]'))");

		const initialText = await page.browser.evaluate<string>(
			"document.querySelector('[data-provider-quota-panel]').textContent",
		);
		assert.match(initialText, /Provider Quota/);
		assert.match(initialText, /No providers configured/);
		assert.ok(
			await page.browser.evaluate<boolean>(
				"Boolean(document.querySelector('[data-quota-refresh-all]') && document.querySelector('[data-quota-settings-btn]'))",
			),
		);

		// Switch to Settings and test invalid + valid poll interval.
		await page.browser.click("[data-quota-settings-btn]");
		await page.browser.wait("Boolean(document.querySelector('[data-quota-settings-view]'))");

		await page.browser.evaluate(
			`(() => {
				const input = document.querySelector('[data-quota-poll-input]');
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '5');
				input.dispatchEvent(new Event('input', { bubbles: true }));
				input.dispatchEvent(new Event('change', { bubbles: true }));
			})()`,
		);
		await page.browser.click("[data-quota-poll-save]");
		await page.browser.wait("Boolean(document.querySelector('[data-quota-poll-error]'))");

		await page.browser.evaluate(
			`(() => {
				const input = document.querySelector('[data-quota-poll-input]');
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '60');
				input.dispatchEvent(new Event('input', { bubbles: true }));
				input.dispatchEvent(new Event('change', { bubbles: true }));
			})()`,
		);
		await page.browser.click("[data-quota-poll-save]");
		await page.browser.wait("!document.querySelector('[data-quota-poll-error]')");

		// Add the mock custom-health provider.
		await page.browser.click("[data-quota-add-btn]");
		await page.browser.wait("Boolean(document.querySelector('[data-quota-provider-form]'))");

		await page.browser.evaluate(
			`(() => {
				const form = document.querySelector('[data-quota-provider-form]');
				const setInput = (el, val) => {
					const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
					Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
					el.dispatchEvent(new Event('input', { bubbles: true }));
					el.dispatchEvent(new Event('change', { bubbles: true }));
				};
				setInput(form.querySelector('input[type="text"]'), 'Local Gemini Proxy');
				setInput(form.querySelector('select'), 'custom-health');
				setInput(form.querySelector('input[type="url"]'), ${JSON.stringify(mockUrl)});
			})()`,
		);
		await page.browser.click('[data-quota-provider-form] button[type="submit"]');
		await page.browser.wait(
			"document.querySelector('[data-provider-quota-chip]')?.getAttribute('data-quota-status') === 'all'",
		);
		const chipCount = await page.browser.evaluate<string>(
			"(document.querySelector('[data-quota-chip-count]')?.textContent ?? '').trim()",
		);
		assert.equal(chipCount, "1/1");

		// Return to Status view, check provider card & 60s poll interval, then trigger Refresh.
		await page.browser.click("[data-quota-back-btn]");
		await page.browser.wait("Boolean(document.querySelector('[data-quota-provider]'))");
		const statusText = await page.browser.evaluate<string>(
			"document.querySelector('[data-provider-quota-panel]').textContent",
		);
		assert.match(statusText, /Local Gemini Proxy/);
		assert.match(statusText, /75%/);
		assert.match(statusText, /60s/);

		remainingPct = 40;
		await page.browser.click("[data-quota-refresh-all]");
		await page.browser.wait(
			"(document.querySelector('[data-provider-quota-panel]')?.textContent ?? '').includes('40%')",
		);

		// Verify zero horizontal overflow on document and popover.
		const overflow = await page.browser.evaluate<{
			docScrollW: number;
			docClientW: number;
			panelScrollW: number;
			panelClientW: number;
		}>(
			"(() => { const p = document.querySelector('[data-provider-quota-panel]'); return { docScrollW: document.documentElement.scrollWidth, docClientW: document.documentElement.clientWidth, panelScrollW: p.scrollWidth, panelClientW: p.clientWidth }; })()",
		);
		assert.ok(
			overflow.docScrollW <= overflow.docClientW,
			`Expected no document horizontal overflow (${overflow.docScrollW} > ${overflow.docClientW})`,
		);
		assert.ok(
			overflow.panelScrollW <= overflow.panelClientW,
			`Expected no panel horizontal overflow (${overflow.panelScrollW} > ${overflow.panelClientW})`,
		);

		// Settings: Edit provider name.
		await page.browser.click("[data-quota-settings-btn]");
		await page.browser.wait("Boolean(document.querySelector('[data-quota-edit]'))");
		await page.browser.click("[data-quota-edit]");
		await page.browser.wait("Boolean(document.querySelector('[data-quota-provider-form]'))");
		await page.browser.evaluate(
			`(() => {
				const input = document.querySelector('[data-quota-provider-form] input[type="text"]');
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Renamed Gemini Proxy');
				input.dispatchEvent(new Event('input', { bubbles: true }));
				input.dispatchEvent(new Event('change', { bubbles: true }));
			})()`,
		);
		await page.browser.click('[data-quota-provider-form] button[type="submit"]');
		await page.browser.wait(
			"(document.querySelector('[data-quota-settings-view]')?.textContent ?? '').includes('Renamed Gemini Proxy')",
		);

		// Settings: Toggle provider disabled -> chip shows 0/1 active and connection status 'none'.
		await page.browser.click("[data-quota-toggle]");
		await page.browser.wait(
			"document.querySelector('[data-provider-quota-chip]')?.getAttribute('data-quota-status') === 'none' && (document.querySelector('[data-quota-chip-count]')?.textContent ?? '').trim() === '0/1'",
		);

		// Settings: Delete provider -> returns to empty state.
		await page.browser.click("[data-quota-delete]");
		await page.browser.wait("!document.querySelector('[data-quota-settings-item]')");
		await page.browser.click("[data-quota-back-btn]");
		await page.browser.wait(
			"(document.querySelector('[data-provider-quota-panel]')?.textContent ?? '').includes('No providers configured')",
		);
	} finally {
		await page.close(context);
	}
});

test("gemini-web2api multi-account card renders plan badges, overage credits, workspace, and errors with zero overflow", async (t) => {
	const requiredToken = "page-test-admin-token";
	const mockGemini = createServer((req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.url === "/admin/api/quota") {
			if (req.headers.authorization !== `Bearer ${requiredToken}`) {
				res.statusCode = 401;
				res.end(JSON.stringify({ error: "unauthorized" }));
				return;
			}
			res.end(
				JSON.stringify({
					accounts: [
						{
							id: 1,
							label: "ultra@example.com",
							tier: 6,
							buckets: [
								{ kind: 1, window: "5h", used_percent: 30, resets_in_seconds: 3600 },
								{ kind: 2, window: "weekly", used_percent: 55, resets_in_seconds: 86400 },
								{ kind: 6, window: "overage_credits", remaining: 50, capacity: 100, used_percent: 50 },
							],
						},
						{
							id: 2,
							label: "work@company.test",
							tier: -1,
							buckets: [],
						},
						{
							id: 3,
							label: "expired@example.com",
							tier: 2,
							error: "SNlM0e missing: not signed in",
						},
					],
				}),
			);
			return;
		}
		res.statusCode = 404;
		res.end(JSON.stringify({ error: "not found" }));
	});
	await new Promise<void>((resolve) => mockGemini.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => mockGemini.close(() => resolve())));
	const address = mockGemini.address();
	assert.ok(address && typeof address === "object");
	const mockUrl = `http://127.0.0.1:${address.port}`;

	const fixture = await mkdtemp(join(tmpdir(), "roam-provider-quota-"));
	t.after(() => rm(fixture, { recursive: true, force: true }));
	await copyPluginFixture(fixture);
	const page = await openPage(
		{
			plugins: [fixture],
			as: owner,
			viewport: { width: 1280, height: 900, phone: false },
		},
		context,
	);
	try {
		await page.open("/");
		await page.browser.wait("Boolean(document.querySelector('[data-title-bar] [data-provider-quota-chip]'))");
		await page.browser.click("[data-title-bar] [data-provider-quota-chip]");
		await page.browser.wait("Boolean(document.querySelector('[data-provider-quota-panel]'))");
		await page.browser.click("[data-quota-settings-btn]");
		await page.browser.wait(
			"Boolean(document.querySelector('[data-quota-quick-add-gemini]') && document.querySelector('[data-quota-quick-add-openai-oauth]') && document.querySelector('[data-quota-quick-add-anthropic]') && document.querySelector('[data-quota-quick-add-antigravity-acp]'))",
		);
		assert.ok(
			await page.browser.evaluate<boolean>(
				"Boolean(document.querySelector('[data-quota-quick-add-gemini]') && document.querySelector('[data-quota-quick-add-openai-oauth]') && document.querySelector('[data-quota-quick-add-anthropic]') && document.querySelector('[data-quota-quick-add-antigravity-acp]'))",
			),
			"Expected Gemini Web2API, ChatGPT / Codex, Claude / Anthropic, and Antigravity ACP quick-add buttons in Settings",
		);

		// Quick-add ChatGPT / Codex OAuth provider and verify it persists in the Settings list.
		await page.browser.click("[data-quota-quick-add-openai-oauth]");
		await page.browser.wait(
			"Array.from(document.querySelectorAll('[data-quota-settings-item]')).some((el) => (el.textContent ?? '').includes('ChatGPT / Codex')) && !document.querySelector('[data-quota-quick-add-openai-oauth]')",
		);

		// Quick-add Claude / Anthropic provider and verify it persists in the Settings list.
		await page.browser.wait("Boolean(document.querySelector('[data-quota-quick-add-anthropic]:not([disabled])'))");
		await page.browser.click("[data-quota-quick-add-anthropic]");
		await page.browser.wait(
			"Array.from(document.querySelectorAll('[data-quota-settings-item]')).some((el) => (el.textContent ?? '').includes('Claude / Anthropic')) && !document.querySelector('[data-quota-quick-add-anthropic]')",
		);

		// Quick-add Antigravity ACP provider and verify it persists in the Settings list.
		await page.browser.wait(
			"Boolean(document.querySelector('[data-quota-quick-add-antigravity-acp]:not([disabled])'))",
		);
		await page.browser.click("[data-quota-quick-add-antigravity-acp]");
		await page.browser.wait(
			"Array.from(document.querySelectorAll('[data-quota-settings-item]')).some((el) => (el.textContent ?? '').includes('Antigravity ACP')) && !document.querySelector('[data-quota-quick-add-antigravity-acp]')",
		);

		await page.browser.click("[data-quota-add-btn]");
		await page.browser.wait("Boolean(document.querySelector('[data-quota-provider-form]'))");
		// Verify antigravity-acp hides URL and secret inputs and displays its local hint.
		await page.browser.evaluate(
			`(() => {
				const form = document.querySelector('[data-quota-provider-form]');
				const select = form.querySelector('select');
				Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'antigravity-acp');
				select.dispatchEvent(new Event('change', { bubbles: true }));
			})()`,
		);
		await page.browser.wait(
			"Boolean(document.querySelector('[data-quota-antigravity-hint]')) && !document.querySelector('[data-quota-provider-form] input[type=\"url\"]') && !document.querySelector('[data-quota-provider-form] input[type=\"password\"]')",
		);
		await page.browser.evaluate(
			`(() => {
				const form = document.querySelector('[data-quota-provider-form]');
				const setInput = (el, val) => {
					const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
					Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
					el.dispatchEvent(new Event('input', { bubbles: true }));
					el.dispatchEvent(new Event('change', { bubbles: true }));
				};
				setInput(form.querySelector('select'), 'gemini-web2api');
			})()`,
		);
		await page.browser.wait(
			"Boolean(document.querySelector('[data-quota-provider-form] input[type=\"url\"]') && document.querySelector('[data-quota-provider-form] input[type=\"password\"]'))",
		);
		await page.browser.evaluate(
			`(() => {
				const form = document.querySelector('[data-quota-provider-form]');
				const setInput = (el, val) => {
					const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
					Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
					el.dispatchEvent(new Event('input', { bubbles: true }));
					el.dispatchEvent(new Event('change', { bubbles: true }));
				};
				setInput(form.querySelector('input[type="text"]'), 'Gemini Web2API');
				setInput(form.querySelector('input[type="url"]'), ${JSON.stringify(mockUrl)});
				setInput(form.querySelector('input[type="password"]'), ${JSON.stringify(requiredToken)});
			})()`,
		);
		await page.browser.click('[data-quota-provider-form] button[type="submit"]');
		await page.browser.wait("!document.querySelector('[data-quota-provider-form]')");

		await page.browser.click("[data-quota-back-btn]");
		await page.browser.wait(
			"Array.from(document.querySelectorAll('[data-quota-provider]')).some((card) => (card.textContent ?? '').includes('Gemini Web2API') && card.querySelectorAll('[data-quota-account]').length === 3)",
		);

		const panelText = await page.browser.evaluate<string>(
			"document.querySelector('[data-provider-quota-panel]').textContent",
		);
		assert.match(panelText, /ChatGPT \/ Codex/);
		assert.match(panelText, /Claude \/ Anthropic/);
		assert.match(panelText, /Antigravity ACP/);
		assert.match(panelText, /ultra@example.com/);
		assert.match(panelText, /Ultra/);
		assert.match(panelText, /Overage credits: 50/);
		assert.match(panelText, /work@company.test/);
		assert.match(panelText, /Workspace/);
		assert.match(panelText, /Google session expired/);
		assert.equal(panelText.includes(requiredToken), false, "Admin token must never appear in UI");

		const overflow = await page.browser.evaluate<{
			docScrollW: number;
			docClientW: number;
			panelScrollW: number;
			panelClientW: number;
		}>(
			"(() => { const p = document.querySelector('[data-provider-quota-panel]'); return { docScrollW: document.documentElement.scrollWidth, docClientW: document.documentElement.clientWidth, panelScrollW: p.scrollWidth, panelClientW: p.clientWidth }; })()",
		);
		assert.ok(overflow.docScrollW <= overflow.docClientW);
		assert.ok(overflow.panelScrollW <= overflow.panelClientW);
	} finally {
		await page.close(context);
	}
});

test("gemini-app2api multi-account card renders tier summary, redacted email, model chips, telemetry, and windows with zero overflow", async (t) => {
	let acc1CurrentPercent = 2;
	let refreshPostCount = 0;
	let refreshSawCsrf = false;
	let refreshSawCookie = false;
	const mockApp2Api = createServer((req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.url === "/admin/api/session") {
			res.setHeader("set-cookie", "gateway_admin=page-sess-cookie; HttpOnly; SameSite=Strict; Path=/admin");
			res.end(JSON.stringify({ authenticated: true, csrf: "csrf-secret", authRequired: false }));
			return;
		}
		if (req.method === "POST" && req.url === "/admin/api/accounts/quota-refresh") {
			refreshPostCount += 1;
			refreshSawCsrf = req.headers["x-csrf-token"] === "csrf-secret";
			refreshSawCookie = req.headers.cookie === "gateway_admin=page-sess-cookie";
			res.statusCode = 202;
			res.end(JSON.stringify({ job: { id: "job-1", status: "running" }, reused: false }));
			return;
		}
		if (req.method === "GET" && req.url === "/admin/api/accounts/quota-refresh/job-1") {
			setTimeout(() => {
				acc1CurrentPercent = 19;
				res.end(JSON.stringify({ job: { id: "job-1", status: "completed", updated: 2, skipped: 0, failed: 0 } }));
			}, 50);
			return;
		}
		if (req.url === "/admin/api/accounts") {
			if (req.headers.cookie !== "gateway_admin=page-sess-cookie") {
				res.statusCode = 401;
				res.end(JSON.stringify({ error: "unauthorized" }));
				return;
			}
			res.end(
				JSON.stringify({
					accounts: [
						{
							id: "acc-1",
							label: "binho@gmail.com",
							enabled: true,
							status: "ready",
							authenticationStatus: "signed_in",
							routingEligible: true,
							subscription: { tier: "pro" },
							requests: 20,
							successes: 19,
							failures: 1,
							lastUsedAt: Date.now() - 120_000,
							modelTelemetry: {
								"gemini-neon": { outputBytes: 12_000 },
								"gemini-auto": { outputBytes: 2_254 },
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
										providerPercent: acc1CurrentPercent,
										percentMeaning: "used",
										providerTimestamp: new Date(Date.now() + 3_600_000).toISOString(),
									},
									{
										groupType: 2,
										label: "Weekly limit",
										providerPercent: 15,
										percentMeaning: "used",
										providerTimestamp: new Date(Date.now() + 86_400_000).toISOString(),
									},
								],
							},
						},
						{
							id: "acc-2",
							label: "second@gmail.com",
							enabled: true,
							status: "ready",
							authenticationStatus: "signed_in",
							routingEligible: true,
							subscription: { tier: "pro" },
							requests: 0,
							successes: 0,
							failures: 0,
							quota: {
								usageRows: [
									{ groupType: 1, label: "Current usage", providerPercent: 1, percentMeaning: "used" },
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
	const address = mockApp2Api.address();
	assert.ok(address && typeof address === "object");
	const mockUrl = `http://127.0.0.1:${address.port}`;

	const fixture = await mkdtemp(join(tmpdir(), "roam-provider-quota-app2api-page-"));
	t.after(() => rm(fixture, { recursive: true, force: true }));
	await copyPluginFixture(fixture);
	const page = await openPage(
		{
			plugins: [fixture],
			as: owner,
			viewport: { width: 1280, height: 900, phone: false },
		},
		context,
	);
	try {
		await page.open("/");
		await page.browser.wait("Boolean(document.querySelector('[data-title-bar] [data-provider-quota-chip]'))");
		await page.browser.click("[data-title-bar] [data-provider-quota-chip]");
		await page.browser.wait("Boolean(document.querySelector('[data-provider-quota-panel]'))");
		await page.browser.click("[data-quota-settings-btn]");
		await page.browser.wait("Boolean(document.querySelector('[data-quota-quick-add-gemini-app2api]'))");

		await page.browser.click("[data-quota-add-btn]");
		await page.browser.wait("Boolean(document.querySelector('[data-quota-provider-form]'))");
		await page.browser.evaluate(
			`(() => {
				const form = document.querySelector('[data-quota-provider-form]');
				const setInput = (el, val) => {
					const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
					Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
					el.dispatchEvent(new Event('input', { bubbles: true }));
					el.dispatchEvent(new Event('change', { bubbles: true }));
				};
				setInput(form.querySelector('select'), 'gemini-app2api');
				setInput(form.querySelector('input[type="text"]'), 'Gemini App2API');
				setInput(form.querySelector('input[type="url"]'), ${JSON.stringify(mockUrl)});
			})()`,
		);
		await page.browser.click('[data-quota-provider-form] button[type="submit"]');
		await page.browser.wait("!document.querySelector('[data-quota-provider-form]')");

		await page.browser.click("[data-quota-back-btn]");
		await page.browser.wait(
			"Array.from(document.querySelectorAll('[data-quota-provider]')).some((card) => (card.textContent ?? '').includes('Gemini App2API') && card.querySelectorAll('[data-quota-account]').length === 2)",
		);

		const panelText = await page.browser.evaluate<string>(
			"document.querySelector('[data-provider-quota-panel]').textContent",
		);
		assert.match(panelText, /Google AI Pro/);
		assert.match(panelText, /2 accounts · 2 ready · Avg 1\.5%/);
		assert.match(panelText, /b\*\*\*@gmail\.com/);
		assert.match(panelText, /s\*\*\*@gmail\.com/);
		assert.equal(panelText.includes("binho@gmail.com"), false, "Raw email must never appear in UI");
		assert.equal(panelText.includes("page-sess-cookie"), false, "Session cookie must never appear in UI");
		assert.match(panelText, /95% OK/);
		assert.match(panelText, /13\.9 KB/);
		assert.match(panelText, /Idle/);

		// Click per-provider refresh button and verify upstream quota-refresh job runs and updates DOM
		await page.browser.click("[data-quota-refresh-provider]");
		await page.browser.wait(
			"(document.querySelector('[data-provider-quota-panel]')?.textContent ?? '').includes('Avg 10%')",
		);
		assert.equal(refreshPostCount, 1);
		assert.equal(refreshSawCsrf, true);
		assert.equal(refreshSawCookie, true);

		const overflow = await page.browser.evaluate<{
			docScrollW: number;
			docClientW: number;
			panelScrollW: number;
			panelClientW: number;
		}>(
			"(() => { const p = document.querySelector('[data-provider-quota-panel]'); return { docScrollW: document.documentElement.scrollWidth, docClientW: document.documentElement.clientWidth, panelScrollW: p.scrollWidth, panelClientW: p.clientWidth }; })()",
		);
		assert.ok(overflow.docScrollW <= overflow.docClientW);
		assert.ok(overflow.panelScrollW <= overflow.panelClientW);
	} finally {
		await page.close(context);
	}
});
