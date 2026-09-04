import { prettifyModelId } from "@/components/modelProviders";
import { PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";
import { splitModelRef } from "@/monitors/hooks";

/**
 * The name to show in place of "passthrough".
 *
 * Passthrough is a bare relay to the model rather than an agent with a
 * character of its own, so naming it tells the operator nothing: the model is
 * what answers. The hero greeting and the composer's placeholder both need
 * this, and they must never disagree, so the rule lives here once.
 *
 * `modelRef` should be the chat's LIVE model (ChatModelContext's
 * `effectiveModel`), not the agent record's configured one, so the label
 * follows the composer's model picker instead of sitting stale after a switch.
 * `prettifyModelId` is a pure string transform, so the friendly name costs no
 * catalogue fetch.
 *
 * Returns null for any other agent, and for passthrough before a model is
 * known -- callers fall back to the agent's own name rather than showing a
 * blank or a guess.
 */
export function passthroughModelLabel(
  agentId: string | null | undefined,
  modelRef: string | null | undefined,
): string | null {
  if (agentId !== PASSTHROUGH_AGENT_ID) return null;
  const bare = splitModelRef(modelRef)[1];
  if (!bare) return null;
  const label = prettifyModelId(bare).trim();
  return label || null;
}
