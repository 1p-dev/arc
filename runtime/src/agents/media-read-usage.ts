import { type Api, type AssistantMessage, calculateCost, type Model } from "@earendil-works/pi-ai";
import type { ImageDescriptionCall } from "../media-understanding/types.js";
import { applyAccountPlanCost } from "./account-plan-cost.js";
import { reportSystemUsage } from "./usage-sink.js";
import { hasNonzeroUsage, makeZeroUsageSnapshot, type NormalizedUsage, normalizeUsage } from "./usage.js";

/**
 * Usage of a model call that reads an image or a PDF. Its reply goes into a tool result or a message's text, never into
 * a transcript message of its own, so it is reported here, as compaction's is (`usage-sink.ts`).
 */

/** Named as the operator reads it on the Usage page, in the words of the kind's own list. */
type MediaReadPurpose = "describing images" | "reading PDFs";

type MediaRead = {
  purpose: MediaReadPurpose;
  model: Model<Api>;
  /** The account that served the call: one on a plan is priced at zero, as its chat turns are. */
  profileId?: string;
  agentDir?: string;
  sessionKey?: string;
};

/** What the call cost: nothing on a plan, and nothing known for a model without a price. */
function costOf(read: MediaRead, usage: NormalizedUsage): number {
  if (!read.model.cost) {
    return 0;
  }
  const priced = applyAccountPlanCost(
    read.model,
    { profileId: read.profileId },
    read.agentDir ? { agentDir: read.agentDir } : {},
  );
  return calculateCost(priced, {
    ...makeZeroUsageSnapshot(),
    input: usage.input ?? 0,
    output: usage.output ?? 0,
    cacheRead: usage.cacheRead ?? 0,
    cacheWrite: usage.cacheWrite ?? 0,
    ...(usage.cacheWrite1h === undefined ? {} : { cacheWrite1h: usage.cacheWrite1h }),
  }).total;
}

/** Best-effort: a fault in the accounting never fails the read. */
export function reportMediaReadUsage(read: MediaRead, usage: NormalizedUsage | undefined): void {
  if (!hasNonzeroUsage(usage)) {
    return;
  }
  try {
    reportSystemUsage({
      purpose: read.purpose,
      model: read.model.id,
      inputTokens: usage.input ?? 0, // secret-scan-ok: token count
      outputTokens: usage.output ?? 0, // secret-scan-ok: token count
      cacheReadTokens: usage.cacheRead ?? 0, // secret-scan-ok: token count
      cacheWriteTokens: usage.cacheWrite ?? 0, // secret-scan-ok: token count
      costUsd: costOf(read, usage),
      ...(read.sessionKey ? { sessionKey: read.sessionKey } : {}),
      ...(read.profileId ? { accountProfileId: read.profileId } : {}),
    });
  } catch {
    // Swallowed on purpose: see above.
  }
}

/** The same for a call answered with a message. A failed or stopped call counts as no spend, as everywhere in usage. */
export function reportMediaReadMessage(read: MediaRead, message: AssistantMessage): void {
  if (message.stopReason !== "error" && message.stopReason !== "aborted") {
    reportMediaReadUsage(read, normalizeUsage(message.usage));
  }
}

/** What a caller hands in to have its image calls counted (`ImageDescriptionRequest.onFinishedCall`). */
export function imageCallReporter(made: {
  agentDir?: string;
  sessionKey?: string;
}): (call: ImageDescriptionCall) => void {
  return ({ message, ...served }) =>
    reportMediaReadMessage({ purpose: "describing images", ...made, ...served }, message);
}
