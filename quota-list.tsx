// Status list view for Provider Quota: provider cards, progress bars, windows, balances, and MTD spend.

import { AddIcon, RefreshIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import type { ProviderAdapterType, ProviderQuotaSnapshot, QuotaState, QuotaStatus, QuotaWindow } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./quota.module.css";
import {
	ADAPTER_LABEL_KEYS,
	type AdapterLabelKey,
	formatCompactBytes,
	formatRelativeTime,
	formatResetTime,
	type ResetTimeLabels,
	statusFromRemainingPct,
} from "./quota-format.ts";

export type AdapterTranslator = (key: AdapterLabelKey) => string;

export function adapterLabel(adapter: ProviderAdapterType, t: AdapterTranslator): string {
	return t(ADAPTER_LABEL_KEYS[adapter]);
}

export function dotClass(status: QuotaStatus): string {
	switch (status) {
		case "ok":
			return styles.dotOk;
		case "warn":
			return styles.dotWarn;
		case "critical":
			return styles.dotCritical;
		case "error":
			return styles.dotError;
		case "unknown":
			return styles.dotUnknown;
	}
}

function barClass(status: QuotaStatus): string {
	switch (status) {
		case "critical":
		case "error":
			return styles.barCritical;
		case "warn":
			return styles.barWarn;
		default:
			return styles.barOk;
	}
}

function ProgressBar({ pct, status }: { readonly pct: number; readonly status: QuotaStatus }) {
	return (
		<span className={styles.barTrack} aria-hidden="true">
			<span
				className={`${styles.barFill} ${barClass(status)}`}
				style={{ inlineSize: `${Math.max(0, Math.min(100, pct))}%` }}
			/>
		</span>
	);
}

function formatQuotaValue(value: number): string {
	return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function QuotaLimitRow({
	used,
	limit,
	label,
	remainingLabel,
}: {
	readonly used: number | undefined;
	readonly limit: number;
	readonly label: string;
	readonly remainingLabel: string;
}) {
	const remaining = used !== undefined ? Math.max(0, limit - used) : undefined;
	return (
		<div className={styles.metricRow} data-quota-limit="">
			<span>{label}</span>
			<strong>
				{remaining !== undefined
					? `${formatQuotaValue(remaining)} / ${formatQuotaValue(limit)} ${remainingLabel}`
					: formatQuotaValue(limit)}
			</strong>
		</div>
	);
}

function QuotaWindowsList({
	windows,
	resetLabels,
}: {
	readonly windows: readonly QuotaWindow[];
	readonly resetLabels: ResetTimeLabels;
}) {
	return (
		<div className={styles.windows}>
			{windows.map((win) => {
				const winReset = formatResetTime(win.resetAt, undefined, resetLabels);
				const winStatus = statusFromRemainingPct(win.remainingPct);
				return (
					<div key={win.id} className={styles.windowRow}>
						<div className={styles.windowMeta}>
							<span>{win.label}</span>
							<span>
								{win.remainingPct !== undefined ? `${Math.round(win.remainingPct)}%` : "—"}
								{winReset ? ` · ${winReset}` : ""}
							</span>
						</div>
						{win.remainingPct !== undefined && <ProgressBar pct={win.remainingPct} status={winStatus} />}
					</div>
				);
			})}
		</div>
	);
}

export type QuotaListProps = {
	readonly state: QuotaState | undefined;
	readonly busy: boolean;
	readonly refreshingTarget?: string | "all" | null;
	readonly onRefresh: (providerId?: string) => void;
	readonly onAddFirst: () => void;
};

export function QuotaList({ state, busy, refreshingTarget, onRefresh, onAddFirst }: QuotaListProps) {
	const { t } = useMessages(messages);

	if (!state) {
		return <p className={styles.muted}>{t("refreshing")}</p>;
	}
	if (state.providers.length === 0) {
		return (
			<div className={styles.empty}>
				<p className={styles.emptyTitle}>{t("emptyTitle")}</p>
				<p className={styles.muted}>{t("emptyHint")}</p>
				<button type="button" className={styles.btnPrimary} onClick={onAddFirst} data-quota-add-first="">
					<AddIcon aria-hidden="true" />
					<span>{t("addProvider")}</span>
				</button>
			</div>
		);
	}

	const resetLabels: ResetTimeLabels = {
		soon: t("resetSoon"),
		minutes: (minutes) => t("resetInMinutes", minutes),
		hours: (hours) => t("resetInHours", hours),
		hoursMinutes: (hours, minutes) => t("resetInHoursMinutes", hours, minutes),
		days: (days, hours) => t("resetInDays", days, hours),
	};

	const snapshotMap = new Map<string, ProviderQuotaSnapshot>(state.snapshots.map((s) => [s.providerId, s]));

	return (
		<>
			<ul className={styles.list}>
				{state.providers.map((provider) => {
					const snap = snapshotMap.get(provider.id);
					const status: QuotaStatus = !provider.enabled ? "unknown" : (snap?.status ?? "unknown");
					const resetText = formatResetTime(snap?.resetAt, undefined, resetLabels);
					return (
						<li key={provider.id} className={styles.card} data-quota-provider={provider.id}>
							<div className={styles.cardTop}>
								<span className={styles.cardTitle}>
									<span className={`${styles.dot} ${dotClass(status)}`} aria-hidden="true" />
									<span className={styles.cardName}>{provider.name}</span>
									<span className={styles.badge}>{adapterLabel(provider.adapter, t)}</span>
									{snap?.planLabel && <span className={styles.planBadge}>{snap.planLabel}</span>}
									{!provider.enabled && <span className={styles.badge}>{t("disabledBadge")}</span>}
								</span>
								{provider.enabled && (
									<button
										type="button"
										className={styles.iconBtn}
										aria-label={`${t("refreshProvider")} ${provider.name}`}
										title={t("refreshProvider")}
										disabled={busy}
										onClick={() => onRefresh(provider.id)}
										data-quota-refresh-provider={provider.id}
										data-quota-refreshing={busy && refreshingTarget === provider.id ? "" : undefined}
									>
										<span
											className={
												busy && refreshingTarget === provider.id
													? `${styles.spinWrap} ${styles.spin}`
													: styles.spinWrap
											}
											aria-hidden="true"
										>
											<RefreshIcon aria-hidden="true" />
										</span>
									</button>
								)}
							</div>

							{!snap ? (
								<p className={styles.muted}>{provider.enabled ? t("notPolledYet") : provider.baseUrl}</p>
							) : snap.accounts && snap.accounts.length > 0 ? (
								<>
									{snap.tierSummaries && snap.tierSummaries.length > 0 && (
										<div className={styles.tierSummaryBar} data-quota-tier-summaries="">
											{snap.tierSummaries.map((ts) => (
												<div key={ts.tier} className={styles.tierSummaryRow}>
													<span className={styles.tierSummaryLabel}>{ts.label}</span>
													<span className={styles.tierSummaryMeta}>
														{t("accountsCount", ts.totalAccounts)} ·{" "}
														{t("tierReadyCount", ts.readyAccounts)}
														{ts.avgCurrentUsedPct !== undefined
															? ` · ${t("tierAvgUsed", ts.avgCurrentUsedPct)}`
															: ""}
													</span>
												</div>
											))}
										</div>
									)}
									<ul className={styles.accountList}>
										{snap.accounts.map((account) => {
											const telemetry = account.telemetry;
											const hasTelemetry = telemetry !== undefined;
											const relLastUsed = hasTelemetry
												? formatRelativeTime(telemetry.lastUsedAt)
												: undefined;
											const healthPill = hasTelemetry
												? account.enabled === false
													? t("statusOff")
													: telemetry.successRatePct !== undefined
														? t("okRate", telemetry.successRatePct)
														: telemetry.ready
															? t("statusReady")
															: account.remainingPct !== undefined
																? `${Math.round(account.remainingPct)}%`
																: undefined
												: undefined;
											return (
												<li key={account.id} className={styles.accountItem} data-quota-account={account.id}>
													<div className={styles.accountHeader}>
														<span className={styles.cardTitle}>
															<span
																className={`${styles.dot} ${dotClass(account.status)}`}
																aria-hidden="true"
															/>
															<span className={styles.accountLabel}>{account.label}</span>
														</span>
														<span className={styles.headerActions}>
															{account.planLabel && (
																<span className={styles.planBadge}>{account.planLabel}</span>
															)}
															{hasTelemetry ? (
																healthPill && <span className={styles.healthPill}>{healthPill}</span>
															) : (
																<>
																	{account.overageCreditsRemaining !== undefined &&
																		account.overageCreditsRemaining > 0 && (
																			<span className={styles.overageBadge}>
																				{t("overageCredits")}: {account.overageCreditsRemaining}
																			</span>
																		)}
																	{account.remainingPct !== undefined && (
																		<strong>{Math.round(account.remainingPct)}%</strong>
																	)}
																</>
															)}
														</span>
													</div>

													{account.modelChips && account.modelChips.length > 0 && (
														<div className={styles.modelChipsRow} data-quota-model-chips="">
															{account.modelChips.map((chip) => (
																<span
																	key={chip.id}
																	className={`${styles.modelChip} ${chip.state === "blocked" ? styles.modelChipBlocked : ""}`}
																>
																	<span
																		className={`${styles.modelChipDot} ${chip.state === "verified" ? styles.modelChipDotVerified : chip.state === "blocked" ? styles.modelChipDotBlocked : styles.modelChipDotUnverified}`}
																		aria-hidden="true"
																	/>
																	{chip.label}
																</span>
															))}
														</div>
													)}

													{account.windows && account.windows.length > 0 && (
														<QuotaWindowsList windows={account.windows} resetLabels={resetLabels} />
													)}

													{hasTelemetry && (
														<div className={styles.telemetryFooter} data-quota-telemetry="">
															<span>
																✓ {telemetry.successes} · ✕ {telemetry.failures} ·{" "}
																{formatCompactBytes(telemetry.outputBytes)}
															</span>
															<span>{relLastUsed ?? t("statusIdle")}</span>
														</div>
													)}

													{account.errorMessage && (
														<p className={styles.errorText}>{account.errorMessage}</p>
													)}
												</li>
											);
										})}
									</ul>
									{snap.limit !== undefined && (
										<QuotaLimitRow
											used={snap.used}
											limit={snap.limit}
											label={t("chipLabel")}
											remainingLabel={t("remainingLabel")}
										/>
									)}
									{snap.errorMessage && <p className={styles.errorText}>{snap.errorMessage}</p>}
								</>
							) : (
								<>
									{snap.remainingPct !== undefined && (
										<>
											<div className={styles.metricRow}>
												<strong>
													{Math.round(snap.remainingPct)}% {t("remainingLabel")}
												</strong>
												{resetText && (
													<span className={styles.muted}>
														{t("resetsLabel")} {resetText}
													</span>
												)}
											</div>
											<ProgressBar pct={snap.remainingPct} status={snap.status} />
										</>
									)}

									{snap.balanceUsd !== undefined && (
										<div className={styles.metricRow}>
											<span>{t("balanceLabel")}</span>
											<strong>${snap.balanceUsd.toFixed(2)}</strong>
										</div>
									)}

									{snap.used !== undefined && snap.limit === undefined && (
										<div className={styles.metricRow}>
											<span>{t("mtdCost")}</span>
											<strong>${snap.used.toFixed(2)}</strong>
										</div>
									)}

									{snap.limit !== undefined && (
										<QuotaLimitRow
											used={snap.used}
											limit={snap.limit}
											label={t("chipLabel")}
											remainingLabel={t("remainingLabel")}
										/>
									)}

									{snap.windows && snap.windows.length > 0 && (
										<QuotaWindowsList windows={snap.windows} resetLabels={resetLabels} />
									)}

									{snap.errorMessage && <p className={styles.errorText}>{snap.errorMessage}</p>}
								</>
							)}
						</li>
					);
				})}
			</ul>

			<div className={styles.footer}>
				<span>
					{state.lastPollAt
						? `${t("lastUpdated")}: ${new Date(state.lastPollAt).toLocaleTimeString()}`
						: t("notPolledYet")}
				</span>
				<span>{state.pollIntervalSeconds}s</span>
			</div>
		</>
	);
}
