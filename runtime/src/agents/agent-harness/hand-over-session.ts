/**
 * The session's part of a harness agent's hand-over (`hand-over.ts`): who its
 * manager is when it has a starter, the keys it reads as files, and either
 * how to report and, for a worker in an arc, its role (`arc-worker`, carried with its notes). The same lines today's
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

import { loadArcCodingWorkerSkill, loadArcWorkerSkill } from "../../acp/control-plane/arc-worker-skill.js";
import { type HarnessPairedPartner, withHarnessFirstPromptBrief } from "../../acp/control-plane/harness-mcp.js";
import { harnessManagerName } from "../../acp/harness-manager.js";
import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import type { HarnessKeyFileDelivery } from "../../canon/harnesses/index.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { harnessSessionStarter } from "../../mcp-server/harness-session/standing.js";
import { readSessionPair } from "../../sessions/paired-session.js";
import { readHarnessKeyRefs } from "../../vault/harness-key-refs.js";

const log = createSubsystemLogger("agent-harness");

export type HarnessSessionBriefDetails = {
  brief: string | undefined;
  inArc: boolean;
  arcSkill: boolean;
};

export async function buildHarnessSessionBrief(params: {
  sessionKey: string;
  starterSessionKey?: string;
  connected: boolean;
  keyFileDelivery?: HarnessKeyFileDelivery;
}): Promise<HarnessSessionBriefDetails> {
  const entry = readAcpSessionEntry({ sessionKey: params.sessionKey })?.entry;
  const starter = params.starterSessionKey ?? harnessSessionStarter(entry);
  const managerName = starter ? harnessManagerName(starter) : undefined;
  const pair = readSessionPair(entry);
  const pairedPartner: HarnessPairedPartner | undefined =
    pair && starter && managerName && pair.pairedBy.toLowerCase() === starter.toLowerCase()
      ? { sessionKey: pair.sessionKey, name: harnessManagerName(pair.sessionKey), managerName }
      : undefined;
  // `arc-worker` and `arc-coding`'s worker section are for a session with a lead and the tools the MCP brings.
  const inArc = starter && params.connected ? await isInArc(params.sessionKey) : false;
  const [arcSkill, arcCodingSkill] = inArc
    ? await Promise.all([loadArcWorkerSkill(params.sessionKey), loadArcCodingWorkerSkill(params.sessionKey)])
    : [undefined, undefined];
  const brief = withHarnessFirstPromptBrief("", {
    managerName,
    connected: params.connected,
    keys: readHarnessKeyRefs(entry?.harnessKeys),
    ...(params.keyFileDelivery ? { keyFileDelivery: params.keyFileDelivery } : {}),
    ...(arcSkill ? { arcSkill } : {}),
    ...(arcCodingSkill ? { arcCodingSkill } : {}),
    ...(pairedPartner ? { pairedPartner } : {}),
  }).trim();
  return {
    brief: brief || undefined,
    inArc,
    arcSkill: Boolean(arcSkill?.trim()),
  };
}

export async function harnessSessionBrief(params: {
  sessionKey: string;
  starterSessionKey?: string;
  connected: boolean;
  keyFileDelivery?: HarnessKeyFileDelivery;
}): Promise<string | undefined> {
  return (await buildHarnessSessionBrief(params)).brief;
}

async function isInArc(sessionKey: string): Promise<boolean> {
  try {
    return (await import("../../acp/control-plane/arc-tree.runtime.js")).isHarnessInArc(sessionKey);
  } catch (error) {
    log.warn(`evt=harness_arc_check_failed session=${sessionKey} error=${formatErrorMessage(error)}`);
    return false;
  }
}
