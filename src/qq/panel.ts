import type { QQApiClient } from "./client.ts";
import type { QQGatewayLogger } from "./gateway.ts";
import type { PanelItem } from "./types.ts";

export const MONA_PANEL_REMARK = "mona-c2c-commands";

export const DEFAULT_C2C_PANEL_ITEMS: readonly PanelItem[] = [
  {
    type: "command",
    name: "/new",
    desc: "开启新会话并重置上下文",
  },
  {
    type: "command",
    name: "/model",
    desc: "查看或切换当前对话模型",
  },
];

export type PanelSyncAction = "created" | "updated" | "unchanged";

export async function syncC2CCommandPanel(
  apiClient: QQApiClient,
  logger: QQGatewayLogger,
  items: readonly PanelItem[] = DEFAULT_C2C_PANEL_ITEMS,
): Promise<{ action: PanelSyncAction; panelId: string }> {
  const records = await apiClient.listPanels("c2c");
  const existing =
    records.find((r) => r.target_type === "all" && r.panel?.remark === MONA_PANEL_REMARK) ??
    records.find((r) => r.target_type === "all");

  const desiredItems = items.map((item) => ({ ...item }));

  if (!existing) {
    const created = await apiClient.createPanel({
      scope: "c2c",
      target_type: "all",
      panel: {
        items: desiredItems,
        remark: MONA_PANEL_REMARK,
      },
    });
    logger.info(
      `[panel] Created C2C command panel ${created.panel_id} (${desiredItems.map((i) => i.name).join(", ")})`,
    );
    return { action: "created", panelId: created.panel_id };
  }

  if (panelsMatch(existing.panel?.items ?? [], desiredItems)) {
    logger.info(`[panel] C2C command panel ${existing.panel_id} is up to date`);
    return { action: "unchanged", panelId: existing.panel_id };
  }

  const version = existing.version ?? existing.panel?.version;
  await apiClient.updatePanel(existing.panel_id, {
    panel: {
      items: desiredItems,
      remark: MONA_PANEL_REMARK,
      ...(version !== undefined ? { version } : {}),
    },
  });
  logger.info(
    `[panel] Updated C2C command panel ${existing.panel_id} (${desiredItems.map((i) => i.name).join(", ")})`,
  );
  return { action: "updated", panelId: existing.panel_id };
}

function panelsMatch(actual: readonly PanelItem[], desired: readonly PanelItem[]): boolean {
  if (actual.length !== desired.length) return false;

  for (let i = 0; i < desired.length; i++) {
    const a = actual[i]!;
    const b = desired[i]!;
    if (
      a.type !== b.type ||
      a.name !== b.name ||
      (a.desc ?? "") !== (b.desc ?? "") ||
      (a.link ?? "") !== (b.link ?? "")
    ) {
      return false;
    }
  }

  return true;
}
