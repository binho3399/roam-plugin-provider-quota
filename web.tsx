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
	RefreshProviderQuotaCommand,
	type SaveProviderInput,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { providerQuotaPlugin } from "./plugin.ts";
import styles from "./quota.module.css";
import { QuotaList } from "./quota-list.tsx";
import { QuotaSettings } from "./quota-settings.tsx";

const STATE_READ = ["quota"] as const;

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	command(self, { ...OpenProviderQuotaCommand, icon: MonitoringIcon });
	command(self, { ...RefreshProviderQuotaCommand, icon: RefreshIcon });
	pageHold(self, ProviderQuotaHold);
});

type ChipConnectionStatus = "all" | "partial" | "none" | "idle";

type ChipSummary = {
	readonly connectionStatus: ChipConnectionStatus;
	readonly active: number;
	readonly total: number;
};

function summarizeChip(state: QuotaState | undefined): ChipSummary {
	if (!state || state.providers.length === 0) {
		return { connectionStatus: "idle", active: 0, total: 0 };
	}
	const snapshotById = new Map(state.snapshots.map((s) => [s.providerId, s]));
	const total = state.providers.length;
	let active = 0;
	for (const provider of state.providers) {
		if (!provider.enabled) continue;
		const snap = snapshotById.get(provider.id);
		if (snap && snap.status !== "error") {
			active += 1;
		}
	}
	const connectionStatus: ChipConnectionStatus = active === total ? "all" : active > 0 ? "partial" : "none";
	return { connectionStatus, active, total };
}

function chipDotClass(status: ChipConnectionStatus): string {
	switch (status) {
		case "all":
			return styles.dotConnAll;
		case "partial":
			return styles.dotConnPartial;
		case "none":
			return styles.dotConnNone;
		case "idle":
			return styles.dotUnknown;
	}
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
	const [refreshingTarget, setRefreshingTarget] = useState<string | "all" | null>(null);

	useCommand(OpenProviderQuotaCommand, isOwner ? () => popup.onOpenChange(true) : undefined);
	useCommand(RefreshProviderQuotaCommand, held ? () => action.run((ctx) => held.plain.refresh({}, ctx)) : undefined);

	if (!isOwner) return null;

	const chip = summarizeChip(state);
	const chipTitle =
		chip.total > 0 ? `${t("panelTitle")} — ${t("chipActiveCount", chip.active, chip.total)}` : t("panelTitle");

	return (
		<TitleBarItem id={providerQuotaPlugin.id("status")}>
			<Popover.Root popup={popup}>
				<Popover.Trigger
					className={styles.chip}
					data-provider-quota-chip=""
					data-quota-status={chip.connectionStatus}
					aria-label={chipTitle}
					title={chipTitle}
				>
					<span className={`${styles.dot} ${chipDotClass(chip.connectionStatus)}`} aria-hidden="true" />
					<span className={styles.chipLabel}>{t("chipLabel")}</span>
					{chip.total > 0 && (
						<span className={styles.chipCount} data-quota-chip-count="">
							{chip.active}/{chip.total}
						</span>
					)}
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
									refreshingTarget={refreshingTarget}
									error={action.error}
									onRefresh={async (providerId) => {
										if (!held) return;
										const target = providerId ?? "all";
										setRefreshingTarget(target);
										try {
											await action.run((ctx) => held.plain.refresh(providerId ? { providerId } : {}, ctx));
										} finally {
											setRefreshingTarget((cur) => (cur === target ? null : cur));
										}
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
	readonly refreshingTarget: string | "all" | null;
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
	refreshingTarget,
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
								data-quota-refreshing={isBusy && refreshingTarget === "all" ? "" : undefined}
							>
								<span
									className={
										isBusy && refreshingTarget === "all"
											? `${styles.spinWrap} ${styles.spin}`
											: styles.spinWrap
									}
									aria-hidden="true"
								>
									<RefreshIcon aria-hidden="true" />
								</span>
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
					refreshingTarget={refreshingTarget}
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
