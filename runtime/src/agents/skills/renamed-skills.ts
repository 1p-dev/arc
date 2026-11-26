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
 * Only a successor that holds the old skill's part belongs here: a rename, or
 * a merge into a skill whose name now holds it (the `memory-*` trio, Arc's
 * division skills). A skill that was split into several (`agent-core`),
 * folded into another skill's file (`skill-create`) or removed outright
 * (`fact-checker`) has no name to rewrite to, and stays out. The
 * retired names themselves are pruned from disk by skills-sync from the lists
 * in `runtime/scripts/build-skills-index.mjs` and `sync.ts`; this map only says
 * where each one went. `renamed-skills.test.ts` pins every successor to the
 * shipped bundle and every old name to its absence from it.
 *
 * The boot migration runs once per installation, so a name added here later
 * reaches an installation that has run it through the readers alone:
 * `skills_load`, a pin or a `teammate` start's `skills` (`pins-loaded.ts`),
 * and the skills a session already holds (`skillNamesNow`, read by the prompt
 * each turn).
 */

import { normalizeLegacySkillId } from "../../canon/legacy-names.js";

/** The catalogue skill skills-sync generates into the managed tree at every boot. */
export const SKILL_CATALOGUE = "skill-catalogue";

/** The per-audience catalogues `skill-catalogue` replaced. */
export const RETIRED_SKILL_CATALOGUES: readonly string[] = ["skill-catalogue-coordinator", "skill-catalogue-worker"];

/** Skill names that are generated at boot rather than shipped in the bundle. */
export const GENERATED_SKILLS: readonly string[] = [SKILL_CATALOGUE];

/**
 * Old name -> the name the same skill ships under now. Each entry carries the
 * commit that renamed the skill or replaced it with its successor; a name with
 * no such commit in this repository does not belong here.
 */
export const RENAMED_SKILLS: Readonly<Record<string, string>> = {
  // a05ffad56: one generated catalogue replaced the per-audience pair.
  ...Object.fromEntries(RETIRED_SKILL_CATALOGUES.map((name) => [name, SKILL_CATALOGUE])),
  "task-worker": "job-worker", // 2b4b9a89a: consolidated into job-worker
  "job-triage": "work-router", // bf2d530d4: work-router added, replacing job-triage
  "universal-skills-manager": "skill-marketplace", // 3ef316964: skill-router consolidation
  "refactor-skill": "skill-refactor", // 3ef316964: renamed
  "sandboxed-agent": "agent-sandboxed", // 630c17954: renamed into the agent family
  "sandbox-tune": "agent-tune-sandboxed", // 630c17954: renamed
  "sandboxed-agent-explain": "agent-sandboxed-explain", // 5ce4892be: renamed
  "manage-sandbox-tools": "agent-tools-sandboxed", // b346cedc6: renamed
  "create-agent": "agent-router", // 630c17954: replaced by the agent-router family
  "fold-search": "fold-api", // 87894f52a: replaced by the fold-api router set
  "fold-manage": "fold-api", // 87894f52a: replaced by the fold-api router set
  "nano-handoff": "nano-delegate", // 3cca24e7f: handoff removed, work consolidated on delegate
  "agent-security": "nano-agent-security", // 9f05cbec9: renamed
  troubleshooting: "heal-troubleshooting", // 73c85a7f8: renamed behind the heal router
  sidecar: "gateway-hosting", // c1e2ada86: sidecar migrated into the gateway
  "context-search": "search-router", // 9d34805f6: replaced by the search router
  "memory-main": "memory-system", // 64761b0be: the memory-* trio became memory-system
  "memory-project": "memory-system", // 64761b0be
  "memory-worker": "memory-system", // 64761b0be
  "agency-system": "player-one-system", // ffa8830ce: renamed
  "trigger-setup": "provider-setup", // e421d249f: merged into provider-setup
  "provider-builder": "provider-setup", // e421d249f: merged into provider-setup
  "large-attachment": "attachment", // 78d2fb6ed: renamed
  "nano-main-flow": "nano-main-router", // b3399ee2c: renamed
  "nano-main-silent-reply": "nano-silent-reply", // 45271a70f: renamed and moved to universal
  "gmail-send": "email-send", // 643d49e3e: renamed, as it sends from any connected inbox
  "execution-shape-gate": "work-router", // fb226e0852: its whole body moved into work-router
  healthcheck: "host-hardening", // f09c00d611: renamed, as it audits and hardens the host
  "voice-setup": "voice-router", // voice-routing phase 2: the one voice skill, taught with the voice tool
  // Arc's skills redesigned (Frank, 24 Nov 2026): three roles where there were managers, planners, record keepers
  // and harnesses. Each retired name goes to the role skill that holds its part now, so a session pinned to one, a
  // start naming one and a load of one keep working: what every session shared, a harness's basics and a record
  // keeper's filing go to `arc-worker`; a manager's job, planning, the record, recovery and re-shaping to `arc-lead`.
  // They expire after two releases: remove these eight once the second release after the one that ships them is out.
  // (The 4.0.35 names, arc-overview to arc-ombudsman, had expired after 4.0.37 and went with this change.)
  "arc-common": "arc-worker",
  "arc-harness": "arc-worker",
  "arc-record-keeper": "arc-worker",
  "arc-manager": "arc-lead",
  "arc-planner": "arc-lead",
  "arc-record": "arc-lead",
  "arc-recovery": "arc-lead",
  "arc-reorg": "arc-lead",
  // Arc apps (Frank, 26 Nov 2026): the apps skill takes the name people see, `arc-apps`, so a load, a pin or a note
  // naming `ui-apps` still finds it. It expires after two releases, as the others do.
  "ui-apps": "arc-apps",
};

/**
 * The name a skill ships under now: the product's rename (canon
 * `legacy-names.ts`), then the skill's own (`RENAMED_SKILLS`). Any other name
 * comes back as it is. Callers read it only on a miss, since an operator's own
 * skill under an old name still wins.
 */
export function currentSkillName(name: string): string {
  const product = normalizeLegacySkillId(name);
  // An own key only: a name such as "constructor" is no rename.
  return (Object.hasOwn(RENAMED_SKILLS, product) ? RENAMED_SKILLS[product] : undefined) ?? product;
}

/**
 * The name that answers to `name` now: the name itself while a skill answers
 * to it (an operator's own skill under an old name wins), else the name it
 * ships under now when that one answers, else the name as it was, so a miss
 * names what was asked. Only a renamed name is looked up.
 */
export async function skillNameNow(name: string, resolves: (name: string) => Promise<boolean>): Promise<string> {
  const current = currentSkillName(name);
  if (current === name || (await resolves(name))) {
    return name;
  }
  return (await resolves(current)) ? current : name;
}

/**
 * Names as the skills that answer to them now (`skillNameNow`), each once: a
 * load naming a retired name and its successor, or a session holding both,
 * gets the successor once.
 */
export async function skillNamesNow(
  names: readonly string[],
  resolves: (name: string) => Promise<boolean>,
): Promise<string[]> {
  return [...new Set(await Promise.all(names.map((name) => skillNameNow(name, resolves))))];
}
