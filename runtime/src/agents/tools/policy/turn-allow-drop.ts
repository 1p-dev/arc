import { isOwnerOnlyToolName } from "./owner-only.js";

/**
 * The line the per-turn allow filter emits for names it could not dispatch.
 *
 * The filter (attempt.ts) walks the decided allow list -- which is exactly
 * `resolveTurnAllowList`'s force-loaded set, the same set `[tools-visibility]
 * force=N` counts -- against the tool set the attempt actually built. A name in
 * the list with no tool behind it would answer "Tool not found" if the model
 * called it, so the divergence is reported rather than dropped silently.
 *
 * The reason has to name the real one. When the attempt built NO tools at all,
 * every name in the list is dropped by construction, and saying "not in the
 * live tool set: unregistered, sandbox-stripped, or policy-clamped" -- or, when
 * an owner-only name happens to sit in the list, "owner-only, stripped for
 * non-owner sender" -- describes a registry fault that is not there. Both
 * readings were taken from ai.host.example.com's 0.3.193 shakedown capture and cost two
 * lanes a day between them.
 */
export type TurnAllowDropLog = {
  /** Debug when the empty tool set is by construction; warn for a real divergence. */
  level: "warn" | "debug";
  message: string;
};

export function buildTurnAllowDropLog(params: {
  /** Allow-list names with no tool behind them, in allow-list order. */
  dropped: readonly string[];
  senderIsOwner: boolean | undefined;
  /** False when the attempt built no tools: a tool-free typed turn, or a model with no tool support. */
  toolsEnabled: boolean;
  agentId: string;
  sessionKey: string | undefined;
}): TurnAllowDropLog | null {
  if (params.dropped.length === 0) {
    return null;
  }
  // First, because it subsumes the other two: with no tools built, EVERY name in
  // the allow list drops, owner-only ones included, and neither of the reasons
  // below is true of any of them. Debug, because on a tool-free turn this is the
  // expected outcome, not a divergence -- and it fires on a per-turn hot path.
  if (!params.toolsEnabled) {
    return {
      level: "debug",
      message: buildMessage(
        params,
        " (tools are disabled for this run: a tool-free typed turn, or a model with no tool support)",
      ),
    };
  }
  const ownerOnly = params.dropped.filter((name) => params.senderIsOwner !== true && isOwnerOnlyToolName(name));
  const reason = ownerOnly.length
    ? ` (owner-only, stripped for non-owner sender: ${ownerOnly.join(", ")})`
    : " (not in the live tool set: unregistered, sandbox-stripped, or policy-clamped)";
  return { level: "warn", message: buildMessage(params, reason) };
}

function buildMessage(
  params: {
    dropped: readonly string[];
    agentId: string;
    sessionKey: string | undefined;
  },
  reason: string,
): string {
  return (
    `tiered-tools-visibility: ${params.dropped.length} loaded/role tool(s) requested but NOT dispatchable this run` +
    `${reason} -> [${params.dropped.join(", ")}]. They will return "Tool not found" if called. ` +
    `agent=${params.agentId} session=${params.sessionKey}`
  );
}
