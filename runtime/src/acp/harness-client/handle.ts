/**
 * The runtime handle Arc's ACP client hands the manager, which persists it in the session's ACP metadata
 * (`runtimeSessionName`): which harness, folder and mode the session runs, and the ACP session id to resume.
 *
 * A stored format. `arc:v1:` is this client's; `acpx:v1:` is what the acpx backend wrote before it was replaced, and
 * is read the same way so a chat started on acpx resumes here (its payload has the same fields; `acpxRecordId` is
 * acpx's own and is dropped). Decoding never throws: an unreadable handle reads as none, and the manager starts the
 * session afresh.
 */

import { isMachineSignInHome } from "../../canon/machine-sign-in.js";
import type { AcpRuntimeComputer, AcpRuntimeSessionMode } from "../runtime/types.js";

export const ARC_RUNTIME_HANDLE_PREFIX = "arc:v1:";
/** The prefix of handles the acpx backend wrote; read, never written. */
const ACPX_RUNTIME_HANDLE_PREFIX = "acpx:v1:";

export type HarnessHandleState = {
  /** The session's key, as the manager names it. */
  name: string;
  /** The harness's routing name (`claude`). */
  agent: string;
  cwd: string;
  mode: AcpRuntimeSessionMode;
  /** The adapter's ACP session id. */
  backendSessionId?: string;
  /** The harness's own session id, where the adapter states one apart from the ACP id. */
  agentSessionId?: string;
  /** The paired computer it runs on; its `cwd` is then the agent's folder there, or empty before it first opened. */
  computer?: AcpRuntimeComputer;
};

function computerField(value: unknown): AcpRuntimeComputer | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const name = stringField(record, "name");
  const nodeId = stringField(record, "nodeId");
  const reach = record.reach;
  if (!name || !nodeId || (reach !== "folder" && reach !== "computer")) {
    return undefined;
  }
  // A home that is no folder name makes no computer at all: run in no home rather than the account's own by mistake.
  const home = record.home;
  if (home !== undefined && !isMachineSignInHome(home)) {
    return undefined;
  }
  return { name, nodeId, reach, ...(home !== undefined ? { home } : {}) };
}

export function encodeHarnessHandle(state: HarnessHandleState): string {
  return `${ARC_RUNTIME_HANDLE_PREFIX}${Buffer.from(JSON.stringify(state), "utf8").toString("base64url")}`;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The state a handle carries, from either prefix; undefined for anything else. */
export function decodeHarnessHandle(runtimeSessionName: string): HarnessHandleState | undefined {
  const trimmed = runtimeSessionName.trim();
  const prefix = [ARC_RUNTIME_HANDLE_PREFIX, ACPX_RUNTIME_HANDLE_PREFIX].find((p) => trimmed.startsWith(p));
  if (!prefix) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(trimmed.slice(prefix.length), "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const name = stringField(record, "name");
  const agent = stringField(record, "agent");
  const cwd = stringField(record, "cwd") ?? "";
  const mode = record.mode;
  const computer = computerField(record.computer);
  if (!name || !agent || (!cwd && !computer) || (mode !== "persistent" && mode !== "oneshot")) {
    return undefined;
  }
  const backendSessionId = stringField(record, "backendSessionId");
  const agentSessionId = stringField(record, "agentSessionId");
  return {
    name,
    agent,
    cwd,
    mode,
    ...(backendSessionId ? { backendSessionId } : {}),
    ...(agentSessionId ? { agentSessionId } : {}),
    ...(computer ? { computer } : {}),
  };
}
