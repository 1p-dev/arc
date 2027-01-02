import type { SessionEntry } from "../config/sessions/types.js";
import { harnessSessionStarter } from "../mcp-server/harness-session/standing.js";
import { cleanTagLabel } from "../sessions/session-label.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import { type AcpSpawnParentRelayHandle, startAcpSpawnParentStreamRelay } from "./acp-spawn-parent-stream.js";

/**
 * A coding harness's turn that a boot resumed after a gateway restart is
 * watched for its manager, as the turn it replaces was.
 *
 * A harness started under a manager gets the spawn's relay, which brings its
 * failure to the session that started it (`acp-spawn-parent-stream.ts`). The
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
  const restartRootRunId = typeof restart.data?.rootRunId === "string" ? restart.data.rootRunId.trim() : "";
  return startAcpSpawnParentStreamRelay({
    runId: params.runId,
    parentSessionKey: managerKey,
    childSessionKey: params.sessionKey,
    // A manager may run several harnesses of one kind: its label tells them apart.
    agentId: cleanTagLabel(params.entry?.label) || params.agentId,
    afterGatewayRestart: restart.data?.resumedBy === undefined,
    ...(restartRootRunId ? { restartRootRunId } : {}),
  });
}
