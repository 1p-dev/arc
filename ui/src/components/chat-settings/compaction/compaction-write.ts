import type { GatewayClient } from "@/gateway/client";
import { readStoredCompaction } from "./compaction-patch";
import type { CompactionPatch, StoredCompaction } from "./compaction-types";

/**
 * Saving: one `sessions.patch { key, compaction }`, the writer the agent's tool
 * uses too. The patch names only the fields that change, and a field set to
 * null goes back to the default. The runtime checks type and range and nothing
 * else, and clamps what cannot work where it is used, so a combination is never
 * refused here.
 */
export type CompactionSaveResult = { ok: true; stored: StoredCompaction } | { ok: false };

export async function saveCompaction(
  gateway: GatewayClient,
  sessionKey: string,
  patch: CompactionPatch,
): Promise<CompactionSaveResult> {
  try {
    const response = await gateway.request("sessions.patch", { key: sessionKey, compaction: patch });
    if (!response.ok) return { ok: false };
    const payload = response.payload as { entry?: { compaction?: unknown } } | undefined;
    return { ok: true, stored: readStoredCompaction(payload?.entry?.compaction) };
  } catch {
    return { ok: false };
  }
}
