/**
 * A snapshot with `read` (private-repo/1p/plans/browser-locate/, layer 3): the agent asks
 * one question about the page, the page goes to a side call, and the agent
 * reads the passage that answers it, copied from the page, or that nothing on
 * the page does. The snapshot itself never reaches the agent.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { LocateContext } from "../../browser/locate/locate.runtime.js";
import { READ_MAX_CHARS, readLines } from "../../browser/locate/read.js";
import type { ReadOutcome, ReadParams } from "../../browser/locate/read.runtime.js";
import type { SecretFieldProbe } from "../../browser/secret-fields.js";
import { wrapExternalContent } from "../../security/external-content.js";
import { type SnapshotPlace, takeSnapshot } from "./browser-tool.locate.js";
import { ToolInputError } from "./common.js";

/** The reader, loaded only when a snapshot asks a question. */
async function runReader(ctx: LocateContext | null, params: ReadParams): Promise<ReadOutcome> {
  const { readPage } = await import("../../browser/locate/read.runtime.js");
  return readPage(ctx, params);
}

const deps = { takeSnapshot, readPage: runReader };

export const __testing = {
  setDepsForTest(overrides: Partial<typeof deps> | null): void {
    deps.takeSnapshot = overrides?.takeSnapshot ?? takeSnapshot;
    deps.readPage = overrides?.readPage ?? runReader;
  },
};

/** A snapshot's `read`, checked once here; undefined when it has none. */
export function readQuestion(params: Record<string, unknown>): string | undefined {
  if (params.read === undefined) {
    return undefined;
  }
  const question = typeof params.read === "string" ? params.read.trim() : "";
  if (!question) {
    throw new ToolInputError("snapshot: read asks a question about the page");
  }
  if (question.length > READ_MAX_CHARS) {
    throw new ToolInputError(`snapshot: read is at most ${READ_MAX_CHARS} characters`);
  }
  return question;
}

/**
 * Snapshot parameters that shape a snapshot's output, which a read never returns. The read takes its own AI snapshot
 * with aria refs, so `snapshotFormat: "ai"` and `refs: "aria"` (what the tool's description asks for on every
 * snapshot) are what it uses anyway, and are not named.
 */
const READ_FORMAT_ONLY_PARAMS = [
  "snapshotFormat",
  "refs",
  "mode",
  "interactive",
  "compact",
  "depth",
  "limit",
  "maxChars",
  "labels",
] as const;

/**
 * What a read is scoped to (`selector`, `frame`), and the line naming any format-only parameter it was given, which
 * had no effect: given, not refused, so the usual snapshot call shape still works.
 */
export function readScope(params: Record<string, unknown>): { selector?: string; frame?: string; note?: string } {
  const text = (key: string) => {
    const value = params[key];
    return (typeof value === "string" ? value.trim() : "") || undefined;
  };
  const unused = READ_FORMAT_ONLY_PARAMS.filter((key) => {
    const value = params[key];
    if (value === undefined || value === null) {
      return false;
    }
    return !((key === "snapshotFormat" && value === "ai") || (key === "refs" && value === "aria"));
  });
  return {
    selector: text("selector"),
    frame: text("frame"),
    ...(unused.length > 0
      ? { note: `read answers from the whole page in its own format; ${unused.join(", ")} had no effect.` }
      : {}),
  };
}

/**
 * A snapshot that asks a question (layer 3): the page goes to a side call and
 * the agent reads the passage that answers it, copied from the page, or that
 * nothing does.
 */
export async function executeRead(params: {
  question: string;
  targetId?: string;
  baseUrl?: string;
  profile?: string;
  proxyRequest: SnapshotPlace["proxyRequest"];
  locate: LocateContext | null;
  secretProbe?: SecretFieldProbe;
  selector?: string;
  frame?: string;
  /** A line for the agent about parameters the read did not use. */
  note?: string;
}): Promise<AgentToolResult<unknown>> {
  const { question, baseUrl, profile, proxyRequest } = params;
  const page = await deps.takeSnapshot({
    baseUrl,
    profile,
    proxyRequest,
    targetId: params.targetId,
    secretProbe: params.secretProbe,
    ...(params.selector ? { selector: params.selector } : {}),
    ...(params.frame ? { frame: params.frame } : {}),
  });
  const outcome = await deps.readPage(params.locate, { question, snapshot: page.snapshot, page: { url: page.url } });
  const text = readLines(question, outcome.found, page.url, outcome.model);
  return {
    content: [
      { type: "text", text: wrapExternalContent(text, { source: "browser", includeWarning: false }) },
      ...(params.note ? [{ type: "text" as const, text: params.note }] : []),
    ],
    details: {
      ok: outcome.found.kind === "found",
      targetId: page.targetId,
      url: page.url,
      read: {
        found: outcome.found.kind,
        route: outcome.route,
        ...(outcome.model ? { model: outcome.model } : {}),
        ...("p" in outcome.found && outcome.found.p !== undefined ? { p: outcome.found.p } : {}),
        ...(outcome.partial ? { partial: true } : {}),
      },
    },
  };
}
