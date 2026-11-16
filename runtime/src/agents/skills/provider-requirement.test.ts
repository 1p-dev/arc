import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateRequirementsFromMetadata } from "../../shared/requirements.js";

/**
 * A skill's `requires.providers`: a provider's skill (Tavily's) is available
 * exactly while that provider's connection serves, by the provider access
 * seam's status, the same answer its tools get (plan one-provider-connection,
 * phase 7). Before, Tavily's skill asked for `plugins.entries.tavily.enabled`,
 * which phase 4 left unset (the search plugins are on by default), so it was
 * listed as unavailable while Tavily was connected.
 */
const access = vi.hoisted(() => ({
  state: new Map<string, "ok" | "not-connected" | "switched-off" | "unavailable" | "needs-api-key">(),
  fallback: "not-connected" as const,
  calls: [] as Array<{ provider: string }>,
}));
vi.mock("../providers/provider-access.js", async (importOriginal) =>
  (await import("../../test-utils/provider-access-fake.js")).fakeProviderAccessModule(await importOriginal(), access),
);

const { shouldIncludeSkill } = await import("./config.js");

const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function skillEntry(requires: Record<string, string[]>) {
  return {
    skill: { name: "fixture-skill", sourceInfo: { source: "player-one-bundled" } },
    frontmatter: {},
    metadata: { requires },
  } as never;
}

describe("a skill that requires a provider's connection", () => {
  beforeEach(() => {
    access.state.clear();
  });

  it("is included exactly while the provider's connection serves", () => {
    const entry = skillEntry({ providers: ["tavily"] });
    expect(shouldIncludeSkill({ entry, config: {} })).toBe(false);
    access.state.set("tavily", "ok");
    expect(shouldIncludeSkill({ entry, config: {} })).toBe(true);
    for (const reason of ["switched-off", "unavailable", "needs-api-key"] as const) {
      access.state.set("tavily", reason);
      expect(shouldIncludeSkill({ entry, config: {} }), reason).toBe(false);
    }
  });

  it("is never included on a key in the environment", () => {
    vi.stubEnv("TAVILY_API_KEY", "fixture-env-key"); // secret-scan-ok: inert fixture
    try {
      expect(shouldIncludeSkill({ entry: skillEntry({ providers: ["tavily"] }), config: {} })).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports the provider as what is missing, so the skill list can say what to connect", () => {
    const evaluate = (connected: boolean) =>
      evaluateRequirementsFromMetadata({
        always: false,
        metadata: { requires: { providers: ["tavily"] } },
        hasLocalBin: () => true,
        localPlatform: "linux",
        isEnvSatisfied: () => true,
        isConfigSatisfied: () => true,
        isProviderConnected: () => connected,
      });
    expect(evaluate(false)).toMatchObject({ eligible: false, missing: { providers: ["tavily"] } });
    expect(evaluate(true)).toMatchObject({ eligible: true, missing: { providers: [] } });
    // A caller that cannot ask the seam (a hook) treats the requirement as unmet.
    const withoutCheck = evaluateRequirementsFromMetadata({
      always: false,
      metadata: { requires: { providers: ["tavily"] } },
      hasLocalBin: () => true,
      localPlatform: "linux",
      isEnvSatisfied: () => true,
      isConfigSatisfied: () => true,
    });
    expect(withoutCheck.eligible).toBe(false);
  });

  it("is what Tavily's skill declares, in place of the plugin switch phase 4 left unset", () => {
    const skill = fs.readFileSync(path.join(RUNTIME_ROOT, "extensions/tavily/skills/tavily/SKILL.md"), "utf8");
    const metadata = skill.match(/^metadata: (.+)$/m)?.[1] ?? "";
    expect(metadata).toContain('"requires": { "providers": ["tavily"] }');
    expect(metadata).not.toContain("plugins.entries.tavily.enabled");
  });
});
