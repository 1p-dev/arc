import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const readRepoFile = (path: string): string =>
  readFileSync(join(__dirname, "../..", path), "utf8");

const worker = readRepoFile(
  "easyclaw/assets/skills-agent/worker/nano-worker-responsibilities/SKILL.md",
);
const main = readRepoFile(
  "easyclaw/assets/skills-agent/main/nano-main-responsibilities/SKILL.md",
);
const responsibilities = readRepoFile("easyclaw/assets/skills/responsibilities/SKILL.md");
const capabilities = readRepoFile("easyclaw/assets/skills/things-we-can-do/SKILL.md");

describe("worker responsibility boundary", () => {
  it("treats task, skill and credential work as ordinary trusted-agent work", () => {
    expect(worker).toContain(
      "Ordinary task, skill and credential work is not main-only.",
    );
    expect(main).toContain(
      "Tasks, skill work and credential work are ordinary trusted-agent capabilities",
    );
    expect(responsibilities).toContain("## Shared trusted-agent work");
    expect(capabilities).toContain(
      "| Tasks, scoped skill work and secure credential capture/use/owner grants | **any trusted main, coordinator or worker**",
    );
  });

  it("keeps the force-loaded redirect limited to genuine administration", () => {
    const redirect = worker.match(
      /When a user asks you for main-only administration[\s\S]*?-- reply:/,
    )?.[0];

    expect(redirect).toBeDefined();
    expect(redirect).not.toMatch(/\btasks?\b|\bskills?\b|\bcredentials?\b/i);
    expect(worker).not.toContain("creating a task or agent");
    expect(worker).not.toContain("installing a skill");
    expect(worker).not.toContain("saving a credential");
  });
});
