/**
 * What a load brings with it: the rules for following the links between
 * skills and tools (links.ts), in one pure function.
 *
 * 1. One hop, never a chain. Links fire only from what was asked for (the
 *    names in a call, or the search judge's picks). What arrived by a link
 *    brings nothing more: a skill's tools bring no guides, and a guide's own
 *    tools are not attached (its text names them).
 * 2. A skill never brings another skill. "Load these three skills" stays the
 *    skill's own instruction.
 * 3. Nothing twice: a guide the session already has in its window, one asked
 *    for in the same call, or one already chosen for another tool is skipped;
 *    a tool the session has loaded is not attached again.
 * 4. A size budget: guides go whole while they fit the call's budget, and one
 *    past the guide limit or the budget is a pointer, named with its size.
 */

import { GUIDE_CALL_BUDGET_BYTES, GUIDE_MAX_BYTES } from "./links.js";

export type GuideRef = { name: string; sizeBytes: number };

export type GuideChoice = GuideRef & { tool: string };

export type GuidePointer = GuideChoice & { reason: "too-large" | "budget" };

export type Expansion = {
  /** Tools the asked skills use, less those asked for or already loaded. */
  tools: string[];
  /** Guides to send whole, in the order their tools were asked for. */
  guides: GuideChoice[];
  /** Guides named instead of sent. */
  pointers: GuidePointer[];
};

export function expandLinks(params: {
  asked: { skills: readonly string[]; tools: readonly string[] };
  /** What the session already has: skills in its window, tools loaded. */
  have: { skills: ReadonlySet<string>; tools?: ReadonlySet<string> };
  /** The tools a skill uses; consulted for asked skills only. */
  toolsOf: (skill: string) => readonly string[];
  /** A tool's guide for this caller; consulted for asked tools only. */
  guideOf: (tool: string) => GuideRef | null | undefined;
  budgetBytes?: number;
  maxGuideBytes?: number;
}): Expansion {
  const budget = params.budgetBytes ?? GUIDE_CALL_BUDGET_BYTES;
  const maxGuide = params.maxGuideBytes ?? GUIDE_MAX_BYTES;
  const askedTools = new Set(params.asked.tools);
  const haveTools = params.have.tools ?? new Set<string>();

  const tools: string[] = [];
  for (const skill of params.asked.skills) {
    for (const tool of params.toolsOf(skill)) {
      if (!askedTools.has(tool) && !haveTools.has(tool) && !tools.includes(tool)) {
        tools.push(tool);
      }
    }
  }

  const seen = new Set<string>([...params.have.skills, ...params.asked.skills]);
  const guides: GuideChoice[] = [];
  const pointers: GuidePointer[] = [];
  let used = 0;
  for (const tool of askedTools) {
    const guide = params.guideOf(tool);
    if (!guide || seen.has(guide.name)) {
      continue;
    }
    seen.add(guide.name);
    const choice = { tool, name: guide.name, sizeBytes: guide.sizeBytes };
    if (guide.sizeBytes > maxGuide) {
      pointers.push({ ...choice, reason: "too-large" });
    } else if (used + guide.sizeBytes > budget) {
      pointers.push({ ...choice, reason: "budget" });
    } else {
      used += guide.sizeBytes;
      guides.push(choice);
    }
  }
  return { tools, guides, pointers };
}
