import { findExecConfirmClass } from "./classes.js";
import { gatherConfirmFacts } from "./confirm-facts.js";
import { resolveHardStopAnchors, type HardStopAnchor } from "./hard-stops.js";
import type { OperandContext } from "./operands.js";
import { buildConfirmRequiredPayload, type ConfirmRequiredPayload } from "./result.js";
import { consumeConfirmToken, issueConfirmToken } from "./tokens.js";
import type { ConfirmLine, ExecConfirmClassId } from "./types.js";

/**
 * The agent-confirm gate (operator ruling 2026-10-20), the one owner of the
 * decision for a command that hits a confirm class:
 *
 * 1. a hard stop (the root, a home, the state directory or config home, a
 *    protected path, a symlink out of the workspace) refuses, token or not;
 * 2. without a valid token, the command does not run and the agent gets the
 *    facts and a one-time token (confirm-required);
 * 3. with a valid token for this exact command, folder, run and targets, the
 *    command goes on to the ordinary gates, as any other command does.
 *
 * It decides; the exec host acts on the outcome. The clock and the anchors
 * come in through deps.
 */

export type ConfirmedRun = {
  classId: ExecConfirmClassId;
  classLabel: string;
  command: string;
  cwd: string;
  reason: string;
  /** What it deletes, for the record: the resolved paths. */
  targets: string[];
  unresolvedCount: number;
  sessionKey: string;
  runId: string;
  /**
   * Whether the targets are still the ones the agent confirmed, with no hard
   * stop. The card path waits on a person, so it asks again before it runs.
   */
  stillAsConfirmed: () => Promise<boolean>;
};

export type ExecConfirmGateOutcome =
  | { kind: "pass" }
  | { kind: "refused"; message: string; classId: ExecConfirmClassId }
  | { kind: "required"; payload: ConfirmRequiredPayload }
  | { kind: "confirmed"; run: ConfirmedRun };

export type ExecConfirmGateInput = {
  line: ConfirmLine;
  context: OperandContext;
  workspaceRoots: readonly string[];
  sessionKey: string;
  runId: string;
  presented?: { token: string; reason: string };
};

export type ExecConfirmGateDeps = {
  now?: () => number;
  anchors?: () => Promise<HardStopAnchor[]>;
};

export function hardStopMessage(classLabel: string, hardStop: string): string {
  return (
    `exec refused: this ${classLabel} would remove something no confirmation unlocks: ${hardStop}. ` +
    "Name a narrower target inside your workspace, or ask the operator to do it themselves."
  );
}

/**
 * The hard-stop refusal alone, with no token issued or spent: for a refusal
 * that answers before this gate (the permission-file guard, which since #526
 * also refuses `rm -rf ~`), so the hard stop's own words still answer a hard
 * stop. Null when the command is of no confirm class or hits no hard stop.
 */
export async function execHardStopRefusal(
  input: Pick<ExecConfirmGateInput, "line" | "context" | "workspaceRoots">,
  deps: Pick<ExecConfirmGateDeps, "anchors"> = {},
): Promise<string | null> {
  const cls = findExecConfirmClass(input.line);
  if (!cls) {
    return null;
  }
  const facts = await gatherConfirmFacts({
    cls,
    line: input.line,
    context: input.context,
    workspaceRoots: input.workspaceRoots,
    anchors: await (deps.anchors ?? resolveHardStopAnchors)(),
  });
  return facts.hardStop ? hardStopMessage(cls.labelOf(input.line), facts.hardStop) : null;
}

export async function runExecConfirmGate(
  input: ExecConfirmGateInput,
  deps: ExecConfirmGateDeps = {},
): Promise<ExecConfirmGateOutcome> {
  const cls = findExecConfirmClass(input.line);
  if (!cls) {
    return { kind: "pass" };
  }
  const now = deps.now ?? Date.now;
  const label = cls.labelOf(input.line);
  const gather = async () =>
    await gatherConfirmFacts({
      cls,
      line: input.line,
      context: input.context,
      workspaceRoots: input.workspaceRoots,
      anchors: await (deps.anchors ?? resolveHardStopAnchors)(),
    });
  const facts = await gather();
  if (facts.hardStop) {
    return { kind: "refused", classId: cls.id, message: hardStopMessage(label, facts.hardStop) };
  }
  const binding = {
    classId: cls.id,
    command: input.line.command,
    cwd: input.context.cwd,
    sessionKey: input.sessionKey,
    runId: input.runId,
    fingerprint: facts.fingerprint,
  };
  const spent = input.presented ? consumeConfirmToken(input.presented.token, binding, now()) : undefined;
  if (spent?.ok && input.presented) {
    return {
      kind: "confirmed",
      run: {
        classId: cls.id,
        classLabel: label,
        command: input.line.command,
        cwd: input.context.cwd,
        reason: input.presented.reason,
        targets: facts.targets.map((target) => target.path),
        unresolvedCount: facts.unresolved.length,
        sessionKey: input.sessionKey,
        runId: input.runId,
        stillAsConfirmed: async () => {
          const again = await gather();
          return !again.hardStop && again.fingerprint === facts.fingerprint;
        },
      },
    };
  }
  const issuedAt = now();
  const { token, expiresAtMs } = issueConfirmToken(binding, issuedAt);
  return {
    kind: "required",
    payload: buildConfirmRequiredPayload({
      cls,
      label,
      command: input.line.command,
      cwd: input.context.cwd,
      facts,
      token,
      expiresAtMs,
      now: issuedAt,
      ...(spent && !spent.ok ? { refusal: spent.refusal } : {}),
    }),
  };
}
