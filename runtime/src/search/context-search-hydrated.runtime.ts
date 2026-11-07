/**
 * The I/O half of the hydrated context_search: the session's hydration
 * record, the skill bodies, the note spans, the tool attach and the judge
 * call per group. A `*.runtime.ts` boundary, loaded with a dynamic import
 * only when a hydrated search runs (runtime/AGENTS.md, lazy loading).
 *
 * Spine version: each dep is the simplest honest implementation. The judge
 * lane gives `judgeGroup` its own ask per group; the selector lane fills
 * `readSpan`; the attach lane routes `attachTools` through tools_load's gates.
 */

import crypto from "node:crypto";
import { stripFrontmatter } from "../agents/prompt/file-blocks.js";
import { resolveSkillWithContext } from "../agents/skills/resolution.js";
import { readAgentToolAllowlistSync } from "../agents/tools/policy/allowlist.js";
import { loadTools } from "../agents/tools/policy/session-loaded-tools.js";
import { getTool } from "../agents/tools/registry/catalog.js";
import { SessionStore } from "../config/sessions.js";
import { resolveDefaultSessionStorePath } from "../config/sessions/paths.js";
import type { HydratedSearchDeps, LoadedSkillBody } from "./context-search-hydrated.js";
import { createRankedSearchDeps, type RankedSearchRuntimeContext } from "./context-search-ranker.runtime.js";
import type { JudgeGroup } from "./hydrate/groups.js";
import { EMPTY_ALREADY_HAVE } from "./hydrate/plan.js";
import { alreadyHaveFrom, mergeHydratedRecord, type HydratedAdditions } from "./hydrate/record.js";

function digestOf(text: string): string {
  return crypto.createHash("sha1").update(text).digest("hex").slice(0, 16);
}

function compactionCountOf(ctx: RankedSearchRuntimeContext): number {
  if (!ctx.sessionKey) {
    return 0;
  }
  try {
    const entry = SessionStore.get(resolveDefaultSessionStorePath(ctx.agentId), ctx.sessionKey);
    return entry?.compactionCount ?? 0;
  } catch {
    return 0;
  }
}

async function alreadyHave(ctx: RankedSearchRuntimeContext) {
  if (!ctx.sessionKey) {
    return EMPTY_ALREADY_HAVE;
  }
  try {
    const entry = SessionStore.get(resolveDefaultSessionStorePath(ctx.agentId), ctx.sessionKey);
    return alreadyHaveFrom(entry, entry?.compactionCount ?? 0);
  } catch {
    return EMPTY_ALREADY_HAVE;
  }
}

async function recordHydrated(ctx: RankedSearchRuntimeContext, additions: HydratedAdditions): Promise<void> {
  if (!ctx.sessionKey) {
    return;
  }
  await SessionStore.update(resolveDefaultSessionStorePath(ctx.agentId), ctx.sessionKey, async (existing) => ({
    hydrated: mergeHydratedRecord(existing.hydrated, existing.compactionCount ?? 0, additions),
    updatedAt: Date.now(),
  }));
}

/**
 * The skill as the result inlines it: its source line, then the body without
 * frontmatter. The notes skills_load attaches are the attach lane's.
 */
async function loadSkill(ctx: RankedSearchRuntimeContext, name: string): Promise<LoadedSkillBody | null> {
  const hit = await resolveSkillWithContext(name, {
    sessionKey: ctx.sessionKey ?? "",
    workspaceDir: ctx.workspaceDir,
    agentId: ctx.agentId,
  });
  if (!hit) {
    return null;
  }
  const body = `Source: ${hit.source} (\`${hit.skillFile}\`)\n\n${stripFrontmatter(hit.content)}`;
  return { body, digest: digestOf(hit.content) };
}

async function attachTools(ctx: RankedSearchRuntimeContext, names: readonly string[]) {
  const attached: Array<{ name: string; description: string }> = [];
  const refused: Array<{ name: string; reason: string }> = [];
  if (!ctx.sessionKey) {
    return { attached, refused: names.map((name) => ({ name, reason: "no session to attach to" })) };
  }
  const allowlist = readAgentToolAllowlistSync(ctx.agentId);
  const permitted: string[] = [];
  for (const name of names) {
    const entry = getTool(name);
    if (!entry) {
      refused.push({ name, reason: "not in the tool catalogue" });
    } else if (allowlist && !allowlist.has(name)) {
      refused.push({ name, reason: "not in this agent's allowlist" });
    } else {
      permitted.push(name);
    }
  }
  const result = await loadTools(ctx.agentId, ctx.sessionKey, permitted);
  for (const name of [...result.added, ...result.alreadyPresent]) {
    attached.push({ name, description: getTool(name)?.description ?? "" });
  }
  return { attached, refused };
}

export function createHydratedSearchDeps(ctx: RankedSearchRuntimeContext): HydratedSearchDeps {
  const ranked = createRankedSearchDeps(ctx);
  const judgeGroup: JudgeGroup = async (_group, brief, keyed) => {
    const choice = ranked.chooseRanker();
    if (!choice) {
      return { ok: false, reason: ranked.noRankerReason?.() ?? "no ranker", latencyMs: 0 };
    }
    return ranked.runRanker(choice, brief, keyed);
  };
  return {
    ...ranked,
    judgeGroup,
    alreadyHave: () => alreadyHave(ctx),
    recordHydrated: (additions) => recordHydrated(ctx, additions),
    loadSkill: (name) => loadSkill(ctx, name),
    // The selector lane reads a note's span where it lives (local path or the
    // Fold read action); until then a note is a pointer with Fold's summary.
    readSpan: async () => null,
    attachTools: (names) => attachTools(ctx, names),
    attachableTools: async () => readAgentToolAllowlistSync(ctx.agentId),
    selectorName: () => undefined,
  };
}

export { compactionCountOf };
