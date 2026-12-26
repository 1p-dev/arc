/**
 * `providers` action=agent_use: the agent equivalent of an account's "Let my agents use it" switch on Accounts
 * (A-1127-11, canon `agent-use.ts`). Turning it on is the operator's yes on an approval card (`account-use-card.ts`,
 * Mai's ruling 7 Dec 2026): the agent's own confirm token never turns it on. Turning it off keeps the confirm step
 * (`harness:agent-use`, `harness-permissions/agent-use-confirm.ts`): the first call is answered `confirm_required` with
 * a token, and the same call with `confirm` and `reason` sets it, recording the confirming session and its why as who
 * set it. The operator's own switch is `providers.setAgentUse`, which no agent's tool calls.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import { accountNoticeName } from "../auth-profiles/account-use-upgrade.js";
import { accountAgentUse, carriesAgentUseSwitch, setAccountAgentUse } from "../auth-profiles/agent-use.js";
import { loadAuthProfileStore } from "../auth-profiles/store.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import { harnessAgentUseConfirmRefusal } from "../harness-permissions/index.js";
import { readRunTurnOrigin } from "../turn-origin.js";
import { askOperatorToTurnOn } from "./account-use-card.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import type { TakeOnCardPendingDeps } from "./policy/take-on-card.js";
import { sandboxedAccountRef } from "./sandboxed-profile-ids.js";

const log = createSubsystemLogger("agents/providers-agent-use");

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

export async function executeAgentUse(
  params: Record<string, unknown>,
  ctx: {
    sessionKey: string;
    runId: string;
    agentId: string;
    operatorDeviceTurn?: OperatorDeviceTurn;
    /** The caller's exec runs in a sandbox: what it reads later names the account by its stand-in. */
    sandboxed?: boolean;
  },
  deps: {
    read: typeof loadAuthProfileStore;
    write: typeof setAccountAgentUse;
    turnOrigin?: (runId: string) => TurnOrigin;
  } = {
    read: loadAuthProfileStore,
    write: setAccountAgentUse,
  },
  card: TakeOnCardPendingDeps = {},
) {
  const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
  if (!profileId || typeof params.allowed !== "boolean") {
    return err(
      "invalid_params",
      "agent_use needs `profileId` (an account from action=list) and `allowed` (true or false).",
    );
  }
  const allowed = params.allowed;
  // How the agent's later reading (the note after the card, the confirm's record) names the account.
  const agentRef = ctx.sandboxed === true ? sandboxedAccountRef(profileId) : undefined;
  const store = deps.read();
  const entry = store.profiles[profileId];
  if (!entry) {
    return err("unknown_account", `No account "${profileId}". Use action=list to see the account ids.`);
  }
  if (!carriesAgentUseSwitch(entry, store, profileId)) {
    return err("no_switch", `${profileId} is a key, not a sign-in, so it has no agent-use switch: agents may use it.`);
  }
  if (allowed) {
    // Turning it on is the operator's yes on a card, never the agent's own token (Mai, 7 Dec 2026 04:56). The turn
    // does not wait for it (T-1207): the card writes the switch on the yes, as it stands now, and tells the chat.
    const state = accountAgentUse(store, profileId);
    const turn = (deps.turnOrigin ?? readRunTurnOrigin)(ctx.runId);
    const asked = await askOperatorToTurnOn(
      {
        label: "Let my agents use it",
        accountName: accountNoticeName(store, profileId).name,
        ...(agentRef ? { agentAccountName: agentRef } : {}),
        sessionKey: ctx.sessionKey,
        agentId: ctx.agentId,
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        ...(ctx.operatorDeviceTurn ? { operatorDeviceTurn: ctx.operatorDeviceTurn } : {}),
        target: { profileId },
        asAsked: { allowed: state?.allowed ?? false, row: state?.setting ?? null },
        write: deps.write,
        onWritten: () => logAgentUse(ctx, { turnOrigin: () => turn }, profileId, true),
      },
      card,
    );
    if (!asked.ok) {
      return err(asked.error, asked.message);
    }
    return ok({ profileId, pending: true, approvalId: asked.approvalId, message: asked.message });
  }
  const verdict = harnessAgentUseConfirmRefusal({
    confirm: toolCallConfirmOf("providers", params),
    sessionKey: ctx.sessionKey,
    runId: ctx.runId,
    profileId,
    account: agentRef ?? profileId,
    ...(agentRef ? { recordedProfileId: agentRef } : {}),
    allowed,
  });
  if (!verdict.ok) {
    return err(verdict.error, verdict.message);
  }
  const written = await deps.write({ profileId, allowed, by: verdict.by });
  if (!written.ok) {
    return err(written.error, `${profileId}'s agent-use switch was not changed (${written.error}).`);
  }
  verdict.recordConfirmed();
  logAgentUse(ctx, deps, profileId, allowed);
  return ok({ profileId, agentUse: written.setting });
}

function logAgentUse(
  ctx: { sessionKey: string; runId: string; agentId: string },
  deps: { turnOrigin?: (runId: string) => TurnOrigin },
  profileId: string,
  allowed: boolean,
): void {
  // Every switch an agent sets leaves a log line beside its Confirmed notice: who, in which chat, from which turn.
  const turn = (deps.turnOrigin ?? readRunTurnOrigin)(ctx.runId);
  log.info(
    `evt=agent-use-set-by-agent agent=${ctx.agentId} session=${ctx.sessionKey} origin=${turn.origin ?? "none"} passedOn=${turn.passedOn} scheduledJobs=${turn.scheduledJobs?.length ?? 0} profile=${profileId} allowed=${allowed}`,
  );
}
