/**
 * One line when a call goes out to a computer and one when it ends, joined by the call's id. Ids, names and times only:
 * never the parameters, which hold commands, paths and typed text.
 */

import { NODE_BROWSER_CDP_COMMAND } from "../infra/node-commands.js";
import { SIDEKICK_PROCESS_STREAM_ALL_VERBS } from "../infra/sidekick-process-stream.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("gateway/node-calls");

/** Sent many times a second by a harness's stream or a driven browser tab: only a failure is worth a line. */
const BUSY_COMMANDS: ReadonlySet<string> = new Set([...SIDEKICK_PROCESS_STREAM_ALL_VERBS, NODE_BROWSER_CDP_COMMAND]);

export type NodeCallFacts = { id: string; nodeId: string; connId: string; command: string; chat?: string };

/** The chat a call is for, when its parameters name one. */
export function chatOfNodeCall(params: unknown): string | undefined {
  const { sessionKey, shellSessionKey } = (params && typeof params === "object" ? params : {}) as Record<
    string,
    unknown
  >;
  const chat = sessionKey ?? shellSessionKey;
  return typeof chat === "string" && chat.trim() ? chat.trim() : undefined;
}

function facts(call: NodeCallFacts): string {
  return `id=${call.id} node=${call.nodeId} conn=${call.connId} command=${call.command} chat=${call.chat ?? "-"}`;
}

export function logNodeCallSent(call: NodeCallFacts): void {
  log[BUSY_COMMANDS.has(call.command) ? "debug" : "info"](`evt=node-call-sent ${facts(call)}`);
}

/** `outcome`: `ok`, the computer's or the gateway's error code, or how the wait ended. */
export function logNodeCallEnded(call: NodeCallFacts, outcome: string, sentAt: number): void {
  const quiet = outcome === "ok" && BUSY_COMMANDS.has(call.command);
  log[quiet ? "debug" : "info"](`evt=node-call-ended ${facts(call)} outcome=${outcome} ms=${Date.now() - sentAt}`);
}

/** The call waits on although its connection is gone. */
export function logNodeCallKept(call: NodeCallFacts, why: string): void {
  log.info(`evt=node-call-kept ${facts(call)} why=${why}`);
}
