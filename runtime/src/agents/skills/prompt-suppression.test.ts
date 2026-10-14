import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { formatCliCommand } from "../../cli/command-format.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { cliCommandPattern } from "../../test-utils/cli-command-pattern.js";
import { withEnv } from "../../test-utils/env.js";
import { createFixtureSuite } from "../../test-utils/fixture-suite.js";
import { writeSkill } from "../skills.e2e-test-helpers.js";
import { buildWorkspaceSkillSnapshot, resolveSkillsPromptForRun, type SkillEligibilityContext } from "../skills.js";

/**
 * #660. `skills.limits.maxSkillsInPrompt: 0` is the normal fleet tenant state --
 * skills-sync writes it on every boot so the tiered injection owns the catalogue
 * -- and the native renderer read it as an overflow, so every agent's prompt on
 * every such tenant carried "⚠️ Skills truncated: included 0 of N. Run
 * `1p skills check` to audit.": a deliberate configuration presented to
 * the model as a fault, with a remedial CLI instruction attached.
 *
 * The pins below are the suppression cases; each one fails at the broken head
 * with that live string. The controls are the overflow cases: a POSITIVE limit
 * that a catalogue genuinely exceeds must still warn, with truthful counts,
 * including when the truthful count is "0 of 10". They pass with the fix
 * reverted, which is what makes them controls.
 */

const fixtureSuite = createFixtureSuite("player-one-skills-prompt-suppression-");
const SKILL_COUNT = 10;
let catalogueTemplateDir = "";

const REMOTE_ELIGIBILITY: SkillEligibilityContext["remote"] = {
  platforms: ["darwin"],
  hasBin: () => true,
  hasAnyBin: () => true,
  note: "Remote macOS node available. Run macOS-only skills via nodes.run on that node.",
};

beforeAll(async () => {
  await fixtureSuite.setup();
  catalogueTemplateDir = await fixtureSuite.createCaseDir("template-catalogue");
  for (let index = 0; index < SKILL_COUNT; index += 1) {
    const name = `skill-${String(index).padStart(2, "0")}`;
    await writeSkill({
      dir: path.join(catalogueTemplateDir, "skills", name),
      name,
      description: `Description for ${name}`,
    });
  }
});

afterAll(async () => {
  await fixtureSuite.cleanup();
});

async function workspaceWithCatalogue(prefix: string): Promise<string> {
  const workspaceDir = await fixtureSuite.createCaseDir(prefix);
  await fs.cp(catalogueTemplateDir, workspaceDir, { recursive: true });
  return workspaceDir;
}

function configWithLimits(limits?: Record<string, number>): PlayerOneConfig | undefined {
  return limits === undefined ? undefined : ({ skills: { limits } } as PlayerOneConfig);
}

/**
 * The wiring the fleet actually runs: `session-updates` builds the snapshot from
 * the real workspace, and `attempt`/`compact` read the served block back out of
 * it through `resolveSkillsPromptForRun`. Nothing between them is doubled, so a
 * pin here is a pin on the served bytes rather than on the formatter.
 */
function servedSkillsPrompt(params: {
  workspaceDir: string;
  config?: PlayerOneConfig;
  remote?: SkillEligibilityContext["remote"];
}): { prompt: string; snapshot: ReturnType<typeof buildWorkspaceSkillSnapshot> } {
  const snapshot = withEnv({ HOME: params.workspaceDir, PATH: "" }, () =>
    buildWorkspaceSkillSnapshot(params.workspaceDir, {
      ...(params.config === undefined ? {} : { config: params.config }),
      managedSkillsDir: path.join(params.workspaceDir, ".managed"),
      bundledSkillsDir: path.join(params.workspaceDir, ".bundled"),
      ...(params.remote === undefined ? {} : { eligibility: { remote: params.remote } }),
    }),
  );
  const prompt = withEnv({ HOME: params.workspaceDir, PATH: "" }, () =>
    resolveSkillsPromptForRun({
      skillsSnapshot: snapshot,
      ...(params.config === undefined ? {} : { config: params.config }),
      workspaceDir: params.workspaceDir,
    }),
  );
  return { prompt, snapshot };
}

describe("configured skills suppression renders silently (#660)", () => {
  it("PIN: maxSkillsInPrompt 0 serves no skills block, no warning, no remedy", async () => {
    const workspaceDir = await workspaceWithCatalogue("suppressed-count");
    const config = configWithLimits({ maxSkillsInPrompt: 0 });

    const { prompt, snapshot } = servedSkillsPrompt({ workspaceDir, config });

    expect(snapshot.prompt).toBe("");
    expect(prompt).toBe("");
    // The exact artefact reported live on tenant-1a2b3c4e 0.3.178.
    expect(prompt).not.toContain("Skills truncated");
    expect(prompt).not.toMatch(cliCommandPattern("skills check"));
    expect(prompt).not.toContain("<available_skills>");
    // Control that the fixture is not simply empty: the catalogue WAS resolved,
    // so the suppression is of the prompt block alone and skills_load, the
    // env-override pass and the snapshot's consumers still see all ten.
    expect(snapshot.resolvedSkills).toHaveLength(SKILL_COUNT);
    expect(snapshot.skills).toHaveLength(SKILL_COUNT);
  });

  it("PIN: a negative count limit suppresses rather than reporting an overflow", async () => {
    const workspaceDir = await workspaceWithCatalogue("suppressed-negative");
    const config = configWithLimits({ maxSkillsInPrompt: -1 });

    const { prompt, snapshot } = servedSkillsPrompt({ workspaceDir, config });

    expect(prompt).toBe("");
    expect(snapshot.resolvedSkills).toHaveLength(SKILL_COUNT);
  });

  it("PIN: maxSkillsPromptChars 0 is the same configured zero and is equally silent", async () => {
    const workspaceDir = await workspaceWithCatalogue("suppressed-chars");
    const config = configWithLimits({ maxSkillsPromptChars: 0 });

    const { prompt, snapshot } = servedSkillsPrompt({ workspaceDir, config });

    expect(prompt).toBe("");
    expect(prompt).not.toContain("Skills truncated");
    expect(snapshot.resolvedSkills).toHaveLength(SKILL_COUNT);
  });

  it("PIN: suppression drops the remote-node remedy along with the catalogue", async () => {
    const workspaceDir = await workspaceWithCatalogue("suppressed-remote");

    const suppressed = servedSkillsPrompt({
      workspaceDir,
      config: configWithLimits({ maxSkillsInPrompt: 0 }),
      remote: REMOTE_ELIGIBILITY,
    });
    // CONTROL on the same fixture and the same eligibility: with the catalogue
    // rendered, the note is rendered. Without this the assertion above could
    // pass against an eligibility context that never produced a note at all.
    const rendered = servedSkillsPrompt({ workspaceDir, remote: REMOTE_ELIGIBILITY });

    expect(suppressed.prompt).toBe("");
    expect(suppressed.prompt).not.toContain("Remote macOS node available");
    expect(rendered.prompt).toContain("Remote macOS node available");
  });
});

describe("genuine budget overflow still warns truthfully (#660 controls)", () => {
  it("CONTROL: a positive count limit the catalogue exceeds warns with truthful counts", async () => {
    const workspaceDir = await workspaceWithCatalogue("overflow-count");
    const config = configWithLimits({ maxSkillsInPrompt: 3 });

    const { prompt } = servedSkillsPrompt({ workspaceDir, config });

    expect(prompt).toContain(
      `⚠️ Skills truncated: included 3 of ${SKILL_COUNT}. Run \`${formatCliCommand("1p skills check")}\` to audit.`,
    );
    expect(prompt).toContain("<available_skills>");
    expect(prompt).toContain("skill-00");
    expect(prompt).not.toContain("skill-09");
  });

  it("CONTROL: a positive char budget too small for even one skill still reports 0 of N", async () => {
    const workspaceDir = await workspaceWithCatalogue("overflow-chars");
    // Positive, so this is a real overflow: the operator asked for a block and
    // the catalogue did not fit. "included 0 of 10" is the TRUE answer here and
    // must survive the fix -- it is the case a blanket silence would swallow.
    const config = configWithLimits({ maxSkillsPromptChars: 400 });

    const { prompt } = servedSkillsPrompt({ workspaceDir, config });

    expect(prompt).toContain(`included 0 of ${SKILL_COUNT}`);
    expect(prompt).toMatch(cliCommandPattern("skills check"));
  });

  it("CONTROL: no configured limit renders the whole catalogue with no warning", async () => {
    const workspaceDir = await workspaceWithCatalogue("unconfigured");

    const { prompt, snapshot } = servedSkillsPrompt({ workspaceDir });

    expect(prompt).toContain("<available_skills>");
    expect(prompt).toContain("skill-00");
    expect(prompt).toContain("skill-09");
    expect(prompt).not.toContain("⚠️");
    expect(snapshot.resolvedSkills).toHaveLength(SKILL_COUNT);
  });
});
