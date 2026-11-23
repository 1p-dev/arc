/**
 * The session's part of a harness agent's hand-over (`hand-over.ts`): who its
 * manager is when it has a starter, the keys it reads as files, and either
 * the arc's basics (`arc-harness`, carried with its notes) or how to report. The same lines today's
 * first prompt carries, made by their one owner
 * (`acp/control-plane/harness-mcp.ts`), so the two never say different things.
 *
 * A harness agent is connected to Arc's MCP as itself (round contract 7), so
 * it is told how to report whether or not anyone started it, wherever it has
 * the MCP (`connected`, from `agents/harness-permissions/arc-mcp.ts`); a
 * session without it (its credential gone, or a Sidekick too old to carry the
 * bridge's relay) is told it reports in its reply. A lookup that fails (the
 * arc check) leaves that line out rather than fail the start.
 */

import { loadArcHarnessSkill } from "../../acp/control-plane/arc-harness-skill.js";
import { withHarnessFirstPromptBrief } from "../../acp/control-plane/harness-mcp.js";
import { harnessManagerName } from "../../acp/harness-manager.js";
import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { harnessSessionStarter } from "../../mcp-server/harness-session/standing.js";
import { readHarnessKeyRefs } from "../../vault/harness-key-refs.js";

const log = createSubsystemLogger("agent-harness");

export async function harnessSessionBrief(params: {
  sessionKey: string;
  starterSessionKey?: string;
  connected: boolean;
}): Promise<string | undefined> {
  const entry = readAcpSessionEntry({ sessionKey: params.sessionKey })?.entry;
  const starter = params.starterSessionKey ?? harnessSessionStarter(entry);
  // `arc-harness` speaks of the tools the MCP brings, so a session without them is not sent there.
  const inArc = starter && params.connected ? await isInArc(params.sessionKey) : false;
  const arcSkill = inArc ? await loadArcHarnessSkill(params.sessionKey) : undefined;
  const brief = withHarnessFirstPromptBrief("", {
    managerName: starter ? harnessManagerName(starter) : undefined,
    connected: params.connected,
    keys: readHarnessKeyRefs(entry?.harnessKeys),
    ...(arcSkill ? { arcSkill } : {}),
  }).trim();
  return brief || undefined;
}

async function isInArc(sessionKey: string): Promise<boolean> {
  try {
    return (await import("../../acp/control-plane/arc-tree.runtime.js")).isHarnessInArc(sessionKey);
  } catch (error) {
    log.warn(`evt=harness_arc_check_failed session=${sessionKey} error=${formatErrorMessage(error)}`);
    return false;
  }
}
