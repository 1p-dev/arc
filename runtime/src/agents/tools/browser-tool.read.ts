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
}): Promise<AgentToolResult<unknown>> {
  const { question, baseUrl, profile, proxyRequest } = params;
  const page = await deps.takeSnapshot({
    baseUrl,
    profile,
    proxyRequest,
    targetId: params.targetId,
    secretProbe: params.secretProbe,
  });
  const outcome = await deps.readPage(params.locate, { question, snapshot: page.snapshot, page: { url: page.url } });
  const text = readLines(question, outcome.found, page.url, outcome.model);
  return {
    content: [{ type: "text", text: wrapExternalContent(text, { source: "browser", includeWarning: false }) }],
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
