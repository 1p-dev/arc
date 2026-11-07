/**
 * The whole catalogue for the judge
 * (private-repo/1p/plans/hydrated-context-search/sections/02-the-budget.md, "The judge").
 *
 * The skills and tools strands of the fan-out are keyword matches on names and
 * descriptions, and a brief whose words miss them hands the judge nothing to
 * pick ("catalogues 0" on mai, 2026-11-07). The judge reads summaries anyway,
 * so for these two groups it reads every skill and every tool the agent may
 * use, each search: a few hundred short rows, split into parallel calls by
 * the judge, for a fraction of a cent. Memory and chats keep retrieval, since
 * Fold and the full-text index are the only way to narrow them.
 *
 * What the agent may use is decided here as the strands decide it: skills by
 * role, workspace, project and the prefix-held set; tools by the hard
 * exclusions and the agent's allowlist (null is unmanaged, so every tool),
 * with its MCP tools as its last run listed them (`agents/tools/policy/mcp-tools.ts`).
 */

import { resolveAgentSkillRole } from "../../agents/skills/agent-skill-role.js";
import { resolvePrefixHeldSkills } from "../../agents/skills/prefix-held.js";
import { listSearchableSkills } from "../../agents/skills/sync.js";
import { readAgentToolLoadCeiling } from "../../agents/tools/policy/mcp-tools.js";
import { toolHardExclusion } from "../../agents/tools/policy/tool-hard-exclusions.js";
import { listTools } from "../../agents/tools/registry/catalog.js";
import { agentMcpToolEntries } from "../../agents/tools/registry/mcp-catalogue.js";
import { skillSearchResult, toolSearchResult } from "../context-search-providers.js";
import type { UnifiedResult } from "../context-search-shared.js";

export type CatalogueContext = { agentId: string; workspaceDir?: string; sessionKey?: string };

/** Every skill this agent may see, as search rows. */
export async function catalogueSkills(ctx: CatalogueContext): Promise<UnifiedResult[]> {
  const role = resolveAgentSkillRole(ctx.agentId) ?? undefined;
  const held = await resolvePrefixHeldSkills(ctx.agentId, ctx.workspaceDir);
  const skills = await listSearchableSkills(
    ctx.workspaceDir,
    role,
    { sessionKey: ctx.sessionKey, workspaceDir: ctx.workspaceDir, agentId: ctx.agentId },
    held,
  );
  return skills.map(skillSearchResult);
}

/**
 * Every tool this agent may load, as search rows: the gates the attach applies,
 * applied first. The agent's MCP tools are rows beside the registry's, each
 * summary naming its server, under the same ceiling the attach reads.
 */
/**
 * The tools that find and load other tools and skills. The search itself is
 * how the agent reaches what they reach, so they are never a candidate: on mai
 * (2026-11-07) the judge attached `tools_search` for a meme brief and listed
 * `skills_load` as a pointer, and the agent then searched tools by hand nine times.
 */
const DISCOVERY_TOOLS: ReadonlySet<string> = new Set([
  "context_search",
  "tools_search",
  "tools_load",
  "skills_search",
  "skills_load",
  "sandbox_skills_load",
]);

export async function catalogueTools(ctx: CatalogueContext): Promise<UnifiedResult[]> {
  const allowlist = await readAgentToolLoadCeiling(ctx.agentId);
  return [...listTools(), ...agentMcpToolEntries(ctx.agentId)]
    .filter((tool) => !DISCOVERY_TOOLS.has(tool.name))
    .filter((tool) => !toolHardExclusion(tool.name, { agentId: ctx.agentId, isSandbox: false }))
    .filter((tool) => allowlist === null || allowlist.has(tool.name))
    .map(toolSearchResult);
}

/** How long one agent's catalogue rows are reused before they are built again. */
export const CATALOGUE_CACHE_MS = 30_000;

type CachedRows = { at: number; rows: UnifiedResult[] };
const cache = new Map<string, CachedRows>();

/**
 * Both catalogues; a failure in one leaves the other, and the strands' own
 * hits still stand. The rows are built from in-memory indexes, but the skills
 * side walks the workspace and the project scope, so one agent's rows are
 * kept for a short while: searches come in bursts within a turn, and a skill
 * installed mid-turn is found on the next burst.
 */
export async function catalogueResults(ctx: CatalogueContext, now: () => number = Date.now): Promise<UnifiedResult[]> {
  const key = `${ctx.agentId}\u0000${ctx.workspaceDir ?? ""}\u0000${ctx.sessionKey ?? ""}`;
  const cached = cache.get(key);
  if (cached && now() - cached.at < CATALOGUE_CACHE_MS) {
    return cached.rows;
  }
  const [skills, tools] = await Promise.all([
    catalogueSkills(ctx).catch(() => [] as UnifiedResult[]),
    catalogueTools(ctx).catch(() => [] as UnifiedResult[]),
  ]);
  const rows = [...skills, ...tools];
  cache.set(key, { at: now(), rows });
  return rows;
}

/** For tests: forget every agent's rows. */
export function resetCatalogueCacheForTests(): void {
  cache.clear();
}
