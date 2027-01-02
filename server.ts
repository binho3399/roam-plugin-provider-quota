// Server facet for Provider Quota: persistent config, encrypted Secrets custody, background polling, and owner-only RPC.

import { randomUUID } from "node:crypto";
import {
	arr,
	bool,
	type Context,
	defineFacet,
	int,
	invalid,
	method,
	obj,
	opt,
	type Static,
	str,
	type ThingId,
	until,
} from "@earendil-works/pi-roam/v1";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { admitOwner, OneThing, thingServer } from "@earendil-works/pi-roam/v1/server";
import { Secrets, valueUnavailable, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { assertSafeServerUrl, defaultBaseUrlFor, fetchProviderQuota } from "./adapters.ts";
import {
	DEFAULT_POLL_INTERVAL_SECONDS,
	MAX_POLL_INTERVAL_SECONDS,
	MIN_POLL_INTERVAL_SECONDS,
	OpenAiAuthMode,
	ProviderAdapterType,
	type ProviderConfig,
	ProviderQuota,
	type ProviderQuotaSnapshot,
	ProviderQuotaVaultKind,
	QuotaState,
	SaveProviderInput,
} from "./contract.ts";
import { providerQuotaPlugin } from "./plugin.ts";

const StoredProvider = obj({
	id: str(),
	name: str(),
	adapter: ProviderAdapterType,
	baseUrl: str(),
	enabled: bool(),
	authMode: opt(OpenAiAuthMode),
	checkQuota: opt(bool()),
	adminTokenPath: opt(str()),
	secretToken: opt(str()),
});
type StoredProvider = Static<typeof StoredProvider>;

const StoredConfig = obj({
	pollIntervalSeconds: int({ min: MIN_POLL_INTERVAL_SECONDS, max: MAX_POLL_INTERVAL_SECONDS }),
	providers: arr(StoredProvider),
});

export function clampPollInterval(seconds: unknown): number {
	const raw = typeof seconds === "number" && Number.isFinite(seconds) ? seconds : DEFAULT_POLL_INTERVAL_SECONDS;
	return Math.max(MIN_POLL_INTERVAL_SECONDS, Math.min(MAX_POLL_INTERVAL_SECONDS, Math.round(raw)));
}

export function migrateConfig(old: unknown, from: number): Static<typeof StoredConfig> {
	if (from === 1 || from === 2 || from === 3 || from === 4 || from === 5) {
		const prev = (old !== null && typeof old === "object" ? old : {}) as Partial<Static<typeof StoredConfig>>;
		return {
			pollIntervalSeconds: clampPollInterval(prev.pollIntervalSeconds),
			providers: Array.isArray(prev.providers) ? prev.providers : [],
		};
	}
	throw new Error(`Unsupported config schema version: ${from}`);
}

const ConfigDocument = providerQuotaPlugin.document("config", {
	schema: StoredConfig,
	version: 6,
	persist: true,
	checkpointWhen: () => true,
	initial: () => ({
		pollIntervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
		providers: [],
	}),
	migrate: (old, from) => migrateConfig(old, from),
});

type RuntimeCache = {
	readonly snapshots: Readonly<Record<string, ProviderQuotaSnapshot>>;
	readonly lastPollAt: string | null;
	readonly polling: boolean;
};

const INITIAL_RUNTIME: RuntimeCache = {
	snapshots: {},
	lastPollAt: null,
	polling: false,
};

function toPublicProvider(record: StoredProvider): ProviderConfig {
	return {
		id: record.id,
		name: record.name,
		adapter: record.adapter,
		baseUrl: record.baseUrl,
		enabled: record.enabled,
		hasSecret: Boolean(record.secretToken),
		...(record.authMode !== undefined ? { authMode: record.authMode } : {}),
		...(record.checkQuota !== undefined ? { checkQuota: record.checkQuota } : {}),
		...(record.adminTokenPath !== undefined ? { adminTokenPath: record.adminTokenPath } : {}),
	};
}

function buildQuotaState(config: Static<typeof StoredConfig>, runtime: RuntimeCache): QuotaState {
	const providers = config.providers.map(toPublicProvider);
	const snapshots: ProviderQuotaSnapshot[] = [];
	for (const provider of providers) {
		const snap = runtime.snapshots[provider.id];
		if (snap) snapshots.push(snap);
	}
	return {
		pollIntervalSeconds: config.pollIntervalSeconds,
		providers,
		snapshots,
		lastPollAt: runtime.lastPollAt,
		polling: runtime.polling,
	};
}

/** Local singleton owning the persisted config document (Chord P3 requires a local empty-params object for persist: true). */
const ProviderQuotaStore = providerQuotaPlugin.local("service", {
	version: 1,
	params: {},
	members: {
		quota: QuotaState,
		refresh: method(obj({ providerId: opt(str()) }), QuotaState),
		saveProvider: method(SaveProviderInput, QuotaState),
		deleteProvider: method(obj({ id: str() }), QuotaState),
		setPollInterval: method(
			obj({ seconds: int({ min: MIN_POLL_INTERVAL_SECONDS, max: MAX_POLL_INTERVAL_SECONDS }) }),
			QuotaState,
		),
	},
});

export default defineFacet((host) => {
	// Seeded singleton thing that anchors encrypted secrets for this plugin.
	thingServer(host, ProviderQuotaVaultKind, { implement: () => ({}) });

	host.serve(ProviderQuotaStore, (_params, self) => {
		const stored = self.document(ConfigDocument);
		const secrets = self.get(Secrets, {});
		const builtInVault = self.get(OneThing, { kind: FileVaultKind.name });
		const vaultAnchor = self.get(OneThing, { kind: ProviderQuotaVaultKind.name });
		const runtime = self.writable<RuntimeCache>(INITIAL_RUNTIME);

		let rescheduleTimer: (() => void) | undefined;

		const state = self.derive([stored, runtime], ([cfg, rt]) => buildQuotaState(cfg, rt));

		function dropSnapshot(id: string): void {
			const nextSnapshots = { ...runtime.value.snapshots };
			delete nextSnapshots[id];
			runtime.set({ ...runtime.value, snapshots: nextSnapshots });
		}

		async function requireVaultAnchor(ctx: Context): Promise<ThingId> {
			await until(builtInVault.thing, (id) => id !== "", ctx);
			const anchor = await until(vaultAnchor.thing, (id) => id !== "", ctx);
			return anchor as ThingId;
		}

		async function readSecretFor(record: StoredProvider, ctx: Context): Promise<string | undefined> {
			if (!record.secretToken) return undefined;
			const thing = await requireVaultAnchor(ctx);
			try {
				return await withSecret(
					secrets,
					{ thing, token: record.secretToken },
					(bytes) => new TextDecoder().decode(bytes),
					ctx,
				);
			} catch (error) {
				if (valueUnavailable(error)) return undefined;
				throw error;
			}
		}

		async function storeSecret(
			thing: ThingId,
			existingToken: string | undefined,
			plaintext: string,
			ctx: Context,
		): Promise<{ readonly token: string; readonly created: boolean }> {
			const bytes = new TextEncoder().encode(plaintext);
			try {
				if (existingToken) {
					try {
						await secrets.replace({ thing, token: existingToken, value: bytes }, ctx);
						return { token: existingToken, created: false };
					} catch (error) {
						if (!valueUnavailable(error)) throw error;
					}
				}
				const token = await secrets.put({ thing, value: bytes }, ctx);
				return { token, created: true };
			} finally {
				bytes.fill(0);
			}
		}

		async function removeSecret(thing: ThingId, token: string, ctx: Context): Promise<void> {
			try {
				await secrets.remove({ thing, token }, ctx);
			} catch (error) {
				if (!valueUnavailable(error)) throw error;
			}
		}

		async function pollProviders(
			providerId: string | undefined,
			ctx: Context,
			options?: { readonly forceRefresh?: boolean },
		): Promise<QuotaState> {
			const cfg = stored.value;
			const targets = providerId
				? cfg.providers.filter((p) => p.id === providerId)
				: cfg.providers.filter((p) => p.enabled);

			if (targets.length === 0) {
				return buildQuotaState(stored.value, runtime.value);
			}

			runtime.set({ ...runtime.value, polling: true });
			try {
				const results = await Promise.all(
					targets.map(async (record): Promise<ProviderQuotaSnapshot> => {
						try {
							const secret = await readSecretFor(record, ctx);
							const pub = toPublicProvider(record);
							return await fetchProviderQuota(pub, secret, fetch, {
								signal: ctx.abortSignal,
								...(options?.forceRefresh !== undefined ? { forceRefresh: options.forceRefresh } : {}),
							});
						} catch (error) {
							return {
								providerId: record.id,
								name: record.name,
								adapter: record.adapter,
								status: "error",
								updatedAt: new Date().toISOString(),
								errorMessage: error instanceof Error ? error.message || error.name : String(error),
							};
						}
					}),
				);
				const nextSnapshots: Record<string, ProviderQuotaSnapshot> = { ...runtime.value.snapshots };
				for (const snap of results) {
					nextSnapshots[snap.providerId] = snap;
				}
				runtime.set({
					snapshots: nextSnapshots,
					lastPollAt: new Date().toISOString(),
					polling: false,
				});
			} catch {
				runtime.set({ ...runtime.value, polling: false });
			}
			return buildQuotaState(stored.value, runtime.value);
		}

		self.onLive((ctx) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			let stopped = false;

			const clear = () => {
				if (timer !== undefined) {
					clearTimeout(timer);
					timer = undefined;
				}
			};

			const schedule = () => {
				clear();
				if (stopped || ctx.abortSignal?.aborted) return;
				const delayMs = Math.max(MIN_POLL_INTERVAL_SECONDS, stored.value.pollIntervalSeconds) * 1000;
				timer = setTimeout(() => {
					void pollProviders(undefined, ctx).finally(() => {
						schedule();
					});
				}, delayMs);
				timer.unref?.();
			};

			rescheduleTimer = schedule;
			ctx.abortSignal?.addEventListener(
				"abort",
				() => {
					stopped = true;
					clear();
					if (rescheduleTimer === schedule) rescheduleTimer = undefined;
				},
				{ once: true },
			);

			if (stored.value.providers.some((p) => p.enabled)) {
				void pollProviders(undefined, ctx).finally(() => {
					schedule();
				});
			} else {
				schedule();
			}
		});

		return {
			quota: state,
			refresh: async ({ providerId }, ctx) => pollProviders(providerId, ctx, { forceRefresh: true }),
			saveProvider: async (input, ctx) => {
				const name = input.name.trim();
				if (!name) throw invalid("args", "Provider name is required");

				const authMode = input.adapter === "openai" ? (input.authMode ?? "oauth") : undefined;
				const checkQuota = input.adapter === "custom-health" ? (input.checkQuota ?? true) : undefined;
				const adminTokenPath =
					input.adapter === "gemini-web2api" ? input.adminTokenPath?.trim() || undefined : undefined;
				const baseUrl = input.baseUrl.trim() || defaultBaseUrlFor(input.adapter, authMode);

				const existing = input.id ? stored.value.providers.find((p) => p.id === input.id) : undefined;
				const trimmedSecret = input.secret?.trim();
				const willHaveSecret =
					Boolean(trimmedSecret && trimmedSecret.length > 0) ||
					(Boolean(existing?.secretToken) && !input.clearSecret);

				if (
					baseUrl &&
					input.adapter !== "antigravity-acp" &&
					(input.adapter !== "custom-health" || willHaveSecret)
				) {
					try {
						assertSafeServerUrl(baseUrl);
					} catch (error) {
						throw invalid("args", error instanceof Error ? error.message : String(error));
					}
				}

				const trimmedId = input.id?.trim();
				const id = existing?.id ?? (trimmedId || randomUUID());
				let secretToken = existing?.secretToken;
				let createdSecret: { readonly thing: ThingId; readonly token: string } | undefined;
				if (trimmedSecret && trimmedSecret.length > 0) {
					const thing = await requireVaultAnchor(ctx);
					const saved = await storeSecret(thing, secretToken, trimmedSecret, ctx);
					secretToken = saved.token;
					if (saved.created) {
						createdSecret = { thing, token: saved.token };
					}
				} else if (input.clearSecret && secretToken) {
					const thing = await requireVaultAnchor(ctx);
					await removeSecret(thing, secretToken, ctx);
					secretToken = undefined;
				}

				const nextRecord: StoredProvider = {
					id,
					name,
					adapter: input.adapter,
					baseUrl,
					enabled: input.enabled,
					...(authMode !== undefined ? { authMode } : {}),
					...(checkQuota !== undefined ? { checkQuota } : {}),
					...(adminTokenPath !== undefined ? { adminTokenPath } : {}),
					...(secretToken !== undefined ? { secretToken } : {}),
				};

				try {
					await stored.change((draft) => {
						const idx = draft.providers.findIndex((p) => p.id === id);
						if (idx >= 0) {
							draft.providers[idx] = nextRecord;
						} else {
							draft.providers.push(nextRecord);
						}
					}, ctx);
				} catch (error) {
					if (createdSecret) {
						await removeSecret(createdSecret.thing, createdSecret.token, ctx);
					}
					throw error;
				}

				if (nextRecord.enabled) {
					return pollProviders(id, ctx);
				}
				dropSnapshot(id);
				return buildQuotaState(stored.value, runtime.value);
			},
			deleteProvider: async ({ id }, ctx) => {
				const existing = stored.value.providers.find((p) => p.id === id);
				if (existing?.secretToken) {
					const thing = await requireVaultAnchor(ctx);
					await removeSecret(thing, existing.secretToken, ctx);
				}
				await stored.change((draft) => {
					draft.providers = draft.providers.filter((p) => p.id !== id);
				}, ctx);
				dropSnapshot(id);
				return buildQuotaState(stored.value, runtime.value);
			},
			setPollInterval: async ({ seconds }, ctx) => {
				const clamped = clampPollInterval(seconds);
				await stored.change((draft) => {
					draft.pollIntervalSeconds = clamped;
				}, ctx);
				rescheduleTimer?.();
				return buildQuotaState(stored.value, runtime.value);
			},
		};
	});

	host.serve(
		ProviderQuota,
		(_params, _principal, _admitted, self) => {
			const service = self.get(ProviderQuotaStore, {});
			return {
				quota: service.quota,
				refresh: (args, ctx) => service.refresh(args, ctx),
				saveProvider: (args, ctx) => service.saveProvider(args, ctx),
				deleteProvider: (args, ctx) => service.deleteProvider(args, ctx),
				setPollInterval: (args, ctx) => service.setPollInterval(args, ctx),
			};
		},
		{ admit: admitOwner },
	);
});
