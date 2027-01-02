import { describe, expect, it } from "vitest";
import { HARNESS_NAME_KEYS } from "../../catalog/catalogue-format.js";
import { isSemverVersion, satisfiesSemverRange } from "../../infra/semver-range.js";
import {
  type HarnessDefinition,
  HARNESS_IDS,
  canonicalLoginHarnessOf,
  ENDPOINT_HARNESS_IDS,
  HARNESSES,
  harnessAllowsVaultBinding,
  harnessDefinition,
  harnessDefinitionOf,
  harnessDisplayName,
  harnessIdOf,
  harnessKeyFileDelivery,
  harnessRoster,
  harnessUsesOwnProcess,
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

  // harness_setup holds a found CLI below `minVersion` and names the pin and its Node as the fix.
  it("names a minimum CLI version only with a pin at or above it, and Node only beside a minimum", () => {
    for (const id of HARNESS_IDS) {
      const install: HarnessDefinition["install"] = harnessDefinition(id).install;
      if (install.minVersion) {
        expect(isSemverVersion(install.minVersion), id).toBe(true);
        expect(install.version && satisfiesSemverRange(install.version, `>=${install.minVersion}`), id).toBe(true);
      }
      if (install.node) {
        expect(install.minVersion, id).toBeTruthy();
        expect(isSemverVersion(install.node), id).toBe(true);
      }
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
      copilot: "none",
      antigravity: "own-sign-in-on-machine",
    });
    expect(HARNESS_IDS.filter(isCanonicalLoginHarness)).toEqual(["claude", "codex"]);
  });

  it("declares the two technical harness transport modes (D-1203)", () => {
    expect(Object.fromEntries(HARNESS_IDS.map((id) => [id, HARNESSES[id].transportMode]))).toEqual({
      claude: "endpoint-routed",
      codex: "endpoint-routed",
      kimi: "endpoint-routed",
      opencode: "endpoint-routed",
      copilot: "endpoint-routed",
      antigravity: "machine-signed-in",
    });
  });

  it("keeps the endpoint key, and any GitHub token, out of Copilot CLI's shell", () => {
    // Copilot CLI's `--secret-env-vars` takes the named variables out of its shell and its MCP servers' environment
    // (a test instance, 22 Nov 2026): its endpoint key and a GitHub token the environment might carry, by name only.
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
      copilot: {
        via: "acp-option",
        id: "reasoning_effort",
        levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        throughEndpoint: false,
      },
      // agy 1.5.18's `session/new` (26 Nov 2026): the option is `thought_level`, low to xhigh, in Arc's own names; high,
      // as Codex's, unless the chat, the agent or its route names one (A-1127).
      antigravity: {
        via: "acp-option",
        id: "thought_level",
        levels: ["low", "medium", "high", "xhigh"],
        throughEndpoint: false,
        default: "high",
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

  // Live two-prompt wire trace (27 Nov 2026): agy acp advertises no `_meta.steering`, yet steers mid-turn when sent a
  // second `session/prompt`; every other harness relies on `_meta.steering.supported` from its `initialize` answer.
  it("declares session-prompt steering only for harnesses that steer by a second session/prompt", () => {
    expect(HARNESS_IDS.filter((id) => HARNESSES[id].acp.steering?.via === "session-prompt")).toEqual(["antigravity"]);
  });

  it("refuses a stale Vault binding for a harness on Arc's canonical login, and only for one", () => {
    expect(harnessAllowsVaultBinding("claude")).toBe(false);
    expect(harnessAllowsVaultBinding(" Codex ")).toBe(false);
    // Antigravity CLI's sign-in stays on its own computer, never in the Vault (Frank, 26 Nov 2026).
    expect(harnessAllowsVaultBinding("antigravity")).toBe(false);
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

  // A harness with no sign-in of its own in Arc runs only through Arc's endpoint, so without a route there it could not
  // run at all (lane T, 22 Nov 2026: Gemini CLI's route is Gemini's own wire, `/proxy/google`).
  it("gives every harness with no sign-in of its own a route through Arc's endpoint", () => {
    for (const id of HARNESS_IDS) {
      if (HARNESSES[id].login.kind === "none") {
        expect(HARNESSES[id].endpoint, id).toBeDefined();
      }
    }
  });

  // The one waiver of the endpoint rule (Frank, 26 Nov 2026): a harness on its own sign-in has no route there, keeps its
  // own home (moving it would lose the sign-in) and is installed by hand, from its maker's pinned builds.
  it("gives a harness on its own sign-in no endpoint, no home of Arc's and no npm install", () => {
    const own = HARNESS_IDS.filter((id) => HARNESSES[id].login.kind === "own-sign-in-on-machine");
    expect(own).toEqual(["antigravity"]);
    for (const id of own) {
      const { endpoint, settings, install, provider } = HARNESSES[id];
      expect(endpoint, id).toBeUndefined();
      expect(settings.homeEnv, id).toBeUndefined();
      expect(provider, id).toBeUndefined();
      expect(install.npmPackage, id).toBeUndefined();
      const builds = Object.values(install.downloads?.builds ?? {});
      expect(builds.length, id).toBeGreaterThan(0);
      for (const build of builds) {
        expect(build.url, id).toMatch(new RegExp(`^https://storage\\.googleapis\\.com/.*/${install.version}-`, "u"));
        expect(build.sha512, id).toMatch(/^[0-9a-f]{128}$/u);
      }
    }
    // Every other harness is installed from npm.
    for (const id of HARNESS_IDS.filter((one) => !own.includes(one))) {
      expect(HARNESSES[id].install.npmPackage, id).toBeTruthy();
    }
  });

  it("lists the harnesses routed through Arc's endpoint in words a tool can say", () => {
    expect(ENDPOINT_HARNESS_IDS).toEqual(["claude", "codex", "kimi", "opencode", "copilot"]);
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

  // A-1125-41a (25 Nov 2026): every harness says what it reports to its maker and how Arc stops it, or that it sends
  // nothing; a definition without it does not compile.
  it("says for every harness what it reports to its maker, how Arc turns it off, and where that is documented", () => {
    for (const id of HARNESS_IDS) {
      const { reporting, acp } = HARNESSES[id];
      expect(reporting.maker, id).toBeTruthy();
      expect(reporting.sources.length, id).toBeGreaterThan(0);
      for (const source of reporting.sources) {
        expect(source, id).toMatch(/^https:\/\//u);
      }
      if ("off" in reporting) {
        const { env, args, config } = reporting.off;
        expect(Object.keys(env ?? {}).length + (args?.length ?? 0) + (config ? 1 : 0), id).toBeGreaterThan(0);
        // Arguments reach only a process that is the session's own.
        if (args?.length) {
          expect(acp.process, id).toBe("per-session");
        }
        // A key of a config Arc writes: only a harness Arc writes settings for.
        if (config) {
          expect(HARNESSES[id].endpoint, id).toBeTruthy();
        }
      }
    }
    expect(HARNESS_IDS.filter((id) => !("off" in HARNESSES[id].reporting))).toEqual(["opencode"]);
    // Antigravity CLI's flag is added to its launch by the Reporting setting, never written into the command itself,
    // on POSIX or Windows, or it would stay off whatever the operator chose.
    const antigravity = HARNESSES.antigravity;
    expect("off" in antigravity.reporting && antigravity.reporting.off).toEqual({ args: ["--disable-telemetry"] });
    expect(antigravity.acp.command.split(" ")).not.toContain("--disable-telemetry");
    expect(antigravity.acp.windows?.args).not.toContain("--disable-telemetry");
    expect(HARNESS_IDS.filter((id) => HARNESSES[id].connectors)).toEqual(["claude"]);
    // Copilot's own flag, not COPILOT_OFFLINE, which would also limit what the CLI may reach.
    const copilot = HARNESSES.copilot.reporting;
    expect("off" in copilot && copilot.off).toEqual({ args: ["--disable-client-telemetry"] });
    const { reporting: _reporting, ...withoutReporting } = HARNESSES.claude;
    // @ts-expect-error a harness definition without `reporting` is refused
    const refused: HarnessDefinition = withoutReporting;
    expect(refused).not.toHaveProperty("reporting");
  });

  it("gives every harness Arc's MCP by a route its adapter takes", () => {
    expect(HARNESS_IDS.filter((id) => HARNESSES[id].mcp.overAcp)).toEqual(["claude"]);
    expect(Object.fromEntries(HARNESS_IDS.map((id) => [id, HARNESSES[id].mcp.arcMcp]))).toEqual({
      claude: "over-acp",
      codex: "stdio-bridge",
      kimi: "stdio-bridge",
      opencode: "stdio-bridge",
      copilot: "stdio-bridge",
      antigravity: "stdio-bridge",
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

describe("where a harness runs on a paired computer, per kind of computer", () => {
  it("names the kinds of computer each runs on, Windows only for one that says how it starts there", () => {
    for (const id of HARNESS_IDS) {
      const { runsOn, acp, install } = harnessDefinition(id);
      expect(runsOn, id).toEqual(expect.arrayContaining(["linux", "macos"]));
      expect(runsOn?.includes("windows") ?? false, id).toBe(acp.windows !== undefined);
      if (!runsOn?.includes("windows")) {
        expect(install.computerPaths?.windows, id).toBeUndefined();
      }
    }
  });

  it("keeps Antigravity CLI's POSIX lookup where it was, and adds its Windows build", () => {
    const { install, acp, runsOn } = harnessDefinition("antigravity");
    expect(install.computerPaths?.posix).toEqual([".local/bin/agy"]);
    expect(install.computerPaths?.windows).toEqual(["%LOCALAPPDATA%\\agy\\bin\\agy.exe"]);
    // The same arguments as its POSIX command, after the binary, started as an argv with no shell.
    expect(acp.windows).toEqual({ command: "agy.exe", args: acp.command.split(" ").slice(1) });
    expect(runsOn).toEqual(["linux", "macos", "windows"]);
  });

  it("names Windows paths by the account's own folders, and only an .exe", () => {
    for (const id of HARNESS_IDS) {
      const { install, acp } = harnessDefinition(id);
      for (const entry of install.computerPaths?.windows ?? []) {
        expect(entry, id).toMatch(/^%(?:LOCALAPPDATA|APPDATA|USERPROFILE)%\\[^%/]+\.exe$/u);
      }
      for (const entry of install.computerPaths?.posix ?? []) {
        expect(entry.startsWith("/") || entry.includes(".."), id).toBe(false);
      }
      if (acp.windows) {
        expect(acp.windows.command, id).toMatch(/\.exe$/iu);
      }
    }
  });

  it("delivers key files in the prompt header only for own-process harnesses on a paired computer without open-keys", () => {
    expect(harnessUsesOwnProcess(HARNESSES.claude)).toBe(false);
    expect(harnessKeyFileDelivery({ harness: "claude", onComputer: false })).toBe("env");
    expect(harnessKeyFileDelivery({ harness: "claude", onComputer: true })).toBe("env");
    expect(harnessKeyFileDelivery({ harness: "claude", onComputer: true, openKeys: false })).toBe("env");
    expect(harnessKeyFileDelivery({ harness: "claude", onComputer: true, openKeys: true })).toBe("env");
    for (const id of HARNESS_IDS.filter((candidate) => candidate !== "claude")) {
      expect(harnessUsesOwnProcess(HARNESSES[id]), id).toBe(true);
      expect(harnessKeyFileDelivery({ harness: id, onComputer: false }), `${id} local`).toBe("env");
      expect(harnessKeyFileDelivery({ harness: id, onComputer: true }), `${id} paired default`).toBe("prompt");
      expect(harnessKeyFileDelivery({ harness: id, onComputer: true, openKeys: false }), `${id} paired old`).toBe(
        "prompt",
      );
      expect(harnessKeyFileDelivery({ harness: id, onComputer: true, openKeys: true }), `${id} paired open-keys`).toBe(
        "env",
      );
    }
  });

  it("declares terminalErrorChunks only for Antigravity CLI, matching its 4xx/5xx error line at start of chunk (T-1213)", () => {
    for (const id of HARNESS_IDS) {
      if (id === "antigravity") {
        const patterns = harnessDefinition(id).acp.terminalErrorChunks?.patterns ?? [];
        expect(patterns.length).toBeGreaterThan(0);
        expect(patterns.some((p) => p.test("⚠ NOT_FOUND (code 404): Requested entity was not found."))).toBe(true);
        expect(patterns.some((p) => p.test("⚠ INTERNAL (code 500): Internal error."))).toBe(true);
        expect(patterns.some((p) => p.test("Saw ⚠ NOT_FOUND (code 404): mid-sentence"))).toBe(false);
        expect(patterns.some((p) => p.test("⚠ OK (code 200): done"))).toBe(false);
        const matches = (line: string) => patterns.some((p) => p.test(line));
        const own = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
        const others =
          "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits.";
        for (const time of ["115h45m32s", "2h54m", "45m", "1d3h"]) {
          expect(matches(`${own} Resets in ${time}.`), time).toBe(true);
          expect(matches(`${others} Resets in ${time}.`), time).toBe(true);
        }
        for (const line of [
          `${own} Resets in 0h0m0s.`,
          `${own} Resets in soon.`,
          `${own} Resets in .`,
          `${own} Resets in 2h54m. That is what the page says.`,
          `${own} Resets in 2h54m.\nShall I go on?`,
          "⚠ Individual quota reached. Resets in 2h54m.",
        ]) {
          expect(matches(line), line).toBe(false);
        }
        expect(
          matches(
            "⚠ Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-4-neon-high on the server)",
          ),
        ).toBe(true);
        expect(matches("⚠ Individual quota reached is what the page now says.")).toBe(false);
      } else {
        expect(harnessDefinition(id).acp.terminalErrorChunks, id).toBeUndefined();
      }
    }
  });
});
