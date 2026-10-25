/**
 * An operator package's host rules in the system prompt's force-loaded
 * skills, from the effective list through the real resolver to the cache
 * split: a replacement `nano-guard` takes the bundled one's slot and an
 * addition joins the shared prefix, byte-identical for every ordinary role,
 * and both reach a sandboxed agent (whose force-load resolution is not jailed).
 *
 * The bundled skills sit where the boot sync puts them, under the config
 * home's skill-data; a custom copy of `nano-guard` sits above them, as a
 * tenant could put one there.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../skills/catalog/wiring.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  catalogResolve: async () => null,
  catalogWorkspaceSkillFileByDir: async () => null,
}));
vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSessionProjectId: () => undefined,
}));
vi.mock("../skills/agent-skill-role.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveAgentSkillRole: () => null,
}));
vi.mock("../../sessions/session-skill-state.js", () => ({ getLoadedSkills: () => [] }));

const { playerOneConfigHomePath, resolvePlayerOneCustomSkillsDir } = await import("../../canon/paths.js");
const { FIXTURE_ADDED_SKILL, FIXTURE_HOSTING_RULES, FIXTURE_STRICT_GUARD, writeHostRulesPackage } =
  await import("../../plugins/operator-extensions/package.test-fixtures.js");
const { setOperatorExtensionsForTest } = await import("../../plugins/operator-extensions/state.js");
const { getDefaultConfig, getEffectiveSkillsConfig } = await import("../prompt-config/config.js");
const { resolveSkillVisibilityFromInputs } = await import("../skills/visibility.js");
const { buildCacheOrderedSkillSections } = await import("./skills-sections.js");

let base: string;
let workspaceDir: string;
let previousHome: string | undefined;

function placeSkill(dir: string, name: string, body: string): void {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\n---\n\n${body}\n`);
}

/** Every name an agent force-loads, as the boot sync would have placed it, the guard gentle. */
function placeBundledCopies(names: readonly string[]): void {
  for (const name of names) {
    if (name === FIXTURE_ADDED_SKILL) {
      continue;
    }
    placeSkill(playerOneConfigHomePath("skill-data"), name, name === "nano-guard" ? "GENTLE GUARD" : `# ${name}`);
  }
}

async function sectionsFor(agentId: string, isSandbox: boolean) {
  const config = getDefaultConfig(isSandbox ? "sandbox" : agentId === "main" ? "main" : "worker");
  const effective = getEffectiveSkillsConfig(
    { ...config, skills: { forceLoaded: [], hinted: [] } },
    agentId,
    isSandbox,
  );
  placeBundledCopies(effective.forceLoaded);
  const visibility = await resolveSkillVisibilityFromInputs(
    {
      effective: { forceLoaded: effective.forceLoaded, hinted: [] },
      isSandbox,
      modeForced: [],
      searchIndex: [],
      discoverWorkspaceSkills: async () => [],
      discoverProjectSkills: async () => [],
    },
    agentId,
    `agent:${agentId}:main`,
    workspaceDir,
  );
  return buildCacheOrderedSkillSections(visibility, workspaceDir);
}

const headers = (text: string) => text.match(/^## [^\n]+$/gm) ?? [];

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "operator-host-rules-"));
  workspaceDir = path.join(base, "workspace");
  previousHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = path.join(base, "home");
  placeSkill(resolvePlayerOneCustomSkillsDir(), "nano-guard", "CUSTOM GUARD");
  setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
});

afterEach(() => {
  setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
  if (previousHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = previousHome;
  }
  fs.rmSync(base, { recursive: true, force: true });
});

describe("an operator package's host rules in the system prompt", () => {
  it("replace the guard in its slot and append the addition, one shared prefix for main and a worker", async () => {
    const withoutPackage = await sectionsFor("coder", false);
    setOperatorExtensionsForTest({ dirs: [base], packages: [writeHostRulesPackage(base)], refused: [] });

    const main = await sectionsFor("main", false);
    const worker = await sectionsFor("coder", false);

    expect(worker.shared).toBe(main.shared);
    expect(headers(main.shared)).toEqual([...headers(withoutPackage.shared), `## ${FIXTURE_ADDED_SKILL}/SKILL.md`]);
    expect(main.shared).toContain(`## nano-guard/SKILL.md\n\n${FIXTURE_STRICT_GUARD}\n\n---`);
    expect(main.shared.endsWith(`## ${FIXTURE_ADDED_SKILL}/SKILL.md\n\n${FIXTURE_HOSTING_RULES}`)).toBe(true);
    expect(main.shared).not.toContain("CUSTOM GUARD");
    expect(main.shared).not.toContain("GENTLE GUARD");
    expect(main.shared).not.toContain(base);
    expect(main.roleSpecific).not.toContain(FIXTURE_ADDED_SKILL);
  });

  it("reach a sandboxed agent's shared run, after its nano skills and ahead of the sandbox kernel", async () => {
    setOperatorExtensionsForTest({ dirs: [base], packages: [writeHostRulesPackage(base)], refused: [] });
    const effective = getEffectiveSkillsConfig(getDefaultConfig("sandbox"), "jailed", true).forceLoaded;

    const sandboxed = await sectionsFor("jailed", true);

    // The nano skills lead in list order, the package's addition last among them.
    const nanoNames = effective.filter((name) => name.startsWith("nano-"));
    expect(nanoNames.at(-1)).toBe(FIXTURE_ADDED_SKILL);
    expect(headers(sandboxed.shared)).toEqual(nanoNames.map((name) => `## ${name}/SKILL.md`));
    expect(sandboxed.shared).toContain(`## nano-guard/SKILL.md\n\n${FIXTURE_STRICT_GUARD}`);
    expect(sandboxed.shared).not.toContain("CUSTOM GUARD");
    expect(headers(sandboxed.roleSpecific)[0]).toBe("## sandbox-agent-core/SKILL.md");
  });

  it("leave a self-hosted install's prompt to the resolver's own order", async () => {
    const worker = await sectionsFor("coder", false);

    expect(worker.shared).not.toContain(FIXTURE_ADDED_SKILL);
    expect(worker.shared).toContain("## nano-guard/SKILL.md\n\nCUSTOM GUARD");
  });
});
