/**
 * Linking a router's management key on its provider row (`meta.routerPanel`): one write, whoever links it. The
 * operator links from Admin → Accounts (`routers.panel.setManagementKey`); a trusted agent links an item the owner
 * already holds through the confirm step (`providers` action=link_router_key, T-4c1e8a7d2b90). The item is checked
 * by the caller (`validateRouterManagementKeyVaultItem`) before this runs.
 */

import { emitCatalogChanged } from "../../agents/providers/events.js";
import { type ProviderRecord, upsertProvider as upsertProviderDefault } from "../../agents/providers/store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeRouterUpstreamRootUrl, readRouterPanelMeta, withRouterPanelMeta } from "./config.js";
import { forgetRouterPanelSessions } from "./signin.js";

const log = createSubsystemLogger("router-panel-rpc");

export function linkRouterManagementKey(params: {
  record: ProviderRecord;
  vaultItemId: string;
  /** undefined keeps the pinned panel digest, null clears it. */
  pinnedSha256?: string | null;
  /**
   * True only when the caller holds fresh operator confirmation covering account naming (connect_router).
   * Linking a key without confirmation never grants automatic naming consent, and replacing the key clears any prior consent.
   */
  grantNamingConsent?: boolean;
  upsertProvider?: typeof upsertProviderDefault;
  /** Who linked it, for the log line: "operator", or "agent:<id>". */
  by: string;
}): void {
  const { record, vaultItemId } = params;
  const existingMeta = readRouterPanelMeta(record.meta);
  const pinnedSha256 =
    params.pinnedSha256 === undefined ? existingMeta?.pinnedSha256 : (params.pinnedSha256 ?? undefined);
  const root = normalizeRouterUpstreamRootUrl(record.baseUrl);
  const keyChanged = existingMeta?.managementKeyVaultItemId !== vaultItemId;
  const namingConsent = params.grantNamingConsent
    ? root
      ? { routerRoot: root, managementKeyVaultItemId: vaultItemId }
      : undefined
    : !keyChanged &&
        existingMeta?.namingConsent &&
        existingMeta.namingConsent.managementKeyVaultItemId === vaultItemId &&
        (!root || existingMeta.namingConsent.routerRoot === root)
      ? existingMeta.namingConsent
      : undefined;
  // Linking or replacing a management key without a naming confirm must never inherit carried consent.
  const namingConsentRevoked = !namingConsent && keyChanged ? true : undefined;
  const updatedMeta = withRouterPanelMeta(record.meta, {
    managementKeyVaultItemId: vaultItemId,
    ...(pinnedSha256 ? { pinnedSha256 } : {}),
    ...(namingConsent ? { namingConsent } : {}),
    ...(namingConsentRevoked ? { namingConsentRevoked } : {}),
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
