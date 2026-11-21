// Each harness's setup skill tells an agent how to install it, in words a shell runs. The package and binary are the
// canon's (`index.ts`); this fails when a skill names another, so an install line never drifts from what the runtime
// checks for (`harness_setup`) and starts (`acp.command`).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HARNESS_IDS, HARNESSES } from "./index.js";

const skills = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "assets", "skills");

describe.each(HARNESS_IDS.map((id) => [id, HARNESSES[id]] as const))("%s's setup skill", (_id, harness) => {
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
