/**
 * The I/O half of the hydrated context_search: the session's hydration
 * record, the skill bodies, the note spans, the tool attach and the judge
 * call per group. A `*.runtime.ts` boundary, loaded with a dynamic import
 * only when a hydrated search runs (runtime/AGENTS.md, lazy loading).
 *
 * Each dep is wiring to the module that owns it: the judge
 * (`hydrate/judge.runtime`), the record (`hydrate/record.runtime`), the skill
 * body with its notes (`hydrate/skill.runtime`), the note span
 * (`hydrate/span.runtime`) and the tool attach through tools_load's gates
 * (`hydrate/attach.runtime`).
 */

import type { HydratedSearchDeps } from "./context-search-hydrated.js";
import { createRankedSearchDeps, type RankedSearchRuntimeContext } from "./context-search-ranker.runtime.js";
import { attachTools } from "./hydrate/attach.runtime.js";
import { catalogueResults } from "./hydrate/catalogue.runtime.js";
import { createHydratedJudge } from "./hydrate/judge.runtime.js";
import { readAlreadyHave, recordHydrated } from "./hydrate/record.runtime.js";
import { currentSkillDigest, loadSkillBody, skillResolves } from "./hydrate/skill.runtime.js";
import { createSpanReader } from "./hydrate/span.runtime.js";

/**
 * The calling agent and its turn, as the ranked search reads them, plus the
 * run's owner authority: `tools_load` is registered with it, and the attach
 * applies the same owner-only gate. A search registered without it attaches no
 * owner-only tool.
 */
export type HydratedSearchRuntimeContext = RankedSearchRuntimeContext & {
  senderIsOwner?: boolean;
  runId?: string;
};

export function createHydratedSearchDeps(ctx: HydratedSearchRuntimeContext): HydratedSearchDeps {
  const ranked = createRankedSearchDeps(ctx);
  // The hydrated call's own ask: framed for an agent about to work, sizes
  // stated, one Jev call a group split in parallel when it outgrows one.
  const judgeGroup = createHydratedJudge(ctx, ranked);
  return {
    ...ranked,
    judgeGroup,
    alreadyHave: () => readAlreadyHave(ctx, { currentSkillDigest: (name) => currentSkillDigest(ctx, name) }),
    recordHydrated: (additions) => recordHydrated(ctx, additions),
    loadSkill: (name) => loadSkillBody(ctx, name),
    // A note's span where it lives: on disk inside a root this chat's search
    // reaches, or through the read action's Fold client (hydrate/span.ts).
    readSpan: createSpanReader(ctx),
    attachTools: (names) => attachTools(ctx, names),
    // Null on purpose: the attach runs every gate (exclusions, allowlist,
    // owner-only) and reports each refusal with its reason, which tells the
    // agent more than a pointer saying "needs tools_load" for a tool that
    // tools_load would refuse the same way.
    attachableTools: async () => null,
    selectorName: () => undefined,
    catalogue: () => catalogueResults(ctx),
    skillLoadable: (name) => skillResolves(ctx, name),
    guides: async (tools, budgetBytes) => {
      const { deliverGuides, guidePointerLine } = await import("../agents/skills/pairings/deliver.runtime.js");
      const delivered = await deliverGuides(ctx, tools, { budgetBytes });
      return delivered ? { sent: delivered.sent, pointerLines: delivered.pointers.map(guidePointerLine) } : null;
    },
  };
}
