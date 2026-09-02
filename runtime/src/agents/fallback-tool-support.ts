import type { ModelFallbackTransition } from "./model-fallback.js";
import { supportsModelTools } from "./model-tool-support.js";

/** Anything carrying a pi `compat` bag; the runtime model and test fixtures both fit. */
type ModelToolCapability = { compat?: unknown };

/**
 * Does continuing this turn on the fallback candidate silently remove the tool
 * surface the previous candidate had?
 *
 * `compat.supportsTools: false` empties the entire per-turn tool array in
 * `runEmbeddedAttempt` (`toolsEnabled`), and nothing between the fallback chain
 * and the runner filters such a model out. The chat then stays online with a
 * complete system prompt while every previously available tool answers
 * "Tool <name> not found" -- reported as agency-agent#283, where a primary hit
 * its usage limit, the next provider rate-limited, and the surviving candidate
 * left the main agent unable to call `context_search`, `tools_load` or anything
 * else. Failing this candidate over is the recoverable outcome: the chain moves
 * on, and if nothing better exists the caller reports "All models failed"
 * instead of answering without the tools the turn needs.
 *
 * Deliberately scoped to fallback transitions. Selecting a tool-less model
 * directly is a legitimate, if degraded, choice, and a chain whose predecessor
 * was itself tool-less has no tool surface to preserve -- blocking either would
 * break working chats to fix a fallback defect.
 *
 * `resolvePreviousModel` is lazy because it only matters on the rare path where
 * a fallback candidate genuinely declares no tool support.
 */
export async function fallbackDropsToolSupport(params: {
  fallbackTransition: ModelFallbackTransition | undefined;
  disableTools: boolean | undefined;
  candidateModel: ModelToolCapability;
  resolvePreviousModel: () => Promise<ModelToolCapability | undefined>;
}): Promise<boolean> {
  if (!params.fallbackTransition || params.disableTools === true) {
    return false;
  }
  if (supportsModelTools(params.candidateModel)) {
    return false;
  }
  const previous = await params.resolvePreviousModel();
  // An unresolvable predecessor counts as tool-capable: `supportsTools` is
  // opt-out, so a model that just ran almost certainly carried tools, and a
  // clear failover beats a silently tool-less chat.
  return supportsModelTools(previous ?? {});
}

/** Operator-facing reason recorded against the skipped candidate. */
export function fallbackToolSupportErrorMessage(transition: ModelFallbackTransition): string {
  const to = [transition.toProvider.trim(), transition.toModel.trim()].filter(Boolean).join("/");
  const from = [transition.fromProvider.trim(), transition.fromModel.trim()]
    .filter(Boolean)
    .join("/");
  return (
    `Fallback candidate ${to} cannot use tools, and ${from} could. ` +
    `Continuing here would leave this chat without any of its tools.`
  );
}
