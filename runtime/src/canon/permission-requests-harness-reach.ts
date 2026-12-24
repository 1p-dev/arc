/**
 * The `harness-reach` permission request: an agent asks to let a harness agent
 * on a computer paired through Sidekick change anything there (Frank's ruling
 * of 21 Nov 2026 on what a harness agent may change). On that computer
 * anything runs the harness with its sandbox off, on somebody's own machine,
 * so an agent's widening waits for the operator's yes; on this installation the
 * container is the limit and no card is needed
 * (`agents/harness-permissions/settings.ts`, `harnessScopeVerdict`).
 *
 * Raised only by a change to the agent's settings (`agents/agent-harness/update.ts`,
 * through `harness_agent_update`), and for that change alone: from its folder
 * to anything, on the computer the agent runs on now. Approving checks the
 * agent again as it is then (`agents/agent-harness/reach-request.ts`, in the
 * host's `checkChange` and its apply) and writes it as the operator's own
 * change; an agent that moved, or whose setting changed since, is left as it is.
 */

import { isMachineRefusal, readMachineName } from "../machines/validate.js";
import { harnessDefinition, type HarnessId, isHarnessId } from "./harnesses/index.js";

export type HarnessReachRequestChange = {
  kind: "harness-reach";
  /** What it may change now: its folder. */
  from: "folder";
  /** What approving lets it change: anything. */
  to: "anything";
  /** The paired computer it runs on, by its name in the machines list. */
  machine: string;
  /**
   * Optional harness id (e.g. `"antigravity"`) when asking for an ordinary
   * trusted agent to run on a harness that has no folder sandbox on `machine`.
   */
  harness?: HarnessId;
  /**
   * Immutable Sidekick device id (`nodeId`) of `machine` when asking for an
   * ordinary trusted agent; required when `harness` is set so a pending card
   * cannot land on a different computer that later takes the same name.
   */
  nodeId?: string;
};

/** A `harness-reach` change as the update or ordinary-agent start raises it, or the reason it is refused. */
export function normalizeHarnessReachRequestChange(
  raw: Record<string, unknown>,
): { ok: true; change: HarnessReachRequestChange } | { ok: false; reason: string } {
  if (raw.from !== "folder" || raw.to !== "anything") {
    return { ok: false, reason: "a harness agent's card asks only to widen its folder to anything" };
  }
  const machine = readMachineName(raw.machine);
  if (isMachineRefusal(machine)) {
    return { ok: false, reason: "machine is the paired computer the harness agent runs on" };
  }
  let nodeId: string | undefined;
  if (raw.nodeId !== undefined) {
    if (typeof raw.nodeId !== "string" || !raw.nodeId.trim()) {
      return { ok: false, reason: "nodeId must be a non-empty paired computer id" };
    }
    nodeId = raw.nodeId.trim();
  }
  if (raw.harness !== undefined) {
    if (typeof raw.harness !== "string" || !isHarnessId(raw.harness)) {
      return { ok: false, reason: "harness must be a known coding harness id" };
    }
    if (!nodeId) {
      return { ok: false, reason: "nodeId is required when asking for an ordinary agent's harness approval" };
    }
    return {
      ok: true,
      change: { kind: "harness-reach", from: "folder", to: "anything", machine, harness: raw.harness, nodeId },
    };
  }
  return {
    ok: true,
    change: {
      kind: "harness-reach",
      from: "folder",
      to: "anything",
      machine,
      ...(nodeId ? { nodeId } : {}),
    },
  };
}

/** What approving lets it do, as the end of "Nova asks to let Coder <this>" (or "Coder asks to <this>"). */
export function describeHarnessReachChangeAsked(change: HarnessReachRequestChange): string {
  if (change.harness) {
    const displayName = harnessDefinition(change.harness).displayName;
    return `run on ${displayName} on ${change.machine} without a sandbox and change anything on ${change.machine}`;
  }
  return `change anything on ${change.machine}: install tools and change any file there, with its sandbox off`;
}

/** What the asking agent is told once the card is settled; `self` when it asked for itself. */
export function describeHarnessReachRequestOutcome(
  parties: { target: string; self: boolean },
  change: HarnessReachRequestChange,
  status: "approved" | "denied" | "expired",
): string {
  const who = parties.self ? "you" : parties.target;
  if (change.harness) {
    const displayName = harnessDefinition(change.harness).displayName;
    switch (status) {
      case "approved":
        return `The operator approved your request: ${who} may run on ${displayName} on ${change.machine} without a sandbox and change anything on ${change.machine} from ${parties.self ? "your" : "its"} next session. Continue the task.`;
      case "denied":
        return `The operator said no to letting ${who} run on ${displayName} on ${change.machine} without a sandbox, so nothing was changed. Continue the task without it.`;
      case "expired":
        return `Nobody answered the request to let ${who} run on ${displayName} on ${change.machine} without a sandbox in time, so nothing changed. Continue the task without it, and ask again only if you still need it.`;
    }
  }
  switch (status) {
    case "approved":
      return `The operator approved your request: ${who} may change anything on ${change.machine} from ${parties.self ? "your" : "its"} next session. Continue the task.`;
    case "denied":
      return `The operator said no to letting ${who} change anything on ${change.machine}, so ${parties.self ? "you still change only your" : "it still changes only its"} folder there. Continue the task without it.`;
    case "expired":
      return `Nobody answered the request to let ${who} change anything on ${change.machine} in time, so nothing changed. Continue the task without it, and ask again only if you still need it.`;
  }
}
