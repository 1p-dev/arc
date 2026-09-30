/**
 * Skill names the platform shipped once and ships under another name now.
 *
 * An agent's registration keeps the names it was created with, so a rename
 * leaves older agents declaring a name no source carries any more (#899). The
 * boot migration `2026-09-30-agent-skill-references` rewrites such a name to
 * the one here, and only where the old name no longer resolves on that
 * instance: an operator's own skill that happens to carry an old name is left
 * alone.
 *
 * Only one-to-one successors belong here. A skill that was split into several
 * (`agent-core`), folded into another skill's file (`skill-create`) or removed
 * outright (`fact-checker`) has no name to rewrite to, and stays out. The
 * retired names themselves are pruned from disk by skills-sync from the lists
 * in `runtime/scripts/build-skills-index.mjs` and `sync.ts`; this map only says
 * where each one went. `renamed-skills.test.ts` pins every successor to the
 * shipped bundle and every old name to its absence from it.
 */

/** The catalogue skill skills-sync generates into the managed tree at every boot. */
export const SKILL_CATALOGUE = "skill-catalogue";

/** The per-audience catalogues `skill-catalogue` replaced. */
export const RETIRED_SKILL_CATALOGUES: readonly string[] = ["skill-catalogue-coordinator", "skill-catalogue-worker"];

/** Skill names that are generated at boot rather than shipped in the bundle. */
export const GENERATED_SKILLS: readonly string[] = [SKILL_CATALOGUE];

/** Old name -> the name the same skill ships under now. */
export const RENAMED_SKILLS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(RETIRED_SKILL_CATALOGUES.map((name) => [name, SKILL_CATALOGUE])),
  "task-worker": "job-worker", // worker-contract consolidation, 2026-06-23
  "job-triage": "work-router", // unified work routing, 2026-04-12
  "universal-skills-manager": "skill-marketplace",
  "refactor-skill": "skill-refactor",
  "west-first-principles": "skill-first-principles",
  "sandboxed-agent": "agent-sandboxed", // 2026-08-18
  "sandbox-tune": "agent-tune-sandboxed", // 2026-08-18
  "sandboxed-agent-explain": "agent-sandboxed-explain", // 2026-08-18
  "manage-sandbox-tools": "agent-tools-sandboxed", // 2026-08-19
  "create-agent": "agent-router", // 2026-08-18
  "fold-search": "fold-api",
  "fold-manage": "fold-api",
  "nano-handoff": "nano-delegate", // 2026-06-29
  "agent-security": "nano-agent-security", // 2026-07-01
  troubleshooting: "heal-troubleshooting", // 2026-07-16
  sidecar: "gateway-hosting", // 2026-07-16
  "context-search": "search-router", // 2026-07-29
  "memory-main": "memory-system",
  "memory-project": "memory-system",
  "memory-worker": "memory-system",
  "agency-system": "easy-system",
  "trigger-setup": "trigger-debugging",
  "provider-builder": "provider-setup",
  "large-attachment": "attachment",
  "nano-main-flow": "nano-main-router", // 2026-06-22
  "nano-main-silent-reply": "nano-silent-reply", // 2026-06-23
};
