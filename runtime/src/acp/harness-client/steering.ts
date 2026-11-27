/**
 * Steering a harness's running turn: a message added to the turn as it runs, without cancelling it.
 *
 * ACP v1 has no standard way to add input to a running turn (a second `session/prompt` queues behind it, and
 * `session/cancel` ends it). Claude Code's adapter (claude-agent-acp) and Codex's (codex-acp) both serve the same
 * pre-standard extension request, `_session/steering`, advertised as `_meta.steering.supported` on the `initialize`
 * answer; ACP's own proposal for it is agent-client-protocol PR #1261 (`delivery: "steer"`). The message reaches the
 * model at its next safe point: Claude Code reads it once the running tool calls finish (or moves a running tool to the
 * background), Codex adds it to the turn's pending input (`turn/steer`).
 *
 * Arc asks with `idleBehavior: "promptRequired"`, so an adapter whose turn has just ended takes nothing and answers
 * `promptRequired`: the message then goes as an ordinary prompt, whose turn Arc owns and writes. Without it the adapter
 * would start a turn of its own that Arc did not prompt.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import type { AcpSteerOutcome } from "../runtime/types.js";

export const HARNESS_STEER_METHOD = "_session/steering";

/** Whether the harness definition declares mid-turn steering via a second `session/prompt` request. */
export function usesSessionPromptSteering(definition: Pick<HarnessDefinition, "acp">): boolean {
  return definition.acp.steering?.via === "session-prompt";
}

/** Whether the adapter's `initialize` answer offers steering (`_meta.steering.supported`). */
export function adapterOffersSteering(initialize: Record<string, unknown>): boolean {
  const meta = initialize._meta;
  if (typeof meta !== "object" || meta === null) {
    return false;
  }
  const steering = (meta as Record<string, unknown>).steering;
  return typeof steering === "object" && steering !== null && (steering as Record<string, unknown>).supported === true;
}

/** Whether a live harness session can steer a message into a running turn (declared mode or `_meta.steering.supported`). */
export function harnessOffersSteering(
  definition: Pick<HarnessDefinition, "acp">,
  initialize: Record<string, unknown>,
): boolean {
  return usesSessionPromptSteering(definition) || adapterOffersSteering(initialize);
}

/** The request's parameters, the session id aside (the live session adds it). */
export function steerRequestParams(text: string): Record<string, unknown> {
  return {
    prompt: [{ type: "text", text }],
    _meta: { steering: { idleBehavior: "promptRequired" } },
  };
}

/**
 * The adapter's answer as an outcome. `startedNewTurn` is an adapter that ignored the opt-in and started a turn on the
 * message itself: the message was delivered, so it counts as taken and is never sent twice.
 */
export function readSteerOutcome(answer: unknown): AcpSteerOutcome {
  const outcome =
    typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>).outcome : undefined;
  if (outcome === "injected" || outcome === "startedNewTurn") {
    return "injected";
  }
  if (outcome === "promptRequired") {
    return "no-turn";
  }
  return "failed";
}
