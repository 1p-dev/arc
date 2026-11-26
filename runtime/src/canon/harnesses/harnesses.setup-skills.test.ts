// Each harness's setup skill tells an agent how to install it, in words a shell runs. The package and binary are the
// canon's (`index.ts`); this fails when a skill names another, so an install line never drifts from what the runtime
// checks for (`harness_setup`) and starts (`acp.command`).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HARNESS_IDS, HARNESSES } from "./index.js";

const skills = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "assets", "skills");

const NPM_HARNESSES = HARNESS_IDS.filter((id) => HARNESSES[id].install.npmPackage);

describe.each(NPM_HARNESSES.map((id) => [id, HARNESSES[id]] as const))("%s's setup skill", (_id, harness) => {
  const text = fs.readFileSync(path.join(skills, harness.setupSkill, "SKILL.md"), "utf8");
  const { npmPackage, binary } = harness.install;

  it("installs the canon's package only when its binary is missing, and checks its version", () => {
    expect(text).toContain(`command -v ${binary} || npm i -g ${npmPackage}`);
    expect(text).toContain(`${binary} --version`);
  });

  it("names no other package in any global npm install", () => {
    const installs = [...text.matchAll(/npm (?:i|install) -g((?: --[a-z-]+)*) ([^\s`'&)]+)/gu)].map(
      (match) => match[2],
    );
    expect(installs.length).toBeGreaterThan(0);
    expect(installs.filter((name) => name !== npmPackage)).toEqual([]);
  });
});

// A harness with no npm package is set up by hand on its own computer (Antigravity CLI, Frank, 26 Nov 2026): its skill
// installs nothing from npm, pins its maker's version and checks it.
describe.each(HARNESS_IDS.filter((id) => !HARNESSES[id].install.npmPackage).map((id) => [id, HARNESSES[id]] as const))(
  "%s's hand-made setup skill",
  (_id, harness) => {
    const text = fs.readFileSync(path.join(skills, harness.setupSkill, "SKILL.md"), "utf8");
    const { binary, version, downloads } = harness.install;

    it("installs nothing from npm, and pins and checks the canon's version from its maker's manifest", () => {
      expect(text).not.toMatch(/npm (?:i|install) -g/u);
      expect(text).toContain(`${binary} --version`);
      expect(version).toBeTruthy();
      expect(text).toContain(`${version}`);
      expect(text).toContain(downloads?.manifest ?? "no manifest");
      expect(text).toContain(`${binary} acp --login`);
    });
  },
);

// Setting a harness up for someone ends with it working, not with a list of pages (Frank, 22 Nov 2026): one journey,
// in acp-router, driven by harness_setup's answer, and each setup skill points at it rather than quizzing the person
// before a plan account that cannot bill.
const JOURNEY_SETUP_SKILLS = ["claude", "codex", "kimi", "opencode", "copilot", "gemini"] as const;

describe("setting a harness up for someone", () => {
  const router = fs.readFileSync(path.join(skills, "acp-router", "SKILL.md"), "utf8");

  it("is one journey in acp-router, read from harness_setup's answer", () => {
    expect(router).toContain("## Getting a harness working");
    for (const field of ["options", "checks", "nextStep", "nextStepBy", "ready"]) {
      expect(router).toContain(`\`${field}`);
    }
    expect(router).toContain("[Accounts](/admin/accounts)");
  });

  it.each(JOURNEY_SETUP_SKILLS)("%s's setup skill points at it and asks no yes or no before a plan account", (id) => {
    const text = fs.readFileSync(path.join(skills, HARNESSES[id].setupSkill, "SKILL.md"), "utf8");
    expect(text).toContain('"Getting a harness working" in `acp-router`');
    expect(text).toContain(`harness_setup({ agent: "${id}" })`);
    expect(text).not.toMatch(/\(yes\/no\)/u);
    expect(text).not.toMatch(/ASK PERMISSION FIRST/u);
  });
});
