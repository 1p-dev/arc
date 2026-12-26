/**
 * The operator's switch for a whole provider (`providers.setEnabled`), saved on the provider's row.
 *
 * A provider connected only by a sign-in has no row: its account is the connection. Switching it off makes a row that
 * holds the switch and nothing else, marked `SWITCH_ONLY_META_KEY`; switching it on removes that row, so the provider
 * is served exactly as it was before. A row a connection was saved on is only ever switched, never removed.
 *
 * The switch is read by the provider's normalized id (`resolveOperatorDisabledProviderIds`), so every row that reads as
 * this provider is switched together: one left off would keep the provider off.
 */

import { normalizeProviderIdForAuth } from "../provider-id.js";
import {
  deleteProvider,
  type ProviderRecord,
  type ProviderWriteSource,
  readProviders,
  setProviderEnabled,
  upsertProvider,
} from "./store.js";

/** On a row that exists only to hold the switch. A connect or an edit of the provider writes its own meta over it. */
export const SWITCH_ONLY_META_KEY = "switchOnly";

/** The rows that read as `id`, its own spelling and its aliases. */
export function providerRowsOf(id: string): ProviderRecord[] {
  const wanted = normalizeProviderIdForAuth(id);
  return readProviders().filter((row) => normalizeProviderIdForAuth(row.id) === wanted);
}

/** Saves the switch. False when there is nothing to switch: no row, and `connected` says no account either. */
export function switchProvider(params: {
  id: string;
  enabled: boolean;
  source: ProviderWriteSource;
  /** Whether the provider is connected without a row (a stored sign-in or key). Asked only when it has none. */
  connected: () => boolean;
}): boolean {
  const { enabled, source } = params;
  const rows = providerRowsOf(params.id);
  if (rows.length === 0) {
    if (!params.connected()) {
      return false;
    }
    if (!enabled) {
      const id = normalizeProviderIdForAuth(params.id);
      upsertProvider(
        { id, type: id, enabled: false, discovery: false, meta: { [SWITCH_ONLY_META_KEY]: true } },
        source,
      );
    }
    return true;
  }
  for (const row of rows) {
    if (enabled && row.meta?.[SWITCH_ONLY_META_KEY] === true) {
      deleteProvider(row.id);
    } else {
      setProviderEnabled(row.id, enabled, source);
    }
  }
  return true;
}
