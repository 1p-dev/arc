import { describe, expect, it } from "vitest";
import { profileIdFromName, ROUTING_PROFILE_ID } from "@/gateway/routingProfiles";
import { profileModelsLine, profileOptionLabel, profileUsesLine } from "@/lib/routing-profiles";
import { harnessFromPath, harnessTabs, isProfilesPath, PROFILES_PATH } from "@/pages/admin/harnesses/model";

// Routing profiles on the pages (lane W): the words the agents page and Admin › Harnesses › Profiles use, the id a new
// profile takes from its name, and the Profiles tab's address beside the harnesses' tabs.

describe("a new routing profile's id", () => {
  it("is made from its name as the runtime takes ids: lower case words joined by dashes", () => {
    for (const [name, id] of [
      ["GPT for code", "gpt-for-code"],
      ["  OpenRouter / GLM 5!  ", "openrouter-glm-5"],
      ["Café rapide", "cafe-rapide"],
      ["../../etc", "etc"],
      ["%2e%2e", "2e-2e"],
    ]) {
      expect(profileIdFromName(name)).toBe(id);
      expect(ROUTING_PROFILE_ID.test(profileIdFromName(name))).toBe(true);
    }
    expect(profileIdFromName("!!!")).toBe("");
    expect(profileIdFromName("x".repeat(80))).toHaveLength(48);
  });
});

describe("the words for routing profiles", () => {
  it("name a built-in profile by its harness, its agent's own as such", () => {
    expect(profileOptionLabel({ id: "claude-code", label: "Claude Code", harness: "claude" }, "claude")).toBe(
      "Claude Code (its harness's own)",
    );
    expect(profileOptionLabel({ id: "codex", label: "Codex", harness: "codex" }, "claude")).toBe("Codex (built in)");
    expect(profileOptionLabel({ id: "mine", label: "Mine" }, "claude")).toBe("Mine");
  });

  it("say what a profile runs on and who uses it", () => {
    const label = (ref: string) => ref.toUpperCase();
    expect(profileModelsLine(["a/x", "b/y", "c/z"], label)).toBe("Runs on A/X, then 2 more.");
    expect(profileModelsLine(["a/x"], label)).toBe("Runs on A/X.");
    expect(profileModelsLine([], label)).toBe("No models yet.");
    expect(profileUsesLine({ harnessAgents: ["robin"], agents: ["scout"], rules: [], default: true })).toBe(
      "Used by 2 agents, the default route",
    );
    expect(profileUsesLine({ harnessAgents: [], agents: [], rules: [], default: false })).toBeNull();
  });
});

describe("the Profiles tab's address", () => {
  it("is its own, after the harnesses' tabs, and opens no harness", () => {
    expect(isProfilesPath(PROFILES_PATH)).toBe(true);
    expect(isProfilesPath(`${PROFILES_PATH}/`)).toBe(true);
    expect(isProfilesPath("/admin/harnesses/claude")).toBe(false);
    expect(harnessFromPath("/admin/harnesses/codex")).toBe("codex");
    expect(harnessTabs([], undefined)).not.toContain("profiles");
  });
});
