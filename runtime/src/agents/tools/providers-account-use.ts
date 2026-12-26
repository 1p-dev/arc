/**
 * `providers` action=account_use: the agent equivalent of an account's use switches on Accounts (Use in Arc, T-1206,
 * canon `account-use.ts`): "Use in Arc" (`use: "arc"`, the default), "Unattended work" and "Other people's use".
 * Frank's "confirm, don't lock down": an agent turns a switch off freely, and turns one on only with the operator's yes
 * on an approval card (`account-use-card.ts`, Mai's ruling 7 Dec 2026), whose line carries the provider's warning and
 * its date; its own confirm token no longer turns anything on. "Let my agents use it" is `agent_use`. The operator's own
 * switch is `providers.setAccountUse`, which no agent's tool calls. Every change an agent makes logs
 * `evt=account-use-set-by-agent`.
 */

import { ACCOUNT_USE_LABELS, accountUseCheckedLine, isAccountUseSwitch } from "../../canon/account-use.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import { isRouterConnectionAccount, ROUTER_CONNECTION_NO_SWITCH } from "../auth-profiles/account-use-refusal.js";
import { accountNoticeName } from "../auth-profiles/account-use-upgrade.js";
import { accountUse, writeAccountUse } from "../auth-profiles/account-use.js";
import { loadAuthProfileStore } from "../auth-profiles/store.js";
import { readRunTurnOrigin } from "../turn-origin.js";
import { askOperatorToTurnOn } from "./account-use-card.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import type { TakeOnCardPendingDeps } from "./policy/take-on-card.js";
import { executeAgentUse } from "./providers-agent-use.js";
import { sandboxedAccountRef } from "./sandboxed-profile-ids.js";

const log = createSubsystemLogger("agents/providers-account-use");

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/** The account-use switches an agent may turn on only with the operator's yes on a card. */
export type AccountUseCtx = {
  sessionKey: string;
  runId: string;
  agentId: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
  /** The caller's exec runs in a sandbox: the answer and the note after the card name the account by its stand-in. */
  sandboxed?: boolean;
};

export async function executeAccountUse(
  params: Record<string, unknown>,
  ctx: AccountUseCtx,
  deps: {
    read: typeof loadAuthProfileStore;
    write: typeof writeAccountUse;
    turnOrigin?: (runId: string) => TurnOrigin;
    /** The operator's card and the note to the chat (`policy/take-on-card.ts`), for tests. */
    card?: TakeOnCardPendingDeps;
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
    // "Let my agents use it": on asks the operator on a card, off keeps its own confirm step.
    return await executeAgentUse(params, ctx, undefined, deps.card ?? {});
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
  // Read once, at the call: the log line written on a later yes names the turn that asked.
  const turn = (deps.turnOrigin ?? readRunTurnOrigin)(ctx.runId);
  const logSet = (on: boolean) =>
    log.info(
      `evt=account-use-set-by-agent agent=${ctx.agentId} session=${ctx.sessionKey} origin=${turn.origin ?? "none"} passedOn=${turn.passedOn} scheduledJobs=${turn.scheduledJobs?.length ?? 0} profile=${profileId} use=${use} allowed=${on}`,
    );
  if (allowed) {
    // Turning a switch on is the operator's yes on a card, never the agent's own token (Mai, 7 Dec 2026 04:56). The
    // turn does not wait for it (T-1207): the card writes the switch on the yes, as it stands now, and tells the chat.
    const checked = accountUseCheckedLine(state.checkedAt);
    const asked = await askOperatorToTurnOn(
      {
        label: ACCOUNT_USE_LABELS[use],
        accountName: accountNoticeName(store, profileId).name,
        ...(ctx.sandboxed === true ? { agentAccountName: sandboxedAccountRef(profileId) } : {}),
        ...(state.warning ? { warning: checked ? `${state.warning} (${checked})` : state.warning } : {}),
        sessionKey: ctx.sessionKey,
        agentId: ctx.agentId,
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        ...(ctx.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
        target: { profileId, kind: use },
        asAsked: {
          allowed: state.allowed,
          row: state.setting ?? null,
          ...(state.warning ? { warning: state.warning } : {}),
          ...(state.checkedAt ? { checkedAt: state.checkedAt } : {}),
        },
        write: deps.write,
        onWritten: () => logSet(true),
      },
      deps.card ?? {},
    );
    if (!asked.ok) {
      return err(asked.error, asked.message);
    }
    return ok({ profileId, use, pending: true, approvalId: asked.approvalId, message: asked.message });
  }
  // Turning a switch off never asks (Frank's "confirm, don't lock down").
  const why = typeof params.reason === "string" ? params.reason.trim().slice(0, 300) : "";
  const by = `${ctx.sessionKey.trim() || "an agent"}: ${why || "turned off by an agent"}`;
  const written = await deps.write({ profileId, kind: use, allowed, by });
  if (!written.ok) {
    return err(written.error, `${profileId}'s "${ACCOUNT_USE_LABELS[use]}" switch was not changed (${written.error}).`);
  }
  logSet(allowed);
  return ok({ profileId, use, setting: written.setting });
}
