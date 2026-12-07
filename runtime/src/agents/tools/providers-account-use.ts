/**
 * `providers` action=account_use: the agent equivalent of an account's use switches on Accounts (Use in Arc, T-1206,
 * canon `account-use.ts`): "Use in Arc" (`use: "arc"`, the default), "Unattended work" and "Other people's use".
 * Frank's "confirm, don't lock down": an agent turns a switch off freely, and turns one on only through the confirm
 * card (kind `account:use`), whose facts carry the provider's warning and its date. "Let my agents use it" keeps its own
 * step (`agent_use`, `harness:agent-use`). The operator's own switch is `providers.setAccountUse`, which no agent's tool
 * calls. Every change an agent makes logs `evt=account-use-set-by-agent`.
 */

import {
  ACCOUNT_USE_CONFIRM_KIND,
  ACCOUNT_USE_LABELS,
  type AccountUseSwitch,
  accountUseCheckedLine,
  isAccountUseSwitch,
} from "../../canon/account-use.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import { isRouterConnectionAccount, ROUTER_CONNECTION_NO_SWITCH } from "../auth-profiles/account-use-refusal.js";
import { accountUse, writeAccountUse } from "../auth-profiles/account-use.js";
import { loadAuthProfileStore } from "../auth-profiles/store.js";
import {
  type ToolCallConfirm,
  confirmReasonRequiredMessage,
  confirmRequiredMessage,
  toolCallConfirmOf,
} from "../confirm/call.js";
import { cleanConfirmReason } from "../confirm/reason.js";
import { recordConfirmedCall } from "../confirm/record.js";
import { consumeConfirmToken, issueConfirmToken, type ConfirmBinding, type ConfirmRefusal } from "../confirm/tokens.js";
import { readRunTurnOrigin } from "../turn-origin.js";
import { executeAgentUse } from "./providers-agent-use.js";

const log = createSubsystemLogger("agents/providers-account-use");

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

type ConfirmVerdict =
  | { ok: true; by: string; recordConfirmed: () => void }
  | { ok: false; error: "confirm_required" | "confirm_reason_required"; message: string };

/**
 * Whether the agent's call to turn `use` on for `profileId` goes ahead, or the answer that asks it to confirm. The
 * token is bound to the call's own arguments and to what it would do, so a token for one change never makes another.
 */
export function accountUseOnConfirm(
  params: {
    confirm: ToolCallConfirm;
    sessionKey: string;
    runId: string;
    profileId: string;
    use: AccountUseSwitch;
    warning?: string;
  },
  now: number = Date.now(),
): ConfirmVerdict {
  const { confirm, profileId, use } = params;
  const sessionKey = params.sessionKey.trim();
  const does = `turn "${ACCOUNT_USE_LABELS[use]}" on for ${profileId}`;
  const binding: ConfirmBinding = {
    kind: ACCOUNT_USE_CONFIRM_KIND,
    sessionKey,
    runId: params.runId,
    parts: { tool: confirm.tool, call: confirm.call },
    fingerprint: JSON.stringify([profileId, use, true]),
  };
  let refused: ConfirmRefusal | undefined;
  if (confirm.presented) {
    const reason = cleanConfirmReason(confirm.presented.reason);
    if (!reason) {
      const text = confirmReasonRequiredMessage({ tool: confirm.tool, why: "you are making this change" });
      return { ok: false, error: "confirm_reason_required", message: text.slice("confirm_reason_required".length + 2) };
    }
    const spent = consumeConfirmToken(confirm.presented.token, binding, now);
    if (spent.ok) {
      confirm.state.confirmed = true;
      const recordConfirmed = () =>
        void recordConfirmedCall({
          kind: ACCOUNT_USE_CONFIRM_KIND,
          tool: confirm.tool,
          summary: `that this would ${does}`,
          reason,
          sessionKey,
          runId: params.runId,
          data: { profileId, use, allowed: true },
        });
      return { ok: true, by: `${sessionKey || "an agent"}: ${reason}`, recordConfirmed };
    }
    const { ok: _ok, ...why } = spent;
    refused = why;
  }
  const { token } = issueConfirmToken(binding, now);
  const text = confirmRequiredMessage({
    facts: `this ${confirm.tool} call would ${does}${params.warning ? `. The provider's terms: ${params.warning}` : ""}`,
    tool: confirm.tool,
    token,
    intent: "make this change",
    factsChanged: "what the call would change is not what it was when that token was issued",
    ...(refused ? { refused } : {}),
  });
  return { ok: false, error: "confirm_required", message: text.slice("confirm_required".length + 2) };
}

export async function executeAccountUse(
  params: Record<string, unknown>,
  ctx: { sessionKey: string; runId: string; agentId: string },
  deps: {
    read: typeof loadAuthProfileStore;
    write: typeof writeAccountUse;
    turnOrigin?: (runId: string) => TurnOrigin;
  } = { read: loadAuthProfileStore, write: writeAccountUse },
) {
  const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
  const use = params.use === undefined ? "arc" : params.use;
  if (!profileId || typeof params.allowed !== "boolean" || !isAccountUseSwitch(use)) {
    return err(
      "invalid_params",
      "account_use needs `profileId` (an account from action=list), `allowed` (true or false) and optionally `use` (arc, unattended or others; arc when left out).",
    );
  }
  if (use === "agents") {
    // "Let my agents use it" keeps its own confirm step, both ways.
    return await executeAgentUse(params, ctx);
  }
  const allowed = params.allowed;
  const store = deps.read();
  if (!store.profiles[profileId]) {
    return err("unknown_account", `No account "${profileId}". Use action=list to see the account ids.`);
  }
  if (isRouterConnectionAccount(store, profileId)) {
    return err("no_switch", `${profileId}: ${ROUTER_CONNECTION_NO_SWITCH}.`);
  }
  const state = accountUse(store, profileId, use);
  if (!state) {
    return err("no_switch", `${profileId} has no "${ACCOUNT_USE_LABELS[use]}" switch: Arc never sends a call with it.`);
  }
  let by: string;
  let recordConfirmed: (() => void) | undefined;
  if (allowed) {
    const checked = accountUseCheckedLine(state.checkedAt);
    const verdict = accountUseOnConfirm({
      confirm: toolCallConfirmOf("providers", params),
      sessionKey: ctx.sessionKey,
      runId: ctx.runId,
      profileId,
      use,
      ...(state.warning ? { warning: checked ? `${state.warning} (${checked})` : state.warning } : {}),
    });
    if (!verdict.ok) {
      return err(verdict.error, verdict.message);
    }
    by = verdict.by;
    recordConfirmed = verdict.recordConfirmed;
  } else {
    // Turning a switch off never asks (Frank's "confirm, don't lock down").
    const why = typeof params.reason === "string" ? params.reason.trim().slice(0, 300) : "";
    by = `${ctx.sessionKey.trim() || "an agent"}: ${why || "turned off by an agent"}`;
  }
  const written = await deps.write({ profileId, kind: use, allowed, by });
  if (!written.ok) {
    return err(written.error, `${profileId}'s "${ACCOUNT_USE_LABELS[use]}" switch was not changed (${written.error}).`);
  }
  recordConfirmed?.();
  const turn = (deps.turnOrigin ?? readRunTurnOrigin)(ctx.runId);
  log.info(
    `evt=account-use-set-by-agent agent=${ctx.agentId} session=${ctx.sessionKey} origin=${turn.origin ?? "none"} passedOn=${turn.passedOn} scheduledJobs=${turn.scheduledJobs?.length ?? 0} profile=${profileId} use=${use} allowed=${allowed}`,
  );
  return ok({ profileId, use, setting: written.setting });
}
