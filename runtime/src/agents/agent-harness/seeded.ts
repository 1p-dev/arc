/**
 * The harness agents every instance has: `claude` on Claude Code and `codex`
 * on Codex (plan `harness-agents`, part 2). They are seeded as `ensureCoreAgents`
 * seeds the core agents, and their ids are today's harness chat keys'
 * (`agent:claude:acp:<uuid>`), so the chats people already have keep resolving
 * and are listed under them. Users make more harness agents of their own, with
 * ids of their own; these two cannot be deleted, since deleting one would put
 * its harness chats in the bin.
 *
 * Data only, so the refusals that read it (`policy/system-agents.ts`) load
 * nothing else.
 */

import type { HarnessId } from "../../canon/harnesses/index.js";

export type SeededHarnessAgent = { readonly agentId: string; readonly harness: HarnessId };

export const SEEDED_HARNESS_AGENTS: readonly SeededHarnessAgent[] = [
  { agentId: "claude", harness: "claude" },
  { agentId: "codex", harness: "codex" },
];

/** Exact, as a key spells it: these are fixed ids, not text a person typed. */
export function isSeededHarnessAgentId(agentId: string): boolean {
  return SEEDED_HARNESS_AGENTS.some((seed) => seed.agentId === agentId);
}

/**
 * Whether a harness row is one of the two seeded agents: the id AND the harness it was seeded on. An ordinary agent
 * that took a seeded id, on another harness, is not.
 */
export function isSeededHarnessRow(row: { agentId: string; harness: string }): boolean {
  return SEEDED_HARNESS_AGENTS.some((seed) => seed.agentId === row.agentId && seed.harness === row.harness);
}
