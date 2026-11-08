/**
 * Sending the guides a tool load brings (expand.ts decides which): each body
 * through the one skill loader the search inlines with (`loadSkillBody`),
 * recorded in the session's hydration record so no other path sends it again
 * in this window, and rendered as a block the load's result carries.
 *
 * Cheap when there is nothing to send: the guides are map reads on the skill
 * catalogue, and the session store is read only when a tool has a guide.
 *
 * A `*.runtime.ts` boundary, imported dynamically by the loaders.
 */

import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { readAlreadyHave, recordHydrated } from "../../../search/hydrate/record.runtime.js";
import { loadSkillBody, type SkillContext } from "../../../search/hydrate/skill.runtime.js";
import { catalogGuideFor } from "../catalog/wiring.js";
import { projectSkillScope } from "../project-skill-scope.js";
import { expandLinks, type GuideChoice, type GuidePointer, type GuideRef } from "./expand.js";

const log = createSubsystemLogger("skills");

export type SentGuide = GuideChoice & { body: string };

export type DeliveredGuides = {
  /** The block a load's result carries: guides whole, then pointers. */
  text: string;
  /** Each guide sent, with its body, for a caller that renders its own (the search). */
  sent: SentGuide[];
  pointers: GuidePointer[];
};

function kB(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1000))} kB`;
}

export function guidePointerLine(pointer: GuidePointer): string {
  const why = pointer.reason === "too-large" ? "too long to send with the tool" : "not sent, to keep this result short";
  return `- ${pointer.tool}: its guide is the ${pointer.name} skill (${kB(pointer.sizeBytes)}), ${why}. Load it with skills_load before relying on the tool.`;
}

/**
 * The guides for the tools a call asked for, sent once per window. Null when
 * none applies, so the caller's result stays as it was. Never throws: a guide
 * that cannot be sent costs the agent a `skills_load`, never the tool load.
 */
export async function deliverGuides(
  ctx: SkillContext,
  askedTools: readonly string[],
  options: { budgetBytes?: number } = {},
): Promise<DeliveredGuides | null> {
  if (!ctx.sessionKey || askedTools.length === 0) {
    return null;
  }
  try {
    const scope = { agentId: ctx.agentId, projectIds: projectSkillScope({ ...ctx, sessionKey: ctx.sessionKey }).ids };
    const found = new Map<string, GuideRef>();
    for (const tool of askedTools) {
      const guide = await catalogGuideFor(tool, scope);
      if (guide) {
        found.set(tool, guide);
      }
    }
    if (found.size === 0) {
      return null;
    }
    const have = await readAlreadyHave({ agentId: ctx.agentId, sessionKey: ctx.sessionKey });
    const plan = expandLinks({
      asked: { skills: [], tools: askedTools },
      have: { skills: have.skills },
      toolsOf: () => [],
      guideOf: (tool) => found.get(tool),
      ...(options.budgetBytes !== undefined ? { budgetBytes: options.budgetBytes } : {}),
    });
    const sections: string[] = [];
    const sent: SentGuide[] = [];
    const recorded: Record<string, string> = {};
    for (const guide of plan.guides) {
      const loaded = await loadSkillBody(ctx, guide.name);
      if (!loaded) {
        continue;
      }
      sections.push(`## Guide for ${guide.tool}: the ${guide.name} skill\n\n${loaded.body}`);
      sent.push({ ...guide, body: loaded.body });
      recorded[guide.name] = loaded.digest;
    }
    if (sent.length > 0) {
      await recordHydrated({ agentId: ctx.agentId, sessionKey: ctx.sessionKey }, { skills: recorded });
    }
    if (plan.pointers.length > 0) {
      sections.push(`## Guides not sent\n\n${plan.pointers.map(guidePointerLine).join("\n")}`);
    }
    if (sections.length === 0) {
      return null;
    }
    return { text: sections.join("\n\n---\n\n"), sent, pointers: plan.pointers };
  } catch (error) {
    log.warn("tool guides not sent", {
      agentId: ctx.agentId,
      sessionKey: ctx.sessionKey,
      tools: askedTools.join(","),
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
