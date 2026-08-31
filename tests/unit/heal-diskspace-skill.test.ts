import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const skill = readFileSync(
  join(__dirname, "../../easyclaw/assets/skill-data/heal-diskspace/SKILL.md"),
  "utf-8",
);
const resourceGuard = readFileSync(
  join(__dirname, "../../easyclaw/assets/skills/resource-guard/SKILL.md"),
  "utf-8",
);

describe("heal-diskspace skill", () => {
  it("gates all diagnosis on chat-specific operator authorisation", () => {
    expect(skill).toContain(
      "Recommend a new dedicated recovery chat, but ask whether to diagnose there or continue here",
    );
    expect(skill).toContain("Do not call diagnostic or filesystem tools");
    expect(skill).toContain("Authorisation is chat-specific");
  });

  it("requires a fresh reading after each safe action and waits for latch clearance", () => {
    expect(skill).toContain("oc_resource_status({ refresh: true })");
    expect(skill).toMatch(/after every safe cleanup action/i);
    expect(skill).toContain("release requires two consecutive healthy samples");
    expect(skill).toContain("Stop as soon as `diskSafeguard.active` is false");
  });

  it("keeps destructive boundaries explicit and excludes development controls", () => {
    expect(skill).toContain("item-specific operator approval");
    expect(skill).not.toContain("diskTestOverride");
    expect(skill).not.toContain("system.resources.diskTestOverride");
  });

  it("is the only disk recovery path advertised by resource-guard", () => {
    expect(resourceGuard).toContain("Load `heal-diskspace` immediately");
    expect(resourceGuard).not.toContain("SQLite `VACUUM`");
  });
});
