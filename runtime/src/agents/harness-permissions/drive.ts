/**
 * Who may give a coding harness work. A harness runs on the host with full
 * access to its folder, so whoever gives it work drives an unsandboxed
 * process.
 *
 * NOBODY OUTSIDE DRIVES A HARNESS (`harnessTurnOutsideRefusal`): only a turn
 * positively inside this installation gives one work, by the inside rule
 * (`tools/policy/operator-devices.ts`, `insideTurnDrives`; Frank, 24 Nov
 * 2026): the operator's, any of this installation's own agents' whatever woke
 * the turn, and a scheduled job's or flow's an inside maker wrote. A
 * contact's, another instance's, a webhook's or an API client's arriving
 * directly, an app's, and any turn with no origin are refused, however they
 * reached the session, before the harness sees them. A scheduled job's turn
 * carries its creator's origin (`cron/creator-owner.ts`, `scheduledRunOrigin`)
 * and then meets `scheduled.ts`, which asks whether its maker could start the
 * harness (the orchestrator's ruling on review finding L10, 21 Nov 2026). It
 * is the floor every door that delivers a harness's prompt meets
 * (`commands/agent.ts`, `auto-reply/reply/dispatch-acp.ts`), with the turn's
 * origin as `acp/control-plane/harness-turn-origin.ts` records it.
 *
 * A MESSAGE TO ONE MEETS THE GUARDS A START MEETS (`harnessTargetRefusal`,
 * harness agents plan, part 6), asked by `team-chat/target.ts` for every form a
 * send names its target in (key, label, thread), with the sending turn's
 * origin read once for the send:
 *
 * - a sandboxed session cannot start one, and cannot message one;
 * - only a turn from inside this installation starts one, and only such a
 *   turn messages one;
 * - a turn that may not reach the operator's paired devices
 *   (`tools/policy/operator-devices.ts`: a hosted chat, an agent that is not
 *   local) does not message one either, so a harness on a paired computer is
 *   never driven by work it could not have started there;
 * - A SEND THE DELIVERY WOULD REFUSE IS REFUSED AT THE SEND. The door that
 *   delivers the prompt asks the floor and the scheduled-job rule again, on
 *   the turn as the harness will read it: the message's stamp, under the
 *   harness session's own recorded origin, with the scheduled jobs the
 *   sending turn carries. A refusal there was a failed run nobody read, after
 *   the send had answered `accepted` (23 Nov 2026: four messages to a Wren
 *   session, each accepted, none delivered). So the send asks the same two
 *   rules on the same facts first, and the sender is told. The agent-use
 *   switch (`agent-use.ts`) is asked last, on the same turn.
 */

import { canonicalizeAcpSessionKey } from "../../acp/control-plane/manager.utils.js";
import { isHarnessSessionRow, readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isAcpSessionKey } from "../../routing/session-key.js";
import {
  heldOutsideOrigin,
  type MessageOrigin,
  type TurnOrigin,
  turnProvenanceStamp,
} from "../../sessions/message-origin.js";
import { readSessionOrigin, readSessionScheduledJobs } from "../../sessions/session-origin.js";
import { mergeScheduledJobsCarriers, type ScheduledJobsCarrier } from "../../sessions/turn-scheduled-jobs.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import {
  describeOperatorDeviceDenial,
  insideSessionPassesOn,
  isUnverifiedTurnOrigin,
  resolveOperatorDeviceDenial,
  turnIsInside,
  UNVERIFIED_TURN_ORIGIN_NEXT_STEP,
} from "../tools/policy/operator-devices.js";
import { type HarnessAgentUseDeps, harnessAgentUseRefusal } from "./agent-use.js";
import { type ScheduledMakerDeps, scheduledHarnessTurnRefusal } from "./scheduled.js";

const log = createSubsystemLogger("acp");

/** The session a delivered message names as its driver, as the runtime stamped it (`InputProvenance.driverSessionKey`). */
export type HarnessTurnDriver = { driverSessionKey?: string };

/**
 * The inside rule (`insideTurnDrives`): the turn as the harness reads it, and the session the runtime stamped as its
 * sender, when there is one, which must itself be one whose turns pass an inside origin on.
 */
export function harnessTurnIsInside(origin: TurnOrigin, driver?: HarnessTurnDriver): boolean {
  const driverSessionKey = driver?.driverSessionKey?.trim();
  return turnIsInside(origin) && (!driverSessionKey || insideSessionPassesOn(driverSessionKey));
}

/**
 * The refusal for a turn that may not drive a harness, or undefined when it
 * may. Logged once here, where the turn is refused. A message the runtime
 * stamped with its driver (`harnessDriverStamp`) passes only when that session
 * may pass an inside origin on too (`insideSessionPassesOn`): not hosted, not
 * sandboxed or public, not a group or a contact's chat, nor descended from one.
 * Another coding harness is such a session: workers message each other
 * anywhere (Frank, 25 Nov 2026, 09:48).
 */
export function harnessTurnOutsideRefusal(
  sessionKey: string,
  origin: TurnOrigin,
  driver?: HarnessTurnDriver,
): string | undefined {
  if (harnessTurnIsInside(origin, driver)) {
    return undefined;
  }
  log.info(
    `evt=harness-turn-refused reason=outside origin=${origin.origin ?? "none"} passedOn=${origin.passedOn}${origin.unverifiedReason ? ` unverified=${origin.unverifiedReason}` : ""} session=${sessionKey}`,
  );
  if (isUnverifiedTurnOrigin(origin)) {
    return (
      "A coding harness runs on this machine with full access to its folder, so only work from inside this " +
      "installation may give it work. This turn could not be given to the harness because " +
      `${describeOperatorDeviceDenial("passed-on", origin)}. ${UNVERIFIED_TURN_ORIGIN_NEXT_STEP}`
    );
  }
  return (
    "A coding harness runs on this machine with full access to its folder, so only work from inside this " +
    "installation may give it work: the operator, this installation's own agents, and the jobs and flows they " +
    "wrote. This message came from somebody outside (or from work an outside turn passed on, or with no origin " +
    "recorded), so the harness was not given it."
  );
}

export type HarnessTargetSender = {
  sessionKey: string;
  sandboxed: boolean;
  origin: TurnOrigin;
};

/**
 * What the delivering door reads of the harness session itself (`agents/turn-origin.ts`): the origin it was started
 * with and the scheduled jobs it was started with, or that its row could not be read, which the door reads as a turn
 * nothing stamped, outside.
 */
export type HarnessTargetFacts = { unreadable: true } | { origin?: MessageOrigin; jobs?: ScheduledJobsCarrier };

/** What the send-time rule reads beyond the sender, given so a test can state it. */
export type HarnessTargetDeps = {
  readTarget: (sessionKey: string) => HarnessTargetFacts;
  scheduled?: ScheduledMakerDeps;
  agentUse?: HarnessAgentUseDeps;
};

const defaultHarnessTargetDeps: HarnessTargetDeps = {
  readTarget: (sessionKey) => {
    try {
      return { origin: readSessionOrigin(sessionKey), jobs: readSessionScheduledJobs(sessionKey) };
    } catch {
      // As the door reads it: an unreadable row shows nothing inside, so the send is refused as the delivery would be.
      return { unreadable: true };
    }
  },
};

const NOTHING_SENT = " Nothing was sent.";

function logHarnessSendRefused(reason: string, sender: HarnessTargetSender, targetSessionKey: string): void {
  const { origin } = sender;
  log.info(
    `evt=harness-send-refused reason=${reason} origin=${origin.origin ?? "none"} passedOn=${origin.passedOn}${origin.unverifiedReason ? ` unverified=${origin.unverifiedReason}` : ""}${origin.unreadable ? " unreadable=true" : ""}${origin.doorDefault ? " doorDefault=true" : ""} session=${sender.sessionKey} target=${targetSessionKey}`,
  );
}

/**
 * Whether the ACP session manager would drive this session as a harness, by the one test (`acp/runtime/session-meta.ts`,
 * `isHarnessSessionRow`) on the row this reads. A row that cannot be read counts as a harness, so the check fails
 * closed.
 */
export function isHarnessSession(cfg: PlayerOneConfig, sessionKey: string): boolean {
  if (isAcpSessionKey(sessionKey)) {
    return true;
  }
  try {
    const canonical = canonicalizeAcpSessionKey({ cfg, sessionKey });
    return Boolean(canonical) && isHarnessSessionRow(canonical, readAcpSessionEntry({ cfg, sessionKey: canonical }));
  } catch {
    return true;
  }
}

/**
 * What a message to a coding harness carries of its sender for the door that delivers it: the session the runtime
 * sent it from, which the door asks the inside rule about. Empty for any other target.
 */
export function harnessDriverStamp(
  senderSessionKey: string | undefined,
  targetSessionKey: string | undefined,
  cfg?: PlayerOneConfig,
): HarnessTurnDriver {
  const driverSessionKey = senderSessionKey?.trim();
  const target = targetSessionKey?.trim();
  if (!driverSessionKey || !target) {
    return {};
  }
  if (isAcpSessionKey(target)) {
    return { driverSessionKey };
  }
  if (!cfg) {
    return {};
  }
  try {
    const canonical = canonicalizeAcpSessionKey({ cfg, sessionKey: target });
    return canonical && isHarnessSessionRow(canonical, readAcpSessionEntry({ cfg, sessionKey: canonical }))
      ? { driverSessionKey }
      : {};
  } catch {
    return { driverSessionKey };
  }
}

/** Why this sender may not message this harness session, or undefined when it may (or the target is no harness). */
export async function harnessTargetRefusal(
  params: {
    cfg: PlayerOneConfig;
    targetSessionKey: string;
    sender: HarnessTargetSender;
  },
  deps: HarnessTargetDeps = defaultHarnessTargetDeps,
): Promise<string | undefined> {
  if (!isHarnessSession(params.cfg, params.targetSessionKey)) {
    return undefined;
  }
  const { sender } = params;
  const sandboxed =
    sender.sandboxed || resolveSandboxRuntimeStatus({ cfg: params.cfg, sessionKey: sender.sessionKey }).sandboxed;
  if (sandboxed) {
    logHarnessSendRefused("sandboxed", sender, params.targetSessionKey);
    return "A sandboxed session cannot message a coding harness: a harness runs on the host, outside the sandbox. Nothing was sent.";
  }
  // The inside rule, with the reason its refusal names. A harness may message another harness (`harnessMessage`).
  const denial = resolveOperatorDeviceDenial({
    sessionKey: sender.sessionKey,
    origin: sender.origin,
    turnAct: true,
    harnessMessage: true,
  });
  if (denial) {
    logHarnessSendRefused(denial, sender, params.targetSessionKey);
    const nextStep =
      denial === "passed-on" && isUnverifiedTurnOrigin(sender.origin) ? ` ${UNVERIFIED_TURN_ORIGIN_NEXT_STEP}` : "";
    return `This session may not message a coding harness, because ${describeOperatorDeviceDenial(denial, sender.origin)}. Nothing was sent.${nextStep}`;
  }
  // The turn the delivering door will read (`agents/turn-origin.ts`, `resolveTurnOrigin`): none for a session whose row
  // cannot be read; else the harness session's own recorded origin when it is not the operator's, else the message's
  // stamp; with the jobs the sending turn carries and those the session was started with.
  const stamp = turnProvenanceStamp(sender.origin);
  const target = deps.readTarget(params.targetSessionKey);
  const targetJobs = "unreadable" in target ? undefined : target.jobs;
  // The sending turn is judged with every job it carries, those it only received in the message that woke it too,
  // though its stamp passes none of those on (A-1125-28): the send is refused here rather than at a delivery that
  // would no longer see them.
  const senderJobs = {
    scheduledJobs: sender.origin.scheduledJobs,
    scheduledJobMakers: sender.origin.scheduledJobMakers,
  };
  const jobs = mergeScheduledJobsCarriers(stamp, senderJobs, targetJobs);
  const deliveredTurn: TurnOrigin =
    "unreadable" in target
      ? { passedOn: true }
      : target.origin !== undefined && target.origin !== "operator"
        ? { origin: heldOutsideOrigin(target.origin, stamp.origin), passedOn: true }
        : {
            ...(stamp.origin ? { origin: stamp.origin } : {}),
            passedOn: true,
            ...jobs,
          };
  const outside = harnessTurnOutsideRefusal(params.targetSessionKey, deliveredTurn, {
    driverSessionKey: sender.sessionKey,
  });
  if (outside) {
    logHarnessSendRefused("target-outside", sender, params.targetSessionKey);
    return outside + NOTHING_SENT;
  }
  const scheduled = await scheduledHarnessTurnRefusal(
    {
      sessionKey: params.targetSessionKey,
      origin: deliveredTurn,
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: sender.sessionKey,
        sourceTool: "teammate",
        ...stamp,
        ...jobs,
      },
      cfg: params.cfg,
    },
    deps.scheduled,
  );
  if (scheduled) {
    logHarnessSendRefused("scheduled", sender, params.targetSessionKey);
    return scheduled + NOTHING_SENT;
  }
  // And the agent-use switch, on the same turn: a send is never a person's own chat in the harness's, so it is refused
  // here while the agent's account is off, as its delivery would be.
  const agentUse = await harnessAgentUseRefusal(
    { sessionKey: params.targetSessionKey, origin: deliveredTurn },
    ...(deps.agentUse ? [deps.agentUse] : []),
  );
  if (agentUse) {
    logHarnessSendRefused("agent-use", sender, params.targetSessionKey);
    return agentUse + NOTHING_SENT;
  }
  return undefined;
}
