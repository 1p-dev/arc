import { harnessDefinitionOf } from "../canon/harnesses/index.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { harnessSessionStarter } from "../mcp-server/harness-session/standing.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import { type AcpSpawnParentRelayHandle, startAcpSpawnParentStreamRelay } from "./acp-spawn-parent-stream.js";
import { getAgentHarness } from "./agent-harness/store.js";
import { harnessSessionHasArcMcp } from "./harness-permissions/index.js";

/**
 * A coding harness's turn that a boot resumed after a gateway restart is
 * watched for its manager, as the turn it replaces was.
 *
 * A harness started under a manager gets the spawn's relay, which brings its
 * failure to the session that started it, and its last message only when it
 * has no Arc MCP to answer with (`acp-spawn-parent-stream.ts`). The
 * relay lives in the gateway process, so a restart ended it with the turn, and
 * the resumed turn's end or failure reached nobody (roll 55 on mai: the
 * manager was never told its harness had failed). The resumed turn gets the
 * same relay, saying the turn is a restart's resume. Returns undefined when
 * the turn is no restart's resume, or the harness has no manager.
 *
 * The heartbeat's resume (`gateway/harness-heartbeat.ts`) is the same entry
 * and gets the same relay, but is not said to follow a restart: it may follow a
 * reset the harness waited for, and the relay's line would then say what did
 * not happen.
 */
export function startHarnessRestartRelay(params: {
  runId: string;
  sessionKey: string;
  /** The harness session's own row: its starter, and its label to name it by. */
  entry: SessionEntry | undefined;
  /** The harness it runs on. */
  agentId: string;
  systemEntries: ReadonlyArray<Pick<InputSystemEntry, "type" | "data">>;
}): AcpSpawnParentRelayHandle | undefined {
  const restart = params.systemEntries.find((entry) => entry.type === "gateway-restart");
  if (!restart) {
    return undefined;
  }
  const managerKey = harnessSessionStarter(params.entry);
  if (!managerKey || managerKey === params.sessionKey) {
    return undefined;
  }
  return startAcpSpawnParentStreamRelay({
    runId: params.runId,
    parentSessionKey: managerKey,
    childSessionKey: params.sessionKey,
    // A manager may run several harnesses of one kind: its label tells them apart.
    agentId: params.entry?.label?.trim() || params.agentId,
    afterGatewayRestart: restart.data?.resumedBy === undefined,
    reportsItself: () => harnessReportsItself(params.sessionKey, params.agentId),
  });
}

/** Whether the session holds Arc's MCP, so it answers its manager itself. */
function harnessReportsItself(sessionKey: string, harness: string): boolean {
  const definition = harnessDefinitionOf(harness);
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  if (!definition || !agentId) {
    return false;
  }
  const machine = getAgentHarness(agentId)?.machine ?? null;
  return harnessSessionHasArcMcp({ sessionKey, definition, onComputer: machine !== null });
}
