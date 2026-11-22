import { describe, expect, it } from "vitest";
import { HARNESS_NAME_KEYS } from "../../catalog/catalogue-format.js";
import {
  HARNESS_IDS,
  canonicalLoginHarnessOf,
  ENDPOINT_HARNESS_IDS,
  HARNESSES,
  harnessAllowsVaultBinding,
  harnessDefinition,
  harnessDefinitionOf,
  harnessDisplayName,
  harnessIdOf,
  harnessRoster,
  isCanonicalLoginHarness,
  isHarnessId,
} from "./index.js";

describe("one definition per harness", () => {
  it("keys each definition by its own id", () => {
    expect(Object.keys(HARNESSES)).toEqual([...HARNESS_IDS]);
    for (const id of HARNESS_IDS) {
      expect(harnessDefinition(id).id).toBe(id);
    }
  });

  it("describes each harness in one or two plain sentences, with nothing about models or how Arc runs it", () => {
    for (const id of HARNESS_IDS) {
      const { description } = harnessDefinition(id);
      expect(description, id).toMatch(/^[A-Z].*\.$/u);
      expect(description, id).not.toContain("\n");
      expect(description.length, id).toBeLessThanOrEqual(220);
      expect(description.split(/(?<=\.) /u).length, id).toBeLessThanOrEqual(3);
      // Every harness takes its models from the agent's allowed list, so model choice is no difference between them.
      expect(description, id).not.toMatch(/\bmodels?\b/iu);
      expect(description, id).not.toMatch(/own folder|in Arc\b/iu);
    }
    // No two harnesses are told apart by the same words.
    expect(new Set(HARNESS_IDS.map((id) => harnessDefinition(id).description)).size).toBe(HARNESS_IDS.length);
  });

  it("signs each harness in its one way", () => {
    expect(Object.fromEntries(HARNESS_IDS.map((id) => [id, HARNESSES[id].login.kind]))).toEqual({
      claude: "canonical-oauth",
      codex: "canonical-oauth",
      kimi: "native-login",
      opencode: "native-login",
      gemini: "vault-token",
      copilot: "vault-token",
    });
    expect(HARNESS_IDS.filter(isCanonicalLoginHarness)).toEqual(["claude", "codex"]);
  });

  it("gives a harness that signs in with a Vault token the variable it reads, in a process of the session's own", () => {
    // The token goes only into the session's own process environment (`agents/harnesses/own-login.ts`): a shared
    // adapter would hand one session's sign-in to every other.
    for (const id of HARNESS_IDS) {
      const { acp, login } = HARNESSES[id];
      if (login.kind === "vault-token") {
        expect(login.tokenEnv, id).toMatch(/^[A-Z][A-Z0-9_]+$/u);
        expect(acp.process, id).toBe("per-session");
      } else {
        expect(login.tokenEnv, id).toBeUndefined();
      }
    }
    expect(HARNESSES.copilot.login.tokenEnv).toBe("COPILOT_GITHUB_TOKEN");
    expect(HARNESSES.gemini.login.tokenEnv).toBe("GEMINI_API_KEY");
  });

  it("keeps a Vault-token sign-in out of the harness's shell where the harness can", () => {
    // Copilot CLI's `--secret-env-vars` takes the named variables out of its shell and its MCP servers' environment
    // (a test instance, 22 Nov 2026): its sign-in and its endpoint key are named there, by name only.
    const command = HARNESSES.copilot.acp.command;
    const named = /--secret-env-vars=(\S+)/u.exec(command)?.[1]?.split(",") ?? [];
    expect(named).toEqual(expect.arrayContaining(["COPILOT_GITHUB_TOKEN", "COPILOT_PROVIDER_API_KEY"]));
  });

  // Frank, 22 Nov 2026: effort for harness agents, each harness's way read from its adapter, never named in shared code.
  it("says how each harness takes effort: its ACP option's id, the levels it takes, and whether Arc's endpoint gets it", () => {
    const effort = Object.fromEntries(HARNESS_IDS.map((id) => [id, HARNESSES[id].effort]));
    expect(effort).toEqual({
      claude: {
        via: "acp-option",
        id: "effort",
        levels: ["low", "medium", "high", "xhigh", "max"],
        throughEndpoint: true,
      },
      codex: {
        via: "acp-option",
        id: "reasoning_effort",
        levels: ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
        throughEndpoint: true,
        default: "high",
      },
      kimi: { via: "acp-option", id: "thinking", levels: ["off", "on"], throughEndpoint: false },
      opencode: { via: "acp-option", id: "effort", levels: [], throughEndpoint: false },
      gemini: { via: "none" },
      copilot: {
        via: "acp-option",
        id: "reasoning_effort",
        levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        throughEndpoint: false,
      },
    });
    // A default is one of the levels it takes, or there is none.
    for (const id of HARNESS_IDS) {
      const way = HARNESSES[id].effort;
      if (way.via === "acp-option" && way.default) {
        expect(way.levels, id).toContain(way.default);
      }
    }
  });

  // Lane M's live check, 22 Nov 2026: GitHub Copilot CLI runs one model for a session's life, so its open chats offer
  // that model alone; every other harness switches mid-session.
  it("says which harnesses keep their model for a session", () => {
    expect(HARNESS_IDS.filter((id) => HARNESSES[id].models.switchMidSession === false)).toEqual(["copilot"]);
  });

  it("refuses a stale Vault binding for a harness on Arc's canonical login, and only for one", () => {
    expect(harnessAllowsVaultBinding("claude")).toBe(false);
    expect(harnessAllowsVaultBinding(" Codex ")).toBe(false);
    for (const name of ["opencode", "gemini", "kimi", "custom", undefined]) {
      expect(harnessAllowsVaultBinding(name)).toBe(true);
    }
  });

  it("projects a canonical login only for a harness with a provider and a durable home", () => {
    for (const id of HARNESS_IDS) {
      const { home, login, provider } = HARNESSES[id];
      expect(home).toMatch(/^\.[a-z]/u);
      if (login.kind === "canonical-oauth") {
        expect(provider).toBeTruthy();
        expect(login.stateFolder).toBe(id);
        expect(login.credentialFile).toBeTruthy();
      } else {
        expect(login.stateFolder).toBeUndefined();
        expect(login.credentialFile).toBeUndefined();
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

  it("finds the harness on a provider's canonical login, and none for a provider without one", () => {
    expect(canonicalLoginHarnessOf("anthropic")).toBe("claude");
    expect(canonicalLoginHarnessOf("openai-codex")).toBe("codex");
    expect(canonicalLoginHarnessOf("kimi")).toBeUndefined();
    expect(canonicalLoginHarnessOf("google")).toBeUndefined();
    expect(canonicalLoginHarnessOf("github-copilot")).toBeUndefined();
  });

  it("lists the harnesses routed through Arc's endpoint in words a tool can say", () => {
    expect(ENDPOINT_HARNESS_IDS).toEqual(["claude", "codex", "kimi", "opencode", "gemini", "copilot"]);
    expect(harnessRoster(["claude", "codex", "opencode"])).toBe(
      "claude (Claude Code), codex (Codex) or opencode (OpenCode)",
    );
    expect(harnessRoster(["kimi", "opencode"], "ids")).toBe("kimi or opencode");
  });

  it("gives a session its own environment only where one adapter process can hold several", () => {
    // Lane F's verification (21 Nov 2026): only Claude Code's adapter takes a key per session; the others read theirs,
    // and their instructions, from the process, so a pool that shares one of their processes shares its key.
    for (const id of HARNESS_IDS) {
      const { acp, settings, systemPrompt } = HARNESSES[id];
      if (acp.sessionEnv) {
        expect(acp.process).toBe("shared");
      }
      if (systemPrompt.via === "config") {
        expect(settings.configEnv).toBeTruthy();
        expect(acp.process).toBe("per-session");
      }
    }
    expect(HARNESS_IDS.filter((id) => HARNESSES[id].acp.process === "shared")).toEqual(["claude"]);
  });

  it("gives every harness Arc's MCP by a route its adapter takes", () => {
    expect(HARNESS_IDS.filter((id) => HARNESSES[id].mcp.overAcp)).toEqual(["claude"]);
    expect(Object.fromEntries(HARNESS_IDS.map((id) => [id, HARNESSES[id].mcp.arcMcp]))).toEqual({
      claude: "over-acp",
      codex: "stdio-bridge",
      kimi: "stdio-bridge",
      opencode: "stdio-bridge",
      gemini: "stdio-bridge",
      copilot: "stdio-bridge",
    });
    for (const id of HARNESS_IDS) {
      const definition = HARNESSES[id];
      const { mcp } = definition;
      if (mcp.arcMcp === "over-acp") {
        expect(mcp.overAcp, id).toBe(true);
      }
      if (mcp.arcMcp === "stdio-bridge") {
        // The bridge's relay is the session's because its process is: a shared adapter would share one relay.
        expect(definition.acp.process, id).toBe("per-session");
      }
      if (mcp.launchFlag || mcp.quirks.includes("refuses-session-stdio-servers")) {
        // A stdio server reaches it only in its launch arguments, which are the session's only in a process of its own.
        expect(mcp.launchFlag, id).toBeTruthy();
        expect(mcp.quirks, id).toContain("refuses-session-stdio-servers");
        expect(definition.acp.process, id).toBe("per-session");
      }
      if (definition.acp.serverPasswordEnv) {
        // The password goes in the session's own process environment, which a shared adapter does not have.
        expect(definition.acp.process, id).toBe("per-session");
      }
    }
  });

  it("names models by exactly the catalogue's harness-name keys", () => {
    // The catalogue's format imports nothing but Node built-ins (it runs under plain Node in the publish gate), so its
    // vocabulary of `harnessNames` keys is a copy, pinned here both ways.
    const keys = HARNESS_IDS.flatMap((id) => {
      const { endpoint, models } = HARNESSES[id];
      return [
        ...(models.control.kind === "catalogue-name" ? [models.control.key] : []),
        ...(endpoint?.models.kind === "catalogue-names" ? [endpoint.models.key] : []),
      ];
    });
    expect([...new Set(keys)].toSorted()).toEqual([...HARNESS_NAME_KEYS].toSorted());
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
