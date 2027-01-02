// Shared contract for Provider Quota (`binho.provider-quota`). Data only: imported by server and web facets.

import {
	admin,
	arr,
	bool,
	int,
	lit,
	method,
	nul,
	num,
	obj,
	opt,
	Server,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { providerQuotaPlugin } from "./plugin.ts";

export const DEFAULT_POLL_INTERVAL_SECONDS = 180;
export const MIN_POLL_INTERVAL_SECONDS = 15;
export const MAX_POLL_INTERVAL_SECONDS = 86_400;
export const DEFAULT_GEMINI_WEB2API_URL = "http://127.0.0.1:18990";
export const DEFAULT_GEMINI_APP2API_URL = "http://127.0.0.1:18989";
export const DEFAULT_GEMINI_ADMIN_TOKEN_PATH = "~/.gemini-web2api-go/admin-token.txt";
export const DEFAULT_ANTIGRAVITY_ACP_URL = "local://antigravity-acp";
export const DEFAULT_ANTHROPIC_URL = "https://api.anthropic.com";
export const DEFAULT_OPEN_DESIGN_URL = "https://amr-api.open-design.ai";

export const QuotaStatus = union([lit("ok"), lit("warn"), lit("critical"), lit("error"), lit("unknown")]);
export type QuotaStatus = Static<typeof QuotaStatus>;

export const QuotaWindow = obj({
	id: str(),
	label: str(),
	usedPct: opt(num()),
	remainingPct: opt(num()),
	used: opt(num()),
	limit: opt(num()),
	resetAt: opt(str()),
});
export type QuotaWindow = Static<typeof QuotaWindow>;

export const ProviderAdapterType = union([
	lit("openai"),
	lit("anthropic"),
	lit("radius"),
	lit("gemini-web2api"),
	lit("gemini-app2api"),
	lit("antigravity-acp"),
	lit("open-design"),
	lit("custom-health"),
]);
export type ProviderAdapterType = Static<typeof ProviderAdapterType>;

export const OpenAiAuthMode = union([lit("oauth"), lit("api-key"), lit("admin-key")]);
export type OpenAiAuthMode = Static<typeof OpenAiAuthMode>;

/** Public provider configuration returned to the client. Never includes secret material or vault tokens. */
export const ProviderConfig = obj({
	id: str(),
	name: str(),
	adapter: ProviderAdapterType,
	baseUrl: str(),
	enabled: bool(),
	hasSecret: bool(),
	authMode: opt(OpenAiAuthMode),
	checkQuota: opt(bool()),
	adminTokenPath: opt(str()),
});
export type ProviderConfig = Static<typeof ProviderConfig>;

export const AccountModelState = union([lit("verified"), lit("unverified"), lit("blocked")]);
export type AccountModelState = Static<typeof AccountModelState>;

export const AccountModelChip = obj({
	id: str(),
	label: str(),
	state: AccountModelState,
});
export type AccountModelChip = Static<typeof AccountModelChip>;

export const AccountTelemetrySummary = obj({
	requests: num(),
	successes: num(),
	failures: num(),
	outputBytes: num(),
	successRatePct: opt(num()),
	lastUsedAt: opt(str()),
	ready: bool(),
});
export type AccountTelemetrySummary = Static<typeof AccountTelemetrySummary>;

export const QuotaTierSummary = obj({
	tier: str(),
	label: str(),
	totalAccounts: num(),
	readyAccounts: num(),
	avgCurrentUsedPct: opt(num()),
});
export type QuotaTierSummary = Static<typeof QuotaTierSummary>;

export const ProviderAccountQuota = obj({
	id: str(),
	label: str(),
	planLabel: opt(str()),
	status: QuotaStatus,
	remainingPct: opt(num()),
	resetAt: opt(str()),
	overageCreditsRemaining: opt(num()),
	windows: opt(arr(QuotaWindow)),
	errorMessage: opt(str()),
	enabled: opt(bool()),
	modelChips: opt(arr(AccountModelChip)),
	telemetry: opt(AccountTelemetrySummary),
});
export type ProviderAccountQuota = Static<typeof ProviderAccountQuota>;

export const ProviderQuotaSnapshot = obj({
	providerId: str(),
	name: str(),
	adapter: ProviderAdapterType,
	planLabel: opt(str()),
	status: QuotaStatus,
	used: opt(num()),
	limit: opt(num()),
	remainingPct: opt(num()),
	balanceUsd: opt(num()),
	resetAt: opt(str()),
	windows: opt(arr(QuotaWindow)),
	accounts: opt(arr(ProviderAccountQuota)),
	tierSummaries: opt(arr(QuotaTierSummary)),
	updatedAt: str(),
	errorMessage: opt(str()),
});
export type ProviderQuotaSnapshot = Static<typeof ProviderQuotaSnapshot>;

export const QuotaState = obj({
	pollIntervalSeconds: int({ min: MIN_POLL_INTERVAL_SECONDS, max: MAX_POLL_INTERVAL_SECONDS }),
	providers: arr(ProviderConfig),
	snapshots: arr(ProviderQuotaSnapshot),
	lastPollAt: union([str(), nul()]),
	polling: bool(),
});
export type QuotaState = Static<typeof QuotaState>;

export const SaveProviderInput = obj({
	id: opt(str()),
	name: str(),
	adapter: ProviderAdapterType,
	baseUrl: str(),
	enabled: bool(),
	authMode: opt(OpenAiAuthMode),
	checkQuota: opt(bool()),
	adminTokenPath: opt(str()),
	/** Write-only secret value; never returned to the client. */
	secret: opt(str()),
	/** When true, removes any previously stored secret for this provider. */
	clearSecret: opt(bool()),
});
export type SaveProviderInput = Static<typeof SaveProviderInput>;

/** Seeded singleton thing owned by this plugin to bind encrypted provider secrets in `pi.secrets`. */
export const ProviderQuotaVaultKind = providerQuotaPlugin.thing("vault-anchor", {
	version: 1,
	seed: { name: "Provider Quota", input: {} },
	input: obj({}),
	ticks: {
		view: { label: messages.message("vaultAnchorTitle"), atLeast: admin, for: "people", gives: [] },
	},
});

/** Owner-only remote RPC for reading quota state, refreshing snapshots, and managing provider configs. */
export const ProviderQuota = providerQuotaPlugin.remote("quota", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {
		quota: QuotaState,
	},
	methods: {
		refresh: method(obj({ providerId: opt(str()) }), QuotaState),
		saveProvider: method(SaveProviderInput, QuotaState),
		deleteProvider: method(obj({ id: str() }), QuotaState),
		setPollInterval: method(
			obj({ seconds: int({ min: MIN_POLL_INTERVAL_SECONDS, max: MAX_POLL_INTERVAL_SECONDS }) }),
			QuotaState,
		),
	},
});

export const OpenProviderQuotaCommand = {
	id: providerQuotaPlugin.id("open"),
	title: messages.message("openCommandTitle"),
	searchTerms: [messages.message("openCommandSearch")],
} as const;

export const RefreshProviderQuotaCommand = {
	id: providerQuotaPlugin.id("refresh"),
	title: messages.message("refreshCommandTitle"),
	searchTerms: [messages.message("refreshCommandSearch")],
} as const;
