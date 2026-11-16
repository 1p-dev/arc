import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_PROFILES } from "../agent-profiles/table.js";
import type { WorkerKindId } from "../agent-profiles/worker-kinds.js";
import {
  buildForgedSkillsConfig,
  getDefaultForceLoadedSkills,
  getDefaultHintedSkills,
} from "../prompt-config/config.js";
import { type AgentTemplate, bundledTemplatesDir, loadPackFromDir } from "../template-registry.js";

/**
 * What each bundled pack seeds a forged agent's prompt-config.json with: the
 * stack of the worker kind its declared `domain` names, then the pack's own
 * skills; a sandbox pack, the public profile's skills, then its own. Words in
 * a pack's title or description no longer choose the kind (operator,
 * 2026-11-12).
 *
 * Until then they did, and most packs took a kind from their description:
 * "security" in it made the Senior Developer and the Sales Engineer
 * sysadmins, "content" made the Backend Architect a writer. A pack's domain
 * names a kind when it is the domain of a kind's job-worker skill (`code`,
 * `writing`, `creative`, `research`, `sysadmin`); the packs below are the
 * ones whose domain does, and every other one seeds a general worker's. A
 * pack that wants a kind's skills names them in its skills.yaml, or declares
 * that domain.
 */
const KIND_OF_PACK: Readonly<Record<string, WorkerKindId>> = {
  "research-analyst": "researcher",
};

const packsRoot = path.join(bundledTemplatesDir(), "packs");

async function bundledPacks(): Promise<AgentTemplate[]> {
  const packs: AgentTemplate[] = [];
  for (const entry of fs.readdirSync(packsRoot, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const pack = await loadPackFromDir(path.join(packsRoot, entry.name), entry.name);
      if (pack) {
        packs.push(pack);
      }
    }
  }
  return packs;
}

/** The skills the forge seeds an agent forged from `pack` with, from the spec agent_forge builds from it. */
function seeded(pack: AgentTemplate) {
  // Title and description go in as the forge's spec carries them, so a seed
  // that read words again would change here.
  const spec: Parameters<typeof buildForgedSkillsConfig>[0] & Record<string, unknown> = {
    agentId: pack.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    domain: pack.domain,
    title: pack.title,
    description: pack.description || pack.strengths,
    sandbox: pack.sandbox === true,
    forceLoaded: pack.skills?.forceLoaded ?? [],
    hinted: pack.skills?.hinted ?? [],
  };
  return buildForgedSkillsConfig(spec);
}

describe("every bundled pack", () => {
  it("seeds the stack of the kind its declared domain names, then its own skills, never one its words suggest", async () => {
    const packs = await bundledPacks();
    expect(packs.length).toBeGreaterThan(70);
    for (const pack of packs) {
      const own = { forceLoaded: pack.skills?.forceLoaded ?? [], hinted: pack.skills?.hinted ?? [] };
      const kind = KIND_OF_PACK[pack.id] ?? "general";
      const expected =
        pack.sandbox === true
          ? {
              forceLoaded: [...new Set([...AGENT_PROFILES.public.forceLoadedSkills, ...own.forceLoaded])],
              hinted: [...new Set(own.hinted)],
            }
          : {
              forceLoaded: [...new Set([...getDefaultForceLoadedSkills(kind), ...own.forceLoaded])],
              hinted: [...new Set([...own.hinted, ...getDefaultHintedSkills(kind)])],
            };
      expect(seeded(pack), pack.id).toEqual(expected);
    }
  });
});
