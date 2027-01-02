// Settings view for Provider Quota: poll interval configuration and provider list management.

import { AddIcon, DeleteIcon, EditIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useId, useState } from "react";
import {
	DEFAULT_ANTHROPIC_URL,
	DEFAULT_ANTIGRAVITY_ACP_URL,
	DEFAULT_GEMINI_ADMIN_TOKEN_PATH,
	DEFAULT_GEMINI_APP2API_URL,
	DEFAULT_GEMINI_WEB2API_URL,
	DEFAULT_OPEN_DESIGN_URL,
	DEFAULT_POLL_INTERVAL_SECONDS,
	MAX_POLL_INTERVAL_SECONDS,
	MIN_POLL_INTERVAL_SECONDS,
	type ProviderConfig,
	type QuotaState,
	type SaveProviderInput,
} from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./quota.module.css";
import { defaultBaseUrlFor } from "./quota-format.ts";
import { adapterLabel } from "./quota-list.tsx";
import { QuotaProviderForm } from "./quota-provider-form.tsx";

type QuickAddLabelKey =
	| "quickAddChatGptCodex"
	| "quickAddAnthropic"
	| "quickAddGeminiWeb2Api"
	| "quickAddGeminiApp2Api"
	| "quickAddAntigravityAcp"
	| "quickAddOpenDesign";

type QuickAddPreset = {
	readonly key: string;
	readonly dataAttrs:
		| { readonly "data-quota-quick-add-openai-oauth": "" }
		| { readonly "data-quota-quick-add-anthropic": "" }
		| { readonly "data-quota-quick-add-gemini": "" }
		| { readonly "data-quota-quick-add-gemini-app2api": "" }
		| { readonly "data-quota-quick-add-antigravity-acp": "" }
		| { readonly "data-quota-quick-add-open-design": "" };
	readonly labelKey: QuickAddLabelKey;
	readonly isConfigured: (provider: ProviderConfig) => boolean;
	readonly input: SaveProviderInput;
};

const QUICK_ADD_PRESETS: readonly QuickAddPreset[] = [
	{
		key: "openai-oauth",
		dataAttrs: { "data-quota-quick-add-openai-oauth": "" },
		labelKey: "quickAddChatGptCodex",
		isConfigured: (p) => p.adapter === "openai" && (p.authMode ?? "oauth") === "oauth",
		input: {
			name: "ChatGPT / Codex",
			adapter: "openai",
			authMode: "oauth",
			baseUrl: defaultBaseUrlFor("openai", "oauth"),
			enabled: true,
		},
	},
	{
		key: "anthropic",
		dataAttrs: { "data-quota-quick-add-anthropic": "" },
		labelKey: "quickAddAnthropic",
		isConfigured: (p) => p.adapter === "anthropic",
		input: {
			name: "Claude / Anthropic",
			adapter: "anthropic",
			baseUrl: DEFAULT_ANTHROPIC_URL,
			enabled: true,
		},
	},
	{
		key: "gemini-web2api",
		dataAttrs: { "data-quota-quick-add-gemini": "" },
		labelKey: "quickAddGeminiWeb2Api",
		isConfigured: (p) => p.adapter === "gemini-web2api",
		input: {
			name: "Gemini Web2API",
			adapter: "gemini-web2api",
			baseUrl: DEFAULT_GEMINI_WEB2API_URL,
			adminTokenPath: DEFAULT_GEMINI_ADMIN_TOKEN_PATH,
			enabled: true,
		},
	},
	{
		key: "gemini-app2api",
		dataAttrs: { "data-quota-quick-add-gemini-app2api": "" },
		labelKey: "quickAddGeminiApp2Api",
		isConfigured: (p) => p.adapter === "gemini-app2api",
		input: {
			name: "Gemini App2API",
			adapter: "gemini-app2api",
			baseUrl: DEFAULT_GEMINI_APP2API_URL,
			enabled: true,
		},
	},
	{
		key: "antigravity-acp",
		dataAttrs: { "data-quota-quick-add-antigravity-acp": "" },
		labelKey: "quickAddAntigravityAcp",
		isConfigured: (p) => p.adapter === "antigravity-acp",
		input: {
			name: "Antigravity ACP",
			adapter: "antigravity-acp",
			baseUrl: DEFAULT_ANTIGRAVITY_ACP_URL,
			enabled: true,
		},
	},
	{
		key: "open-design",
		dataAttrs: { "data-quota-quick-add-open-design": "" },
		labelKey: "quickAddOpenDesign",
		isConfigured: (p) => p.adapter === "open-design",
		input: {
			name: "OpenDesign Cloud",
			adapter: "open-design",
			baseUrl: DEFAULT_OPEN_DESIGN_URL,
			enabled: true,
		},
	},
];

export type QuotaSettingsProps = {
	readonly state: QuotaState | undefined;
	readonly busy: boolean;
	readonly initialAdding: boolean;
	readonly onSaveProvider: (input: SaveProviderInput) => Promise<boolean>;
	readonly onDeleteProvider: (id: string) => void;
	readonly onSetPollInterval: (seconds: number) => void;
};

export function QuotaSettings({
	state,
	busy,
	initialAdding,
	onSaveProvider,
	onDeleteProvider,
	onSetPollInterval,
}: QuotaSettingsProps) {
	const { t } = useMessages(messages);
	const [pollInput, setPollInput] = useState(String(state?.pollIntervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS));
	const [pollError, setPollError] = useState<string | null>(null);
	const [formMode, setFormMode] = useState<
		{ readonly kind: "add" } | { readonly kind: "edit"; readonly provider: ProviderConfig } | null
	>(initialAdding ? { kind: "add" } : null);
	const pollFieldId = useId();

	useEffect(() => {
		if (state?.pollIntervalSeconds !== undefined) {
			setPollInput(String(state.pollIntervalSeconds));
			setPollError(null);
		}
	}, [state?.pollIntervalSeconds]);

	function handlePollSave() {
		const trimmed = pollInput.trim();
		const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
		if (!Number.isInteger(parsed) || parsed < MIN_POLL_INTERVAL_SECONDS || parsed > MAX_POLL_INTERVAL_SECONDS) {
			setPollError(t("pollIntervalError", MIN_POLL_INTERVAL_SECONDS, MAX_POLL_INTERVAL_SECONDS));
			return;
		}
		setPollError(null);
		onSetPollInterval(parsed);
	}

	return (
		<div className={styles.settings} data-quota-settings-view="">
			<div className={styles.fieldRow}>
				<label htmlFor={pollFieldId}>{t("pollIntervalLabel")}</label>
				<div className={styles.inlineRow}>
					<input
						id={pollFieldId}
						type="number"
						min={MIN_POLL_INTERVAL_SECONDS}
						max={MAX_POLL_INTERVAL_SECONDS}
						className={styles.input}
						value={pollInput}
						onChange={(e) => {
							setPollInput(e.target.value);
							if (pollError) setPollError(null);
						}}
						data-quota-poll-input=""
					/>
					<button
						type="button"
						className={styles.btn}
						disabled={busy}
						onClick={handlePollSave}
						data-quota-poll-save=""
					>
						{t("save")}
					</button>
				</div>
				{pollError && (
					<p className={styles.errorText} role="alert" data-quota-poll-error="">
						{pollError}
					</p>
				)}
			</div>

			{formMode ? (
				<QuotaProviderForm
					key={formMode.kind === "edit" ? formMode.provider.id : "new"}
					provider={formMode.kind === "edit" ? formMode.provider : undefined}
					busy={busy}
					onSave={onSaveProvider}
					onCancel={() => setFormMode(null)}
				/>
			) : (
				<>
					{state && state.providers.length > 0 && (
						<ul className={styles.settingsList}>
							{state.providers.map((provider) => (
								<li key={provider.id} className={styles.settingsItem} data-quota-settings-item={provider.id}>
									<div className={styles.settingsItemInfo}>
										<strong>{provider.name}</strong>
										<span className={styles.muted}>
											{adapterLabel(provider.adapter, t)}
											{provider.hasSecret ? ` · ${t("savedSecretBadge")}` : ""}
										</span>
									</div>
									<div className={styles.settingsItemActions}>
										<input
											type="checkbox"
											aria-label={`${t("enabledLabel")} ${provider.name}`}
											checked={provider.enabled}
											disabled={busy}
											data-quota-toggle={provider.id}
											onChange={(e) =>
												void onSaveProvider({
													id: provider.id,
													name: provider.name,
													adapter: provider.adapter,
													baseUrl: provider.baseUrl,
													enabled: e.target.checked,
													...(provider.authMode ? { authMode: provider.authMode } : {}),
													...(provider.checkQuota !== undefined
														? { checkQuota: provider.checkQuota }
														: {}),
													...(provider.adminTokenPath ? { adminTokenPath: provider.adminTokenPath } : {}),
												})
											}
										/>
										<button
											type="button"
											className={styles.iconBtn}
											aria-label={`${t("editProvider")} ${provider.name}`}
											title={t("editProvider")}
											data-quota-edit={provider.id}
											onClick={() => setFormMode({ kind: "edit", provider })}
										>
											<EditIcon aria-hidden="true" />
										</button>
										<button
											type="button"
											className={`${styles.iconBtn} ${styles.btnDanger}`}
											aria-label={`${t("deleteProvider")} ${provider.name}`}
											title={t("deleteProvider")}
											disabled={busy}
											data-quota-delete={provider.id}
											onClick={() => onDeleteProvider(provider.id)}
										>
											<DeleteIcon aria-hidden="true" />
										</button>
									</div>
								</li>
							))}
						</ul>
					)}
					<div className={styles.settingsActions}>
						<button
							type="button"
							className={styles.btnPrimary}
							onClick={() => setFormMode({ kind: "add" })}
							data-quota-add-btn=""
						>
							<AddIcon aria-hidden="true" />
							<span>{t("addProvider")}</span>
						</button>
						{QUICK_ADD_PRESETS.filter((preset) => !state?.providers.some(preset.isConfigured)).map((preset) => (
							<button
								key={preset.key}
								type="button"
								className={styles.btn}
								disabled={busy}
								{...preset.dataAttrs}
								onClick={() => void onSaveProvider(preset.input)}
							>
								{t(preset.labelKey)}
							</button>
						))}
					</div>
				</>
			)}
		</div>
	);
}
