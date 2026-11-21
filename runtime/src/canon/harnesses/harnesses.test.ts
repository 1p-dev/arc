import { describe, expect, it } from "vitest";
import {
  HARNESS_IDS,
  HARNESSES,
  harnessAllowsVaultBinding,
  harnessDefinition,
  harnessDefinitionOf,
  harnessDisplayName,
  harnessIdOf,
  isHarnessId,
} from "./index.js";

describe("one definition per harness", () => {
  it("keys each definition by its own id", () => {
    expect(Object.keys(HARNESSES)).toEqual([...HARNESS_IDS]);
    for (const id of HARNESS_IDS) {
      expect(harnessDefinition(id).id).toBe(id);
    }
  });

  it("signs each harness in its one way", () => {
    expect(Object.fromEntries(HARNESS_IDS.map((id) => [id, HARNESSES[id].login.kind]))).toEqual({
      claude: "canonical-oauth",
      codex: "canonical-oauth",
      kimi: "native-login",
      opencode: "native-login",
      pi: "native-login",
      gemini: "vault-binding",
    });
  });

  it("refuses a stale Vault binding for a harness on Arc's canonical login, and only for one", () => {
    expect(harnessAllowsVaultBinding("claude")).toBe(false);
    expect(harnessAllowsVaultBinding(" Codex ")).toBe(false);
    for (const name of ["pi", "opencode", "gemini", "kimi", "custom", undefined]) {
      expect(harnessAllowsVaultBinding(name)).toBe(true);
    }
  });

  it("projects a canonical login only for a harness with a provider and a durable home", () => {
    for (const id of HARNESS_IDS) {
      const { login, provider } = HARNESSES[id];
      if (login.kind === "canonical-oauth") {
        expect(provider).toBeTruthy();
        expect(login.home).toMatch(/^~\//u);
        expect(login.stateFolder).toBe(id);
      } else {
        expect(login.stateFolder).toBeUndefined();
      }
    }
  });

  it("gives no two harnesses one settings variable", () => {
    const homes = HARNESS_IDS.map((id) => HARNESSES[id].settings.homeEnv).filter(Boolean);
    expect(new Set(homes).size).toBe(homes.length);
  });

  it("fills Claude Code's small fast model from an alias it has", () => {
    const slots = HARNESSES.claude.endpoint?.slots;
    expect(slots && Object.keys(slots.aliases)).toContain(slots?.smallFast?.alias);
  });

  it("names a harness by its routing name however it is cased, and nothing else", () => {
    expect(harnessIdOf(" Claude ")).toBe("claude");
    expect(harnessIdOf("claude-code")).toBeUndefined();
    expect(harnessIdOf("__proto__")).toBeUndefined();
    expect(harnessIdOf("constructor")).toBeUndefined();
    expect(harnessIdOf(undefined)).toBeUndefined();
    expect(isHarnessId("Codex")).toBe(false);
    expect(harnessDefinitionOf("toString")).toBeUndefined();
    expect(harnessDisplayName("kimi")).toBe("Kimi Code");
    expect(harnessDisplayName("cursor")).toBe("cursor");
  });
});
