/**
 * Linking a router's management key on its provider row (`meta.routerPanel`): one write, whoever links it. The
 * operator links from Admin → Accounts (`routers.panel.setManagementKey`); a trusted agent links an item the owner
 * already holds through the confirm step (`providers` action=link_router_key, T-4c1e8a7d2b90). The item is checked
 * by the caller (`validateRouterManagementKeyVaultItem`) before this runs.
 */

import { emitCatalogChanged } from "../../agents/providers/events.js";
import { type ProviderRecord, upsertProvider as upsertProviderDefault } from "../../agents/providers/store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readRouterPanelMeta, withRouterPanelMeta } from "./config.js";
import { forgetRouterPanelSessions } from "./signin.js";

const log = createSubsystemLogger("router-panel-rpc");

export function linkRouterManagementKey(params: {
  record: ProviderRecord;
  vaultItemId: string;
  /** undefined keeps the pinned panel digest, null clears it. */
  pinnedSha256?: string | null;
  upsertProvider?: typeof upsertProviderDefault;
  /** Who linked it, for the log line: "operator", or "agent:<id>". */
  by: string;
}): void {
  const { record, vaultItemId } = params;
  const existingMeta = readRouterPanelMeta(record.meta);
  const pinnedSha256 =
    params.pinnedSha256 === undefined ? existingMeta?.pinnedSha256 : (params.pinnedSha256 ?? undefined);
  const updatedMeta = withRouterPanelMeta(record.meta, {
    managementKeyVaultItemId: vaultItemId,
    ...(pinnedSha256 ? { pinnedSha256 } : {}),
  });
  (params.upsertProvider ?? upsertProviderDefault)(
    {
      id: record.id,
      type: record.type,
      baseUrl: record.baseUrl,
      api: record.api,
      enabled: record.enabled,
      discovery: record.discovery,
      meta: updatedMeta,
    },
    "operator",
  );
  forgetRouterPanelSessions(record.id);
  emitCatalogChanged("routers.panel.setManagementKey");
  log.info(`evt=router_panel_key_linked instanceId=${record.id} vaultItemId=${vaultItemId} by=${params.by}`);
}
