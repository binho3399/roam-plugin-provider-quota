// Add / edit provider form for Provider Quota settings.

import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { useId, useState } from "react";
import {
	DEFAULT_ANTIGRAVITY_ACP_URL,
	DEFAULT_GEMINI_ADMIN_TOKEN_PATH,
	DEFAULT_GEMINI_APP2API_URL,
	DEFAULT_GEMINI_WEB2API_URL,
	DEFAULT_OPEN_DESIGN_URL,
	type OpenAiAuthMode,
	type ProviderAdapterType,
	type ProviderConfig,
	type SaveProviderInput,
} from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./quota.module.css";
import { ADAPTER_LABEL_KEYS, defaultBaseUrlFor, PROVIDER_ADAPTERS } from "./quota-format.ts";

type SecretPlaceholderKey =
	| "secretPlaceholderNew"
	| "secretPlaceholderOptional"
	| "secretPlaceholderOauthAuto"
	| "secretPlaceholderAdminPassword"
	| "secretPlaceholderSessionCookie";

type AdapterFormCapabilities = {
	readonly showBaseUrl: boolean;
	readonly fixedBaseUrl?: string;
	readonly resetBaseUrl: string;
	readonly supportsAuthMode: boolean;
	readonly supportsCheckQuota: boolean;
	readonly supportsAdminTokenPath: boolean;
	readonly supportsSecret: boolean;
	readonly secretPlaceholder: SecretPlaceholderKey;
	readonly oauthSecretHint?: "openai" | "anthropic";
};

const ADAPTER_FORM_CAPABILITIES: Record<ProviderAdapterType, AdapterFormCapabilities> = {
	openai: {
		showBaseUrl: true,
		resetBaseUrl: "",
		supportsAuthMode: true,
		supportsCheckQuota: false,
		supportsAdminTokenPath: false,
		supportsSecret: true,
		secretPlaceholder: "secretPlaceholderNew",
		oauthSecretHint: "openai",
	},
	anthropic: {
		showBaseUrl: true,
		resetBaseUrl: "",
		supportsAuthMode: false,
		supportsCheckQuota: false,
		supportsAdminTokenPath: false,
		supportsSecret: true,
		secretPlaceholder: "secretPlaceholderOauthAuto",
		oauthSecretHint: "anthropic",
	},
	radius: {
		showBaseUrl: true,
		resetBaseUrl: "",
		supportsAuthMode: false,
		supportsCheckQuota: false,
		supportsAdminTokenPath: false,
		supportsSecret: true,
		secretPlaceholder: "secretPlaceholderNew",
	},
	"gemini-web2api": {
		showBaseUrl: true,
		resetBaseUrl: DEFAULT_GEMINI_WEB2API_URL,
		supportsAuthMode: false,
		supportsCheckQuota: false,
		supportsAdminTokenPath: true,
		supportsSecret: true,
		secretPlaceholder: "secretPlaceholderOptional",
	},
	"gemini-app2api": {
		showBaseUrl: true,
		resetBaseUrl: DEFAULT_GEMINI_APP2API_URL,
		supportsAuthMode: false,
		supportsCheckQuota: false,
		supportsAdminTokenPath: false,
		supportsSecret: true,
		secretPlaceholder: "secretPlaceholderAdminPassword",
	},
	"antigravity-acp": {
		showBaseUrl: false,
		fixedBaseUrl: DEFAULT_ANTIGRAVITY_ACP_URL,
		resetBaseUrl: "",
		supportsAuthMode: false,
		supportsCheckQuota: false,
		supportsAdminTokenPath: false,
		supportsSecret: false,
		secretPlaceholder: "secretPlaceholderNew",
	},
	"open-design": {
		showBaseUrl: true,
		resetBaseUrl: DEFAULT_OPEN_DESIGN_URL,
		supportsAuthMode: false,
		supportsCheckQuota: false,
		supportsAdminTokenPath: false,
		supportsSecret: true,
		secretPlaceholder: "secretPlaceholderSessionCookie",
	},
	"custom-health": {
		showBaseUrl: true,
		resetBaseUrl: "",
		supportsAuthMode: false,
		supportsCheckQuota: true,
		supportsAdminTokenPath: false,
		supportsSecret: true,
		secretPlaceholder: "secretPlaceholderNew",
	},
};

type ProviderDraft = {
	id?: string;
	name: string;
	adapter: ProviderAdapterType;
	baseUrl: string;
	enabled: boolean;
	authMode: OpenAiAuthMode;
	checkQuota: boolean;
	adminTokenPath: string;
	secret: string;
	clearSecret: boolean;
	hasSecret: boolean;
};

function initialDraft(provider: ProviderConfig | undefined): ProviderDraft {
	if (!provider) {
		return {
			name: "",
			adapter: "openai",
			baseUrl: "",
			enabled: true,
			authMode: "oauth",
			checkQuota: true,
			adminTokenPath: DEFAULT_GEMINI_ADMIN_TOKEN_PATH,
			secret: "",
			clearSecret: false,
			hasSecret: false,
		};
	}
	return {
		id: provider.id,
		name: provider.name,
		adapter: provider.adapter,
		baseUrl: provider.baseUrl,
		enabled: provider.enabled,
		authMode: provider.authMode ?? "oauth",
		checkQuota: provider.checkQuota ?? true,
		adminTokenPath: provider.adminTokenPath ?? DEFAULT_GEMINI_ADMIN_TOKEN_PATH,
		secret: "",
		clearSecret: false,
		hasSecret: provider.hasSecret,
	};
}

export type QuotaProviderFormProps = {
	readonly provider?: ProviderConfig;
	readonly busy: boolean;
	readonly onSave: (input: SaveProviderInput) => Promise<boolean>;
	readonly onCancel: () => void;
};

export function QuotaProviderForm({ provider, busy, onSave, onCancel }: QuotaProviderFormProps) {
	const { t } = useMessages(messages);
	const [draft, setDraft] = useState<ProviderDraft>(() => initialDraft(provider));
	const nameId = useId();
	const adapterId = useId();
	const authModeId = useId();
	const baseUrlId = useId();
	const adminTokenPathId = useId();
	const secretId = useId();
	const capabilities = ADAPTER_FORM_CAPABILITIES[draft.adapter];
	const isOpenAiOauth = capabilities.supportsAuthMode && draft.authMode === "oauth";
	const secretPlaceholder = draft.hasSecret
		? t("secretPlaceholderSaved")
		: isOpenAiOauth
			? t("secretPlaceholderOauthAuto")
			: t(capabilities.secretPlaceholder);

	return (
		<form
			className={styles.formCard}
			data-quota-provider-form=""
			onSubmit={async (e) => {
				e.preventDefault();
				const ok = await onSave({
					...(draft.id ? { id: draft.id } : {}),
					name: draft.name,
					adapter: draft.adapter,
					baseUrl: capabilities.fixedBaseUrl ?? draft.baseUrl,
					enabled: draft.enabled,
					...(capabilities.supportsAuthMode ? { authMode: draft.authMode } : {}),
					...(capabilities.supportsCheckQuota ? { checkQuota: draft.checkQuota } : {}),
					...(capabilities.supportsAdminTokenPath && draft.adminTokenPath.trim()
						? { adminTokenPath: draft.adminTokenPath.trim() }
						: {}),
					...(capabilities.supportsSecret && draft.secret.trim() ? { secret: draft.secret.trim() } : {}),
					...(capabilities.supportsSecret && draft.clearSecret ? { clearSecret: true } : {}),
				});
				if (ok) onCancel();
			}}
		>
			<div className={styles.fieldRow}>
				<label htmlFor={nameId}>{t("providerNameLabel")}</label>
				<input
					id={nameId}
					type="text"
					required
					className={styles.input}
					value={draft.name}
					onChange={(e) => setDraft({ ...draft, name: e.target.value })}
					placeholder={t("namePlaceholder")}
				/>
			</div>

			<div className={styles.fieldRow}>
				<label htmlFor={adapterId}>{t("adapterLabel")}</label>
				<select
					id={adapterId}
					className={styles.select}
					value={draft.adapter}
					onChange={(e) => {
						const nextAdapter = e.target.value as ProviderAdapterType;
						const trimmedBaseUrl = draft.baseUrl.trim();
						const prevDefault = defaultBaseUrlFor(draft.adapter, draft.authMode);
						const shouldResetBaseUrl = trimmedBaseUrl === "" || trimmedBaseUrl === prevDefault;
						const nextBaseUrl = shouldResetBaseUrl
							? ADAPTER_FORM_CAPABILITIES[nextAdapter].resetBaseUrl
							: draft.baseUrl;
						setDraft({
							...draft,
							adapter: nextAdapter,
							baseUrl: nextBaseUrl,
							adminTokenPath: draft.adminTokenPath || DEFAULT_GEMINI_ADMIN_TOKEN_PATH,
						});
					}}
				>
					{PROVIDER_ADAPTERS.map((adapter) => (
						<option key={adapter} value={adapter}>
							{t(ADAPTER_LABEL_KEYS[adapter])}
						</option>
					))}
				</select>
			</div>

			{capabilities.supportsAuthMode && (
				<div className={styles.fieldRow}>
					<label htmlFor={authModeId}>{t("authModeLabel")}</label>
					<select
						id={authModeId}
						className={styles.select}
						value={draft.authMode}
						onChange={(e) => setDraft({ ...draft, authMode: e.target.value as OpenAiAuthMode })}
					>
						<option value="oauth">{t("authModeOauth")}</option>
						<option value="api-key">{t("authModeApiKey")}</option>
						<option value="admin-key">{t("authModeAdminKey")}</option>
					</select>
				</div>
			)}

			{capabilities.showBaseUrl ? (
				<div className={styles.fieldRow}>
					<label htmlFor={baseUrlId}>{t("baseUrlLabel")}</label>
					<input
						id={baseUrlId}
						type="url"
						className={styles.input}
						value={draft.baseUrl}
						onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
						placeholder={defaultBaseUrlFor(draft.adapter, draft.authMode)}
					/>
				</div>
			) : (
				<p className={styles.muted} data-quota-antigravity-hint="">
					{t("antigravityAcpHint")}
				</p>
			)}

			{capabilities.supportsCheckQuota && (
				<label className={styles.checkboxRow}>
					<input
						type="checkbox"
						checked={draft.checkQuota}
						onChange={(e) => setDraft({ ...draft, checkQuota: e.target.checked })}
					/>
					<span>{t("checkQuotaLabel")}</span>
				</label>
			)}

			{capabilities.supportsAdminTokenPath && (
				<div className={styles.fieldRow}>
					<label htmlFor={adminTokenPathId}>{t("adminTokenPathLabel")}</label>
					<input
						id={adminTokenPathId}
						type="text"
						className={styles.input}
						value={draft.adminTokenPath}
						onChange={(e) => setDraft({ ...draft, adminTokenPath: e.target.value })}
						placeholder={DEFAULT_GEMINI_ADMIN_TOKEN_PATH}
						data-quota-admin-token-path=""
					/>
					<span className={styles.muted}>{t("adminTokenPathHint")}</span>
				</div>
			)}

			{capabilities.supportsSecret && (
				<>
					<div className={styles.fieldRow}>
						<label htmlFor={secretId}>{t("secretLabel")}</label>
						<input
							id={secretId}
							type="password"
							autoComplete="off"
							className={styles.input}
							value={draft.secret}
							onChange={(e) => setDraft({ ...draft, secret: e.target.value, clearSecret: false })}
							placeholder={secretPlaceholder}
						/>
						{capabilities.oauthSecretHint === "openai" && isOpenAiOauth && (
							<span className={styles.muted}>{t("openAiOauthAutoHint")}</span>
						)}
						{capabilities.oauthSecretHint === "anthropic" && (
							<span className={styles.muted} data-quota-anthropic-hint="">
								{t("anthropicOauthAutoHint")}
							</span>
						)}
						{draft.adapter === "open-design" && (
							<span className={styles.muted} data-quota-opendesign-hint="">
								{t("openDesignHint")}
							</span>
						)}
					</div>

					{draft.hasSecret && (
						<label className={styles.checkboxRow}>
							<input
								type="checkbox"
								checked={draft.clearSecret}
								onChange={(e) =>
									setDraft({
										...draft,
										clearSecret: e.target.checked,
										...(e.target.checked ? { secret: "" } : {}),
									})
								}
							/>
							<span>{t("clearSecretLabel")}</span>
						</label>
					)}
				</>
			)}

			<label className={styles.checkboxRow}>
				<input
					type="checkbox"
					checked={draft.enabled}
					onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
				/>
				<span>{t("enabledLabel")}</span>
			</label>

			<div className={styles.formActions}>
				<button type="button" className={styles.btn} onClick={onCancel}>
					{t("cancel")}
				</button>
				<button type="submit" className={styles.btnPrimary} disabled={busy || !draft.name.trim()}>
					{t("save")}
				</button>
			</div>
		</form>
	);
}
