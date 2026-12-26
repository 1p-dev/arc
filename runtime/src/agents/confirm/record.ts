import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { cleanConfirmReason } from "./reason.js";

/**
 * Every call an agent confirmed leaves two marks (A-1126-37, as exec's confirmed delete does since 2026-10-20):
 * - one gateway log line: the kind, the tool, the session and run, what was reached, and the reason;
 * - a visible `agent-confirmed` entry in the chat, saying what was confirmed and why.
 * Neither carries the call's other argument values or any file's contents. The entry joins the running turn or is
 * recorded with none (`deliverPassiveSystemEntry`), and never starts a turn. Exec keeps its own record
 * (`exec-confirm/record.ts`), whose words its tests pin.
 */

const log = createSubsystemLogger("confirm");

/** The always-logged event for a call an agent confirmed. */
export const AGENT_CONFIRMED_CALL_EVENT = "agent-confirmed-call";

const ENTRY_TEXT_LIMIT = 300;

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 3)}...` : flat;
}

export type ConfirmedCall = {
  /** The kind of confirm (`workspace:cross-project`). */
  kind: string;
  /** The tool the agent called (`workspace_write_file`). */
  tool: string;
  /** What the agent was confirming, in a few words a person reads ("reaching workspace 'Home' (project Home)"). */
  summary: string;
  /** The same for the operator's card, when `summary` names an account by a sandboxed caller's stand-in. */
  operatorSummary?: string;
  reason: string | undefined;
  sessionKey: string;
  runId: string;
  /** Plain facts for the chat's card and the log; never an argument's value or a file's contents. */
  data?: Record<string, unknown>;
};

export type RecordConfirmedCallDeps = {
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
  return await deliverPassiveSystemEntry({ ...entry, type: "agent-confirmed" });
}

/** Record a confirmed call as it goes ahead. Never throws: the record must not stop the call. */
export async function recordConfirmedCall(call: ConfirmedCall, deps: RecordConfirmedCallDeps = {}): Promise<void> {
  const reason = cleanConfirmReason(call.reason) ?? "no reason given";
  const summary = clip(call.summary, ENTRY_TEXT_LIMIT);
  log.info(`agent confirmed ${summary} with ${call.tool}; reason: ${reason}`, {
    evt: AGENT_CONFIRMED_CALL_EVENT,
    kind: call.kind,
    tool: call.tool,
    session: call.sessionKey,
    run: call.runId,
  });
  if (!call.sessionKey) {
    return;
  }
  try {
    await (deps.deliver ?? deliverEntry)({
      sessionKey: call.sessionKey,
      text: `The agent confirmed ${summary} (${call.tool}). Reason: ${reason}`,
      data: {
        ...call.data,
        kind: call.kind,
        tool: call.tool,
        summary,
        ...(call.operatorSummary ? { operatorSummary: clip(call.operatorSummary, ENTRY_TEXT_LIMIT) } : {}),
        reason,
      },
      idempotencyKey: `agent-confirmed:${randomUUID()}`,
    });
  } catch (error) {
    log.warn(`confirmed call entry not written: ${String(error)}`, {
      evt: "agent-confirmed-entry-failed",
      session: call.sessionKey,
    });
  }
}
