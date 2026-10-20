import { randomUUID } from "node:crypto";
import { maskSecretShapes } from "../../infra/redact-command-text.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { ConfirmedRun } from "./gate.js";
import { cleanConfirmReason } from "./reason.js";

/**
 * Every confirmed command that runs leaves two marks (operator ruling
 * 2026-10-20): one log line (the class, a summary of the targets, the reason,
 * never what the files held) and a visible `exec-confirmed` entry in the chat,
 * saying what ran and why. The entry joins the running turn or is recorded
 * without one (`deliverPassiveSystemEntry`), and never starts a turn.
 */

const log = createSubsystemLogger("exec-confirm");

/** The always-logged event for a confirmed command that ran. */
export const EXEC_CONFIRMED_RUN_EVENT = "exec-confirmed-run";

const ENTRY_TEXT_LIMIT = 300;

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 3)}...` : flat;
}

function targetSummary(run: ConfirmedRun): string {
  const [first] = run.targets;
  const more = run.targets.length - 1;
  const named = first === undefined ? "no resolved target" : more > 0 ? `${first} and ${more} more` : first;
  return run.unresolvedCount > 0 ? `${named}, ${run.unresolvedCount} unresolved` : named;
}

export type RecordConfirmedRunDeps = {
  deliver?: (entry: {
    sessionKey: string;
    text: string;
    data: Record<string, unknown>;
    idempotencyKey: string;
  }) => Promise<unknown>;
};

async function deliverEntry(entry: {
  sessionKey: string;
  text: string;
  data: Record<string, unknown>;
  idempotencyKey: string;
}): Promise<unknown> {
  const { deliverPassiveSystemEntry } = await import("./record.runtime.js");
  return await deliverPassiveSystemEntry({ ...entry, type: "exec-confirmed" });
}

/** Record a confirmed command just before it runs. Never throws: the record must not stop the run. */
export async function recordConfirmedRun(run: ConfirmedRun, deps: RecordConfirmedRunDeps = {}): Promise<void> {
  const reason = clip(maskSecretShapes(cleanConfirmReason(run.reason) ?? ""), 200);
  const targets = clip(targetSummary(run), 200);
  log.info(`confirmed ${run.classLabel} ran: ${targets}; reason: ${reason}`, {
    evt: EXEC_CONFIRMED_RUN_EVENT,
    class: run.classId,
    session: run.sessionKey,
    run: run.runId,
    targetCount: run.targets.length,
    unresolvedCount: run.unresolvedCount,
  });
  if (!run.sessionKey) {
    return;
  }
  const command = clip(maskSecretShapes(run.command), ENTRY_TEXT_LIMIT);
  try {
    await (deps.deliver ?? deliverEntry)({
      sessionKey: run.sessionKey,
      text: `The agent confirmed a ${run.classLabel} and it ran: ${command} (in ${run.cwd}). Reason: ${reason}`,
      data: {
        classId: run.classId,
        classLabel: run.classLabel,
        command,
        cwd: run.cwd,
        reason,
        targets: run.targets.slice(0, 10),
        targetCount: run.targets.length,
      },
      idempotencyKey: `exec-confirmed:${randomUUID()}`,
    });
  } catch (error) {
    log.warn(`confirmed run entry not written: ${String(error)}`, {
      evt: "exec-confirmed-entry-failed",
      session: run.sessionKey,
    });
  }
}
