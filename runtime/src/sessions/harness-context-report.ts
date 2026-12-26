/**
 * How full a coding-harness session's context is, as its harness reports it (`acp/harness-client/context-fill.ts`). Arc
 * does not build a harness's prompt, so its own token counts say nothing about it: what the harness has not reported is
 * said to be unknown, never worked out from them.
 */
import { latestHarnessContextFill } from "../acp/harness-client/context-fill.js";
import { isHarnessSessionRow } from "../acp/runtime/session-meta.js";
import { harnessDefinitionOf } from "../canon/harnesses/index.js";
import type { SessionEntry } from "../config/sessions/types.js";

export type HarnessContextReport = {
  /** The harness as people know it ("Claude Code"). */
  harness: string;
  /** Tokens in its context; absent when it has not said. */
  used?: number;
  /** Its context window; absent when it has not said. */
  size?: number;
  /** When it last reported (ISO 8601); absent when it never has. */
  reportedAt?: string;
};

/** The session's report, or undefined for a session that runs on no harness. */
export function readHarnessContextReport(
  sessionKey: string,
  entry: Pick<SessionEntry, "acp" | "harnessContextFill">,
): HarnessContextReport | undefined {
  if (!isHarnessSessionRow(sessionKey, entry)) {
    return undefined;
  }
  const harness = harnessDefinitionOf(entry.acp?.agent)?.displayName ?? "The harness";
  const fill = latestHarnessContextFill(sessionKey, entry);
  const size = fill?.size ? fill.size : undefined;
  if (fill?.used === undefined && size === undefined) {
    return { harness };
  }
  return {
    harness,
    ...(fill?.used !== undefined ? { used: fill.used } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(fill ? { reportedAt: new Date(fill.at).toISOString() } : {}),
  };
}

/** The report in a sentence, for the agent that asked. */
export function harnessContextWords(report: HarnessContextReport): string {
  const { harness, used, size, reportedAt } = report;
  if (used !== undefined && size !== undefined) {
    return `The context figures are what ${harness} last reported (${reportedAt}).`;
  }
  if (used !== undefined) {
    return `${harness} last reported ${used} tokens in its context (${reportedAt}) but not the size of its window, so how full it is isn't known.`;
  }
  return `${harness} has not reported how much of its context is used, so how full it is isn't known.`;
}
