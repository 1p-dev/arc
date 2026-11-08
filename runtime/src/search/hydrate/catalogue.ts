/**
 * Merging the whole catalogue into a search's candidates, pure
 * (catalogue.runtime.ts fetches it). The strands' own skill and tool hits give
 * way to the catalogue's rows for the same names, keeping only the flag that
 * says the caller named them (`exact`), which the strands alone can set; a
 * skill or tool the strands found and the catalogue does not list (a jailed
 * agent's workspace skill, say) stays as found.
 */

import { buildCandidates, type Candidate, type CandidateRoots } from "../context-search-candidates.js";
import type { UnifiedResult } from "../context-search-shared.js";

/** Catalogue rows carry their own names and sizes; no root is involved. */
const NO_ROOTS: CandidateRoots = { foldRoots: new Map(), workspaceRoots: new Map() };

export function catalogueCandidates(rows: readonly UnifiedResult[]): Candidate[] {
  return buildCandidates(rows, NO_ROOTS).candidates;
}

/**
 * The skill a memory or file hit is the `SKILL.md` of, by its folder's name, or
 * undefined for any other hit. A Fold index of a repository returns `SKILL.md`
 * spans as notes (mai, 2026-11-07: `fold:1p runtime/assets/skill-data/email-draft/SKILL.md:1-25`
 * came back as a note, then the agent loaded the skill as well). The search
 * drops such a hit only when the agent can load that skill itself, which then
 * reaches it whole through the skill path; a skill this instance does not have
 * (another project's, one being written) stays a note.
 */
export function skillNameOfFileHit(candidate: Candidate): string | undefined {
  if (candidate.kind === "skill" || candidate.kind === "tool" || candidate.kind === "toolset") {
    return undefined;
  }
  const path = (candidate.fileKey ?? candidate.id).replace(/:\d+(?:-\d+)?$/, "");
  const match = /(?:^|[/\s])([^/\s]+)\/SKILL\.md$/.exec(path);
  return match?.[1];
}

/** The candidates less the `SKILL.md` hits of skills the agent can load itself. */
export async function dropLoadableSkillFiles(
  candidates: readonly Candidate[],
  skillLoadable: ((name: string) => Promise<boolean>) | undefined,
): Promise<Candidate[]> {
  if (!skillLoadable) {
    return [...candidates];
  }
  const keep = await Promise.all(
    candidates.map(async (candidate) => {
      const name = skillNameOfFileHit(candidate);
      return name === undefined || !(await skillLoadable(name).catch(() => false));
    }),
  );
  return candidates.filter((_, index) => keep[index]);
}

/**
 * The tools that find and load other tools and skills. The search itself is
 * how the agent reaches what they reach, so they are never a candidate, from
 * the catalogue or from a keyword strand: on mai (2026-11-07, again 2026-11-08
 * through a strand) the judge attached `tools_search` for a meme brief, and the
 * agent then searched tools by hand.
 */
const DISCOVERY_TOOLS: ReadonlySet<string> = new Set([
  "context_search",
  "tools_search",
  "tools_load",
  "skills_search",
  "skills_load",
  "sandbox_skills_load",
]);

export function isDiscoveryTool(name: string): boolean {
  return DISCOVERY_TOOLS.has(name);
}

/**
 * A channel's skill (`channel-<name>`): the runtime force-loads it on its own
 * channel (`agents/prompt/skill-injections.ts`), and it is wrong on any other,
 * so the search never brings it. Its body teaches behaviour inside one kind of
 * conversation, which a brief about a task never needs: an email draft brief
 * from the web chat is `email-send`, not `channel-email`.
 */
export function isChannelSkill(name: string): boolean {
  return name.startsWith("channel-");
}

/** Whether the search may bring this candidate at all, from the catalogue or a strand. */
export function isSearchableCandidate(candidate: { kind: string; id: string }): boolean {
  if (candidate.kind === "tool") {
    return !isDiscoveryTool(candidate.id);
  }
  if (candidate.kind === "skill") {
    return !isChannelSkill(candidate.id);
  }
  return true;
}

export function mergeCatalogue(sent: readonly Candidate[], catalogue: readonly Candidate[]): Candidate[] {
  if (catalogue.length === 0) {
    return [...sent];
  }
  const listed = new Map(catalogue.map((candidate) => [`${candidate.kind}:${candidate.id}`, candidate]));
  const kept: Candidate[] = [];
  const exact = new Map<string, Candidate["exact"]>();
  for (const candidate of sent) {
    const key = `${candidate.kind}:${candidate.id}`;
    if ((candidate.kind === "skill" || candidate.kind === "tool") && listed.has(key)) {
      if (candidate.exact) {
        exact.set(key, candidate.exact);
      }
      continue;
    }
    kept.push(candidate);
  }
  const added = catalogue.map((candidate) => {
    const flag = exact.get(`${candidate.kind}:${candidate.id}`);
    return flag ? { ...candidate, exact: flag } : candidate;
  });
  return [...kept, ...added];
}
