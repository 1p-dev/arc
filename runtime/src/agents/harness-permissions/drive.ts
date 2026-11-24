/**
 * Who may give a coding harness work. A harness runs on the host with full
 * access to its folder, so whoever gives it work drives an unsandboxed
 * process.
 *
 * NOBODY OUTSIDE DRIVES A HARNESS (`harnessTurnOutsideRefusal`): a turn whose
 * origin may not reach the operator's own machines may not give it work
 * either: a contact's, another instance's (an outside harness on an API key
 * included) and an unstamped one are refused, however they reached the
 * session, before the harness sees them. The operator's own turns and this
 * installation's own hooks and API clients (the local CLI's `agentCommand`
 * among them) pass, since the operator set each of them up. A scheduled job's
 * turn carries its creator's standing (`cron/creator-owner.ts`,
 * `scheduledRunOrigin`: the operator's when the operator made it); a job that
 * records no creator reaches the harness as `cron` and is refused here, and
 * one that does passes here and then meets `scheduled.ts`, which asks whether
 * its maker could start the harness (the orchestrator's ruling on review
 * finding L10, 21 Nov 2026). It is the floor every door that delivers a
 * harness's prompt meets (`commands/agent.ts`,
 * `auto-reply/reply/dispatch-acp.ts`), with the turn's origin as
 * `acp/control-plane/harness-turn-origin.ts` records it.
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
 *   rules on the same facts first, and the sender is told.
 */

import { canonicalizeAcpSessionKey } from "../../acp/control-plane/manager.utils.js";
import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isAcpSessionKey } from "../../routing/session-key.js";
import {
  isInsideOrigin,
  type MessageOrigin,
  type TurnOrigin,
  turnProvenanceStamp,
} from "../../sessions/message-origin.js";
import { readSessionOrigin, readSessionScheduledJobs } from "../../sessions/session-origin.js";
import { mergeScheduledJobsCarriers, type ScheduledJobsCarrier } from "../../sessions/turn-scheduled-jobs.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import { describeOperatorDeviceDenial, resolveOperatorDeviceDenial } from "../tools/policy/operator-devices.js";
import { type ScheduledMakerDeps, scheduledHarnessTurnRefusal } from "./scheduled.js";

const log = createSubsystemLogger("acp");

/** The origins that may give a harness work: the operator's own, and what the operator set up (hooks, API clients). */
const DRIVING_ORIGINS: ReadonlySet<MessageOrigin> = new Set(["operator", "hook", "api"]);

/**
 * The refusal for a turn that may not drive a harness, or undefined when it
 * may. Logged once here, where the turn is refused.
 */
export function harnessTurnOutsideRefusal(sessionKey: string, origin: TurnOrigin): string | undefined {
  if (origin.origin !== undefined && DRIVING_ORIGINS.has(origin.origin)) {
    return undefined;
  }
  log.info(
    `evt=harness-turn-refused reason=outside origin=${origin.origin ?? "none"} passedOn=${origin.passedOn} session=${sessionKey}`,
  );
  return (
    "A coding harness runs on this machine with full access to its folder, so only the operator's own turns, " +
    "this installation's own hooks and API clients, and a scheduled job whose maker could start it may give it " +
    "work. This message came from somebody outside, or from a job that records no maker, so the harness was not " +
    "given it."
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

/**
 * Whether the ACP session manager would drive this session as a harness (`acp/control-plane/manager.core.ts`,
 * `resolveSession`): an ACP key, or any row with ACP meta, whatever its key. A row that cannot be read counts as a
 * harness, so the check fails closed.
 */
export function isHarnessSession(cfg: PlayerOneConfig, sessionKey: string): boolean {
  if (isAcpSessionKey(sessionKey)) {
    return true;
  }
  try {
    const canonical = canonicalizeAcpSessionKey({ cfg, sessionKey });
    return Boolean(canonical && readAcpSessionEntry({ cfg, sessionKey: canonical })?.acp);
  } catch {
    return true;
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
    return "A sandboxed session cannot message a coding harness: a harness runs on the host, outside the sandbox. Nothing was sent.";
  }
  if (!isInsideOrigin(sender.origin.origin)) {
    return "A coding harness runs on this machine with full access to its folder, so only a turn from inside this installation (the operator's own) may message one. Nothing was sent.";
  }
  const denial = resolveOperatorDeviceDenial({ sessionKey: sender.sessionKey, origin: sender.origin });
  if (denial) {
    return `This session may not message a coding harness, because ${describeOperatorDeviceDenial(denial)}. Nothing was sent.`;
  }
  // The turn the delivering door will read (`agents/turn-origin.ts`, `resolveTurnOrigin`): none for a session whose row
  // cannot be read; else the harness session's own recorded origin when it is not the operator's, else the message's
  // stamp; with the jobs the sending turn carries and those the session was started with.
  const stamp = turnProvenanceStamp(sender.origin);
  const target = deps.readTarget(params.targetSessionKey);
  const targetJobs = "unreadable" in target ? undefined : target.jobs;
  const jobs = mergeScheduledJobsCarriers(stamp, targetJobs);
  const deliveredTurn: TurnOrigin =
    "unreadable" in target
      ? { passedOn: true }
      : target.origin !== undefined && target.origin !== "operator"
        ? { origin: target.origin, passedOn: true }
        : { ...(stamp.origin ? { origin: stamp.origin } : {}), passedOn: true, ...jobs };
  const outside = harnessTurnOutsideRefusal(params.targetSessionKey, deliveredTurn);
  if (outside) {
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
  return scheduled ? scheduled + NOTHING_SENT : undefined;
}
