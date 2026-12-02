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

import {
  PLAYER_ONE_PLAN_REMOVE_CONFIRM_CODE,
  PLAYER_ONE_PLAN_REMOVE_CONFIRM_TEXT,
} from "../../canon/player-one-plans.js";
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
function referencesLeftOf(
  error: unknown,
): { message: string; check: ReferencesCheck; planProfiles?: string[] } | undefined {
  const refusal = error as { gatewayCode?: unknown; details?: unknown } | null;
  if (refusal?.gatewayCode !== "references_left") {
    return undefined;
  }
  const body = refusal.details as
    | { message?: unknown; check?: ReferencesCheck; playerOnePlan?: { planProfiles?: unknown } }
    | undefined;
  const check = body?.check;
  if (!check || typeof check.fingerprint !== "string" || typeof check.total !== "number") {
    return undefined;
  }
  const planProfiles = profileList(body?.playerOnePlan?.planProfiles);
  return {
    message: typeof body?.message === "string" ? body.message : "",
    check,
    ...(planProfiles.length > 0 ? { planProfiles } : {}),
  };
}

function profileList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string" && id.length > 0).toSorted()
    : [];
}

/** The plan confirm a refused `providers.delete` asked for (A-1201-11), or undefined for any other failure. */
function planConfirmOf(error: unknown): { message: string; planProfiles: string[] } | undefined {
  const refusal = error as { gatewayCode?: unknown; details?: unknown; message?: unknown } | null;
  if (refusal?.gatewayCode !== PLAYER_ONE_PLAN_REMOVE_CONFIRM_CODE) {
    return undefined;
  }
  const planProfiles = profileList((refusal.details as { planProfiles?: unknown } | undefined)?.planProfiles);
  return { message: PLAYER_ONE_PLAN_REMOVE_CONFIRM_TEXT, planProfiles };
}

type RouterKeyLeftover = { label: string; message: string };

function leftoversOf(raw: unknown): RouterKeyLeftover[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(
    (entry): entry is RouterKeyLeftover =>
      Boolean(entry) &&
      typeof entry === "object" &&
      typeof (entry as { label?: unknown }).label === "string" &&
      typeof (entry as { message?: unknown }).message === "string",
  );
}

function leftoverNote(provider: string, leftovers: readonly RouterKeyLeftover[]): string {
  const details = leftovers.map((entry) => `${provider}:${entry.label} (${entry.message})`).join("; ");
  return `The client key Arc made could not be removed from CLIProxyAPI (${details}); remove the unused key in CLIProxyAPI's panel.`;
}

async function removeIt(
  client: Client,
  id: string,
  opts: { acknowledgeReferences?: string; confirmPlayerOnePlanRemove?: boolean } = {},
): Promise<{ routerClientKeyLeftovers: RouterKeyLeftover[] }> {
  const answer = await client.request<{ routerClientKeyLeftovers?: unknown }>("providers.delete", {
    id,
    ...(opts.acknowledgeReferences ? { acknowledgeReferences: opts.acknowledgeReferences } : {}),
    ...(opts.confirmPlayerOnePlanRemove ? { confirmPlayerOnePlanRemove: true } : {}),
  });
  // Flush so the provider drops out of the catalogue and pickers (the image-model list too) at once.
  await client.request("models.flushCaches", {}).catch(() => {});
  return { routerClientKeyLeftovers: leftoversOf(answer?.routerClientKeyLeftovers) };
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
  let left: { message: string; check: ReferencesCheck; planProfiles?: string[] } | undefined;
  let plan: { message: string; planProfiles: string[] } | undefined;
  try {
    const removed = await removeIt(client, targetId);
    const leftovers = removed.routerClientKeyLeftovers;
    return {
      status: "ok",
      id: targetId,
      ...(leftovers.length > 0 ? { routerClientKeyLeftovers: leftovers } : {}),
      note: leftovers.length > 0 ? `${REMOVED_NOTE} ${leftoverNote(targetId, leftovers)}` : REMOVED_NOTE,
    };
  } catch (error) {
    left = referencesLeftOf(error);
    plan = left?.planProfiles
      ? { message: PLAYER_ONE_PLAN_REMOVE_CONFIRM_TEXT, planProfiles: left.planProfiles }
      : planConfirmOf(error);
    if (!left && !plan) {
      throw error;
    }
  }
  // One confirm covers what still names the connection and Player One AI's plan accounts together, bound to both.
  const check = left?.check;
  const fingerprint = [
    check?.fingerprint ?? "",
    ...(plan ? [`player-one-plans:${plan.planProfiles.join(",")}`] : []),
  ].join("|");
  const facts = [
    ...(check
      ? [
          `disconnect ${targetId}, though ${(left?.message ?? "").replace(/\.$/, "")} (\`references\` beside this answer lists them)`,
        ]
      : [`disconnect ${targetId}`]),
    ...(plan ? [`this removes Player One AI (${plan.planProfiles.join(", ")}). ${plan.message}`] : []),
  ].join("; ");
  const verdict = factsConfirm(
    {
      kind: PROVIDERS_DISCONNECT_CONFIRM_KIND,
      confirm: toolCallConfirmOf("providers", params),
      sessionKey: ctx.sessionKey,
      runId: ctx.runId,
      fingerprint,
      facts,
      summary: [
        `disconnect ${targetId}`,
        ...(check ? [`while ${check.total} place(s) still named it`] : []),
        ...(plan ? ["and remove Player One AI"] : []),
      ].join(" "),
      intent: plan && !check ? "remove Player One AI" : "disconnect it anyway",
      why:
        plan && !check
          ? "Player One AI may be the only AI this install has"
          : "you are disconnecting it while these still name it",
      factsChanged: plan
        ? "what the disconnect takes changed since that token was issued; read the new answer"
        : "what names the connection changed since that token was issued; read the new list",
      data: {
        provider: targetId,
        ...(check ? { counts: check.counts, total: check.total } : {}),
        ...(plan ? { planProfiles: plan.planProfiles } : {}),
      },
    },
    now(),
  );
  if (!verdict.ok) {
    return err(verdict.error, verdict.message, {
      ...(check ? { references: check } : {}),
      ...(plan ? { playerOnePlan: plan } : {}),
    });
  }
  let removed: { routerClientKeyLeftovers: RouterKeyLeftover[] };
  try {
    removed = await removeIt(client, targetId, {
      ...(check ? { acknowledgeReferences: check.fingerprint } : {}),
      ...(plan ? { confirmPlayerOnePlanRemove: true } : {}),
    });
  } catch (error) {
    const again = referencesLeftOf(error);
    if (again) {
      // The list moved between the confirm and the removal: nothing was removed, and the new list asks again.
      return err("references_changed", `Nothing was removed: ${again.message}`, { references: again.check });
    }
    const planAgain = planConfirmOf(error);
    if (planAgain) {
      // A plan account appeared between the confirm and the removal: nothing was removed, ask again.
      return err("references_changed", `Nothing was removed: ${planAgain.message}`, { playerOnePlan: planAgain });
    }
    throw error;
  }
  verdict.recordConfirmed();
  const leftovers = removed.routerClientKeyLeftovers;
  return {
    status: "ok",
    id: targetId,
    ...(check ? { referencesLeft: check.counts } : {}),
    ...(leftovers.length > 0 ? { routerClientKeyLeftovers: leftovers } : {}),
    note: [
      REMOVED_NOTE,
      ...(leftovers.length > 0 ? [leftoverNote(targetId, leftovers)] : []),
      ...(check
        ? [
            `What still named it (${check.total}) now points at a connection that is gone: change each, or retarget them, before they run.`,
          ]
        : []),
      ...(plan
        ? ["Player One AI was removed and stays removed; the Player One Provider card's Check again can bring it back."]
        : []),
    ].join(" "),
  };
}
