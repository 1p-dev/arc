/**
 * The hand-over's bookkeeping in a harness session's metadata, and what the manager hands the backend at a start
 * (`manager.hand-over.ts` reads the hand-over itself). Pure.
 */

import { createHash } from "node:crypto";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { buildHarnessSystemNoticeMarker } from "../harness-system-notice.js";
import type { AcpRuntimeEnsureInput } from "../runtime/types.js";

export type HarnessSessionStart = {
  /** The MCP servers the agent selected, filled for this session (lane D's `harnessAgentSessionMcpServers`). */
  mcpServers?: AcpRuntimeEnsureInput["mcpServers"];
  /** The folder it starts in when the start named none: the agent's home. */
  cwd?: string;
  additionalDirectories: string[];
  readOnly: boolean;
  /** The hand-over and its hash; absent for a session whose agent is no harness agent. */
  handOver?: { text: string; hash: string; inArc?: boolean; arcSkill?: boolean };
  /** The paired computer a harness agent runs on (lane C's `target.machine`) and its reach; none: this installation. */
  computer?: AcpRuntimeEnsureInput["computer"];
};

export function handOverHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

type HandOverFields = Pick<SessionAcpMeta, "handOverHash" | "handOverPending">;

/** The hand-over fields of a meta, for a rewrite that keeps them. */
export function carryHandOver(meta: HandOverFields | undefined): HandOverFields {
  return {
    ...(meta?.handOverHash ? { handOverHash: meta.handOverHash } : {}),
    ...(meta?.handOverPending ? { handOverPending: true } : {}),
  };
}

/**
 * The hand-over fields of a session that just opened: given in its system prompt (`delivered`), its hash is kept; to
 * go at the head of its next turn, it is pending. A resume that kept its first start's prompt is pending only when the
 * hand-over changed since.
 */
export function handOverOnOpen(params: {
  start: HarnessSessionStart;
  delivered: boolean;
  resumed: boolean;
  previous: HandOverFields | undefined;
}): HandOverFields {
  const handOver = params.start.handOver;
  if (!handOver) {
    return {};
  }
  if (params.resumed) {
    const previousHash = params.previous?.handOverHash;
    return {
      ...(previousHash ? { handOverHash: previousHash } : {}),
      ...(params.previous?.handOverPending || previousHash !== handOver.hash ? { handOverPending: true } : {}),
    };
  }
  return params.delivered ? { handOverHash: handOver.hash } : { handOverPending: true };
}

/** The line that leads a hand-over sent again, unchanged, into a session resumed after its first turn was cut off. */
export const HAND_OVER_RESENT_LEAD = `${buildHarnessSystemNoticeMarker("hand-over-resent")}\n\nThis session's first turn was cut off before it finished, so your instructions are sent again below. Where this conversation already holds them, they are not a new task: carry on with the work they set, checking what you already did.`;

/**
 * What a turn that carries a pending hand-over leads with: the whole of it, said to replace the earlier one on a
 * resume after it changed, or said to be the same one again on a resume of a session whose first turn was cut off.
 */
export function handOverLead(params: { text: string; replacesEarlier: boolean; resent?: boolean }): string {
  if (params.replacesEarlier) {
    return `Your instructions have changed since this session started. They now read as follows, and they replace the earlier ones.\n\n${params.text}`;
  }
  return params.resent ? `${HAND_OVER_RESENT_LEAD}\n\n${params.text}` : params.text;
}

/**
 * What the backend is handed at a start: the folder (the start's, else the agent's home), the extra folders and
 * read-only flag, and the hand-over as its system prompt where the backend delivers one for this harness.
 */
export function harnessEnsureInputs(params: {
  start: HarnessSessionStart;
  cwd: string | undefined;
  delivered: boolean;
}): Pick<
  AcpRuntimeEnsureInput,
  "cwd" | "additionalDirectories" | "systemPrompt" | "readOnly" | "mcpServers" | "computer"
> {
  // A session on a paired computer takes no folder of this installation: the client finds the agent's own there.
  const cwd = params.start.computer ? undefined : (params.cwd ?? params.start.cwd);
  return {
    ...(cwd ? { cwd } : {}),
    ...(params.start.computer ? { computer: params.start.computer } : {}),
    ...(params.start.additionalDirectories.length > 0
      ? { additionalDirectories: params.start.additionalDirectories }
      : {}),
    ...(params.delivered && params.start.handOver ? { systemPrompt: params.start.handOver.text } : {}),
    ...(params.start.readOnly ? { readOnly: true } : {}),
    ...(params.start.mcpServers && params.start.mcpServers.length > 0 ? { mcpServers: params.start.mcpServers } : {}),
  };
}
