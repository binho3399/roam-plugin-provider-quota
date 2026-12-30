// Web facet for Provider Quota: Title Bar chip via pageHold, Popover shell, and Cmd+K commands.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	ArrowBackIcon,
	command,
	ErrorLine,
	MonitoringIcon,
	Popover,
	pageHold,
	RefreshIcon,
	SettingsIcon,
	useAction,
	useCommand,
	useHeld,
	useMe,
	useMessages,
	usePopup,
} from "@earendil-works/pi-roam/v1/web";
import { TitleBarItem } from "@earendil-works/pi-roam/v1/web/chrome";
import { useId, useState } from "react";
import {
	OpenProviderQuotaCommand,
	ProviderQuota,
	type QuotaState,
	type QuotaStatus,
	RefreshProviderQuotaCommand,
	type SaveProviderInput,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { providerQuotaPlugin } from "./plugin.ts";
import styles from "./quota.module.css";
import { aggregateStatus, lowestNumber } from "./quota-format.ts";
import { dotClass, QuotaList } from "./quota-list.tsx";
import { QuotaSettings } from "./quota-settings.tsx";

const STATE_READ = ["quota"] as const;

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	command(self, { ...OpenProviderQuotaCommand, icon: MonitoringIcon });
	command(self, { ...RefreshProviderQuotaCommand, icon: RefreshIcon });
	pageHold(self, ProviderQuotaHold);
});

function summarizeChip(
	state: QuotaState | undefined,
	baseLabel: string,
	errLabel: string,
): { status: QuotaStatus; label: string } {
	if (!state || state.providers.length === 0) {
		return { status: "unknown", label: baseLabel };
	}
	const enabledIds = new Set(state.providers.filter((p) => p.enabled).map((p) => p.id));
	const activeSnapshots = state.snapshots.filter((s) => enabledIds.has(s.providerId));
	if (activeSnapshots.length === 0) {
		return { status: "unknown", label: baseLabel };
	}
	const status = aggregateStatus(activeSnapshots.map((s) => s.status));
	if (status === "error") {
		return { status, label: `${baseLabel} · ${errLabel}` };
	}
	const lowestPct = lowestNumber(activeSnapshots.map((s) => s.remainingPct));
	if (lowestPct !== undefined) {
		return { status, label: `${baseLabel} · ${Math.round(lowestPct)}%` };
	}
	return { status, label: baseLabel };
}

function ProviderQuotaHold() {
	const me = useMe();
	const isOwner = me?.kind === "person" && me.owner;
	const hold = useHeld(ProviderQuota, isOwner ? {} : undefined, STATE_READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const state = held?.data.quota;
	const action = useAction(held);
	const popup = usePopup();
	const headingId = useId();
	const { t } = useMessages(messages);
	const [view, setView] = useState<"status" | "settings">("status");

	useCommand(OpenProviderQuotaCommand, isOwner ? () => popup.onOpenChange(true) : undefined);
	useCommand(RefreshProviderQuotaCommand, held ? () => action.run((ctx) => held.plain.refresh({}, ctx)) : undefined);

	if (!isOwner) return null;

	const chip = summarizeChip(state, t("chipLabel"), t("chipErr"));

	return (
		<TitleBarItem id={providerQuotaPlugin.id("status")}>
			<Popover.Root popup={popup}>
				<Popover.Trigger
					className={styles.chip}
					data-provider-quota-chip=""
					data-quota-status={chip.status}
					aria-label={t("chipAriaLabel")}
					title={t("panelTitle")}
				>
					<span className={`${styles.dot} ${dotClass(chip.status)}`} aria-hidden="true" />
					<span className={styles.chipLabel}>{chip.label}</span>
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Positioner
						positionMethod="fixed"
						side="bottom"
						align="end"
						sideOffset={8}
						collisionPadding={12}
					>
						<Popover.Popup className={styles.panel} aria-labelledby={headingId} data-provider-quota-panel="">
							{popup.open && (
								<QuotaPanel
									headingId={headingId}
									state={state}
									view={view}
									setView={setView}
									pending={action.pending}
									error={action.error}
									onRefresh={(providerId) => {
										if (!held) return;
										void action.run((ctx) => held.plain.refresh(providerId ? { providerId } : {}, ctx));
									}}
									onSaveProvider={async (input) => {
										if (!held) return false;
										const res = await action.run((ctx) => held.plain.saveProvider(input, ctx));
										return res.kind === "done";
									}}
									onDeleteProvider={(id) => {
										if (!held) return;
										void action.run((ctx) => held.plain.deleteProvider({ id }, ctx));
									}}
									onSetPollInterval={(seconds) => {
										if (!held) return;
										void action.run((ctx) => held.plain.setPollInterval({ seconds }, ctx));
									}}
								/>
							)}
						</Popover.Popup>
					</Popover.Positioner>
				</Popover.Portal>
			</Popover.Root>
		</TitleBarItem>
	);
}

type QuotaPanelProps = {
	readonly headingId: string;
	readonly state: QuotaState | undefined;
	readonly view: "status" | "settings";
	readonly setView: (view: "status" | "settings") => void;
	readonly pending: boolean;
	readonly error: string | undefined;
	readonly onRefresh: (providerId?: string) => void;
	readonly onSaveProvider: (input: SaveProviderInput) => Promise<boolean>;
	readonly onDeleteProvider: (id: string) => void;
	readonly onSetPollInterval: (seconds: number) => void;
};

function QuotaPanel({
	headingId,
	state,
	view,
	setView,
	pending,
	error,
	onRefresh,
	onSaveProvider,
	onDeleteProvider,
	onSetPollInterval,
}: QuotaPanelProps) {
	const { t } = useMessages(messages);
	const [openFormOnSettings, setOpenFormOnSettings] = useState(false);
	const isBusy = pending || Boolean(state?.polling);

	return (
		<div>
			<div className={styles.header}>
				<h2 className={styles.heading} id={headingId}>
					{view === "settings" ? t("settings") : t("panelTitle")}
				</h2>
				<div className={styles.headerActions}>
					{view === "status" ? (
						<>
							<button
								type="button"
								className={styles.btn}
								disabled={isBusy}
								onClick={() => onRefresh()}
								data-quota-refresh-all=""
							>
								<RefreshIcon aria-hidden="true" />
								<span>{isBusy ? t("refreshing") : t("refreshAll")}</span>
							</button>
							<button
								type="button"
								className={styles.iconBtn}
								aria-label={t("settings")}
								title={t("settings")}
								onClick={() => {
									setOpenFormOnSettings(false);
									setView("settings");
								}}
								data-quota-settings-btn=""
							>
								<SettingsIcon aria-hidden="true" />
							</button>
						</>
					) : (
						<button type="button" className={styles.btn} onClick={() => setView("status")} data-quota-back-btn="">
							<ArrowBackIcon aria-hidden="true" />
							<span>{t("backToStatus")}</span>
						</button>
					)}
				</div>
			</div>

			<ErrorLine text={error} />

			{view === "status" ? (
				<QuotaList
					state={state}
					busy={isBusy}
					onRefresh={onRefresh}
					onAddFirst={() => {
						setOpenFormOnSettings(true);
						setView("settings");
					}}
				/>
			) : (
				<QuotaSettings
					state={state}
					busy={pending}
					initialAdding={openFormOnSettings}
					onSaveProvider={onSaveProvider}
					onDeleteProvider={onDeleteProvider}
					onSetPollInterval={onSetPollInterval}
				/>
			)}
		</div>
	);
}
