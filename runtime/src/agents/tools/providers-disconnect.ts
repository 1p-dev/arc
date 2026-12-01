/**
 * `providers` action=disconnect: remove a connected provider through `providers.delete`, which drops its store row and
 * its credential bindings (auth profiles), so it leaves the providers list and the model pickers (the runtime
 * broadcasts catalogue-changed). Never hand-edit the profile or config stores for this.
 *
 * `providers.delete` checks what still names the connection first (T-763d03a052cd,
 * `gateway/server-methods/disconnect-references.ts`). With nothing left it removes it at once, as before. With harness
 * agents, cron jobs, chats, routing chains or settings left, it removes nothing and answers the counted list; the
 * tool turns that into its confirm step (`agents/confirm/facts-confirm.ts`), bound to the list's fingerprint, so a
 * list that changes in between asks again. Never a refusal: the owner may mean to disconnect anyway, or retarget
 * first (D-1130-own-setup-is-a-yes).
 */

import type { LoopbackGatewayClient } from "../../gateway/loopback/client.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import { factsConfirm } from "../confirm/facts-confirm.js";

export const PROVIDERS_DISCONNECT_CONFIRM_KIND = "providers:disconnect";

const REMOVED_NOTE =
  "Removed: the provider row and auth-profile bindings are deleted, so it drops off the provider list and model picker. Independently captured Vault items are retained, with this provider's use grant removed. To use one again, link it by its native ref (oc_vault search finds it).";

export type DisconnectToolContext = { sessionKey: string; runId: string; agentId: string };

type ReferencesCheck = {
  from: string;
  counts: Record<string, number>;
  total: number;
  references: Array<{ group: string; where: string }>;
  more?: number;
  unread?: string[];
  fingerprint: string;
};

type Client = Pick<LoopbackGatewayClient, "request">;

function err(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { status: "error", error: code, message, ...extra };
}

/** The `references_left` answer a refused `providers.delete` carried, or undefined for any other failure. */
function referencesLeftOf(error: unknown): { message: string; check: ReferencesCheck } | undefined {
  const refusal = error as { gatewayCode?: unknown; details?: unknown } | null;
  if (refusal?.gatewayCode !== "references_left") {
    return undefined;
  }
  const body = refusal.details as { message?: unknown; check?: ReferencesCheck } | undefined;
  const check = body?.check;
  if (!check || typeof check.fingerprint !== "string" || typeof check.total !== "number") {
    return undefined;
  }
  return { message: typeof body?.message === "string" ? body.message : "", check };
}

async function removeIt(client: Client, id: string, acknowledgeReferences?: string): Promise<void> {
  await client.request("providers.delete", { id, ...(acknowledgeReferences ? { acknowledgeReferences } : {}) });
  // Flush so the provider drops out of the catalogue and pickers (the image-model list too) at once.
  await client.request("models.flushCaches", {}).catch(() => {});
}

export async function executeDisconnect(
  params: Record<string, unknown>,
  ctx: DisconnectToolContext,
  client: Client,
  now: () => number = Date.now,
) {
  const targetId =
    (typeof params.provider === "string" ? params.provider.trim() : "") ||
    (typeof params.name === "string" ? params.name.trim() : "");
  if (!targetId) {
    return err("invalid_params", "disconnect needs `provider` -- the id of the provider to remove (see action=list).");
  }
  const listed = await client.request<{ providers?: Array<Record<string, unknown>> }>("providers.list", {});
  if (!(listed?.providers ?? []).some((p) => String(p.id) === targetId)) {
    return err("not_found", `No connected provider with id "${targetId}". Use action=list to see the exact ids.`);
  }
  let left: { message: string; check: ReferencesCheck } | undefined;
  try {
    await removeIt(client, targetId);
    return { status: "ok", id: targetId, note: REMOVED_NOTE };
  } catch (error) {
    left = referencesLeftOf(error);
    if (!left) {
      throw error;
    }
  }
  const { check } = left;
  const verdict = factsConfirm(
    {
      kind: PROVIDERS_DISCONNECT_CONFIRM_KIND,
      confirm: toolCallConfirmOf("providers", params),
      sessionKey: ctx.sessionKey,
      runId: ctx.runId,
      fingerprint: check.fingerprint,
      facts: `disconnect ${targetId}, though ${left.message.replace(/\.$/, "")} (\`references\` beside this answer lists them)`,
      summary: `disconnect ${targetId} while ${check.total} place(s) still named it`,
      intent: "disconnect it anyway",
      why: "you are disconnecting it while these still name it",
      factsChanged: "what names the connection changed since that token was issued; read the new list",
      data: { provider: targetId, counts: check.counts, total: check.total },
    },
    now(),
  );
  if (!verdict.ok) {
    return err(verdict.error, verdict.message, { references: check });
  }
  try {
    await removeIt(client, targetId, check.fingerprint);
  } catch (error) {
    const again = referencesLeftOf(error);
    if (again) {
      // The list moved between the confirm and the removal: nothing was removed, and the new list asks again.
      return err("references_changed", `Nothing was removed: ${again.message}`, { references: again.check });
    }
    throw error;
  }
  verdict.recordConfirmed();
  return {
    status: "ok",
    id: targetId,
    referencesLeft: check.counts,
    note: `${REMOVED_NOTE} What still named it (${check.total}) now points at a connection that is gone: change each, or retarget them, before they run.`,
  };
}
