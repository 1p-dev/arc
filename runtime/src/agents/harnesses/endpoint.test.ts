import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLAUDE_HARNESS } from "../../canon/harnesses/index.js";
import { HARNESS_NAME_KEYS } from "../../catalog/catalogue-format.js";
import { harnessEndpointHome, installEndpointHome, removeEndpointHomePart } from "./endpoint-home.js";
import { harnessEndpointArcModelName, harnessEndpointModelValue, harnessEndpointSpawn } from "./endpoint.js";

// What a routed Claude Code is told about models (roll 120 on mai, and a runner probe with Claude Code 2.1 behind a
// 5.x-only stand-in, 2026-11-17): left to itself it runs its own release's default, which the endpoint does not serve.
// So its model and its aliases are pointed at the ids the endpoint serves, Arc's names are translated into Claude
// Code's aliases behind a gateway, and what it lists is read back into Arc's.

const MODELS = {
  main: "claude-opus-5-5",
  served: [
    { id: "claude-opus-5-5", names: { claude: "opus", "claude-cli": "opus" } },
    { id: "claude-sonnet-5-5", names: { claude: "sonnet", "claude-cli": "sonnet" } },
    { id: "claude-haiku-5-5", names: { claude: "haiku", "claude-cli": "haiku" } },
    { id: "claude-fable-5-1", names: {} },
  ],
};
const ACCESS = {
  token: "ek_test", // secret-scan-ok: a test fixture
  endpoints: { anthropic: "http://127.0.0.1:1/proxy/anthropic", openai: "http://127.0.0.1:1/proxy/openai/v1" },
  models: MODELS,
};

describe("a routed Claude Code's models", () => {
  it("points the session's model and every alias Claude Code picks by itself at ids the endpoint serves", () => {
    expect(harnessEndpointSpawn("claude", ACCESS)?.environment).toEqual({
      CLAUDE_CONFIG_DIR: harnessEndpointHome("claude"),
      ANTHROPIC_BASE_URL: ACCESS.endpoints.anthropic,
      ANTHROPIC_AUTH_TOKEN: ACCESS.token, // secret-scan-ok: the fixture token
      ANTHROPIC_MODEL: "claude-opus-5-5",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5",
      ANTHROPIC_SMALL_FAST_MODEL: "claude-haiku-5-5",
    });
    const fable = { ...ACCESS, models: { ...MODELS, main: "claude-fable-5-1" } };
    expect(harnessEndpointSpawn("claude", fable)?.environment).toMatchObject({ ANTHROPIC_MODEL: "claude-fable-5-1" });
  });

  // Re-review of lane W, A: a routed Claude Code ran in `~/.claude`, where the toolbox projection keeps the operator's own
  // Claude sign-in. It runs in a config folder of Arc's, here and on a paired computer, which Arc makes before it starts.
  it("runs in a config folder of Arc's, never the gateway user's own, made before it starts", async () => {
    const here = harnessEndpointSpawn("claude", ACCESS);
    expect(here?.environment.CLAUDE_CONFIG_DIR).toBe(harnessEndpointHome("claude"));
    expect(here?.environment.CLAUDE_CONFIG_DIR).not.toBe(path.join(os.homedir(), ".claude"));
    expect(here?.environment.CLAUDE_CONFIG_DIR?.startsWith(path.join(os.homedir(), ".claude") + path.sep)).toBe(false);
    expect(here?.settings?.home.dir).toBe(harnessEndpointHome("claude"));
    expect(await here?.settings?.files()).toEqual({});
    const there = harnessEndpointSpawn("claude", ACCESS, "/home/sam/.player-one/harnesses/claude/arc-endpoint");
    expect(there?.environment.CLAUDE_CONFIG_DIR).toBe("/home/sam/.player-one/harnesses/claude/arc-endpoint");
  });

  it("names no model when it was handed none, so its aliases are all it is told", () => {
    const env = harnessEndpointSpawn("claude", { ...ACCESS, models: { served: MODELS.served } })?.environment;
    expect(env).not.toHaveProperty("ANTHROPIC_MODEL");
    expect(env).toMatchObject({ ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5" });
    expect(harnessEndpointSpawn("claude", { ...ACCESS, models: undefined })?.environment).not.toHaveProperty(
      "ANTHROPIC_MODEL",
    );
  });

  it("takes the model Arc sets by the name Claude Code knows behind the endpoint", () => {
    expect(harnessEndpointModelValue("claude", ACCESS, "sonnet")).toBe("sonnet");
    expect(harnessEndpointModelValue("claude", ACCESS, "claude-sonnet-5-5")).toBe("sonnet");
    expect(harnessEndpointModelValue("claude", ACCESS, "opus")).toBe("opus");
    expect(harnessEndpointModelValue("claude", ACCESS, "claude-haiku-5-5")).toBe("haiku");
    expect(harnessEndpointModelValue("claude", ACCESS, "claude-fable-5-1")).toBe("claude-fable-5-1");
  });

  it("reads what it lists behind the endpoint back into Arc's names, its 1M variants included", () => {
    expect(harnessEndpointArcModelName("claude", ACCESS, "opus[1m]")).toBe("opus");
    expect(harnessEndpointArcModelName("claude", ACCESS, "sonnet")).toBe("sonnet");
    expect(harnessEndpointArcModelName("claude", ACCESS, "sonnet[1m]")).toBe("sonnet");
    expect(harnessEndpointArcModelName("claude", ACCESS, "claude-opus-5-5")).toBe("opus");
    expect(harnessEndpointArcModelName("claude", ACCESS, "claude-fable-5[1m]")).toBe("claude-fable-5[1m]");
  });

  // A-1125-17 (mai, 25 Nov 2026): two Claude Code sessions started fresh reported `default`, Claude Code's name for
  // whatever ANTHROPIC_MODEL names, and Arc read it as Sonnet while they ran Opus for 37 minutes.
  it("reads the `default` a fresh session reports as the session's own model, never as a model of that name", () => {
    expect(harnessEndpointArcModelName("claude", ACCESS, "default")).toBe("opus");
    const onSonnet = { ...ACCESS, models: { ...MODELS, main: "claude-sonnet-5-5" } };
    expect(harnessEndpointArcModelName("claude", onSonnet, "default")).toBe("sonnet");
    // A model Claude Code has no name for is the session's model by its id.
    const onFable = { ...ACCESS, models: { ...MODELS, main: "claude-fable-5-1" } };
    expect(harnessEndpointArcModelName("claude", onFable, "default")).toBe("claude-fable-5-1");
    // With no model handed over, nothing says what it runs: the name is left as reported.
    expect(harnessEndpointArcModelName("claude", { ...ACCESS, models: { served: MODELS.served } }, "default")).toBe(
      "default",
    );
  });

  it("runs the session's model for an alias the endpoint serves no row for, never Claude Code's own id", () => {
    const onlyOpus = { ...ACCESS, models: { main: "claude-opus-5-5", served: [MODELS.served[0]] } };
    expect(harnessEndpointSpawn("claude", onlyOpus)?.environment).toMatchObject({
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-opus-5-5",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-opus-5-5",
    });
  });

  // Claude Code's own `fable` name runs whatever its release maps it to unless told; claude-agent-acp 0.109.0's asked for
  // the variable's id (probed against a local stand-in, 22 Dec 2026), so a pick of `fable` runs the row the catalogue
  // names so, and Arc reads `fable` back as that row.
  it("tells Claude Code which served model its `fable` name runs", () => {
    const withFable = {
      ...ACCESS,
      models: {
        ...MODELS,
        served: [...MODELS.served, { id: "claude-fable-5-2", names: { claude: "fable", "claude-cli": "fable" } }],
      },
    };
    expect(harnessEndpointSpawn("claude", withFable)?.environment).toMatchObject({
      ANTHROPIC_MODEL: "claude-opus-5-5",
      ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5-2",
    });
    expect(harnessEndpointModelValue("claude", withFable, "claude-fable-5-2")).toBe("fable");
    expect(harnessEndpointArcModelName("claude", withFable, "fable")).toBe("fable");
  });

  // With no served row named `fable`, Claude Code asks for its own `claude-fable-5-2`, as before Arc set the variable:
  // on Player One Provider, whose Fable 5.2 row has no Claude names, the strict endpoint serves that provider's own row,
  // where the session's model would have run Opus without saying so (review of #1958, P2).
  it("leaves the Fable variable unset when no served row is named `fable`", () => {
    const p1p = {
      ...ACCESS,
      models: {
        main: "claude-opus-5-5",
        provider: "player-one-provider",
        served: [
          { id: "claude-opus-5-5", names: { claude: "opus", "claude-cli": "opus" }, api: "anthropic-messages" },
          { id: "claude-fable-5-2", names: {}, api: "anthropic-messages" },
        ],
      },
    };
    const env = harnessEndpointSpawn("claude", p1p)?.environment;
    expect(env).toMatchObject({
      ANTHROPIC_MODEL: "claude-opus-5-5",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-opus-5-5",
    });
    expect(env).not.toHaveProperty("ANTHROPIC_DEFAULT_FABLE_MODEL");
  });

  it("reads the catalogue's own harness-name keys", () => {
    expect(HARNESS_NAME_KEYS).toContain(CLAUDE_HARNESS.models.control.key);
    expect(HARNESS_NAME_KEYS).toContain(CLAUDE_HARNESS.endpoint.models.key);
  });

  it("leaves a session that holds no key yet, and another harness, exactly as they are", () => {
    expect(harnessEndpointModelValue("claude", undefined, "default")).toBe("default");
    expect(harnessEndpointArcModelName("claude", undefined, "sonnet")).toBe("sonnet");
    expect(harnessEndpointModelValue("codex", ACCESS, "gpt-6-luna")).toBe("gpt-6-luna");
    expect(harnessEndpointArcModelName("codex", ACCESS, "gpt-6-luna[low]")).toBe("gpt-6-luna[low]");
  });
});

// Kimi Code and OpenCode bring no model list of their own for a provider they are given: their settings list the served
// models by the qualified ids the OpenAI surface takes. What each lists, read off the real binaries behind a stand-in
// endpoint on a runner (2026-11-18): Kimi Code its config's model keys (`kimi/k3`), OpenCode its provider's name first
// (`arc/kimi/k3`). Arc names the same models by their bare ids (`harnessModelIdFor`).
const QUALIFIED = {
  token: "ek_test", // secret-scan-ok: a test fixture
  endpoints: { openai: "http://127.0.0.1:1/proxy/openai/v1" },
  models: {
    main: "kimi-for-coding",
    provider: "kimi",
    served: [
      { id: "kimi-for-coding", names: {} },
      { id: "k3", names: {} },
    ],
  },
};

describe("a routed Kimi Code and OpenCode's models", () => {
  it("are set by the names each knows the served models by, and read back into Arc's bare ids", () => {
    const named = { kimi: "kimi/k3", opencode: "arc/kimi/k3" } as const;
    for (const [harness, name] of Object.entries(named)) {
      expect(harnessEndpointModelValue(harness, QUALIFIED, "k3")).toBe(name);
      expect(harnessEndpointArcModelName(harness, QUALIFIED, name)).toBe("k3");
      // A model the endpoint does not serve is left as it is, both ways.
      expect(harnessEndpointModelValue(harness, QUALIFIED, "kimi-k2-old")).toBe("kimi-k2-old");
      expect(harnessEndpointArcModelName(harness, QUALIFIED, "arc/other/x")).toBe("arc/other/x");
    }
  });

  it("each speak to the OpenAI surface, with the key in the variable their settings name and never in a value", () => {
    for (const harness of ["kimi", "opencode"]) {
      const spawn = harnessEndpointSpawn(harness, QUALIFIED);
      expect(spawn?.environment.P1_SEAT_KEY).toBe(QUALIFIED.token);
      const others = Object.entries(spawn?.environment ?? {}).filter(([name]) => name !== "P1_SEAT_KEY");
      expect(JSON.stringify(others)).not.toContain(QUALIFIED.token);
    }
    expect(
      JSON.parse(harnessEndpointSpawn("opencode", QUALIFIED)?.environment.OPENCODE_CONFIG_CONTENT ?? "{}"),
    ).toMatchObject({
      model: "arc/kimi/kimi-for-coding",
      provider: { arc: { options: { baseURL: QUALIFIED.endpoints.openai } } },
    });
  });

  it("name a served id the endpoint lists with a slash in it by its last part, as Arc does", () => {
    // `openrouter/anthropic/x` is served as `anthropic/x`; Arc's model control sends `x` (`harnessModelIdFor`).
    const slashed = {
      ...QUALIFIED,
      models: { main: "anthropic/x", provider: "openrouter", served: [{ id: "anthropic/x", names: {} }] },
    };
    expect(harnessEndpointModelValue("opencode", slashed, "x")).toBe("arc/openrouter/anthropic/x");
    expect(harnessEndpointArcModelName("opencode", slashed, "arc/openrouter/anthropic/x")).toBe("x");
  });

  it("go through no endpoint for a session the gateway handed no OpenAI surface", () => {
    expect(harnessEndpointSpawn("kimi", { ...QUALIFIED, endpoints: {} })).toBeUndefined();
  });
});

// Claude Code on a model it does not describe (lane W, 22 Nov 2026): a session whose routing profile starts on a GPT
// model is pointed at the translating surface, with its profile in the address, its ids qualified, the model's real
// window, and model picker settings that tell Claude Code which of its own models such an id behaves as.
describe("a routed Claude Code on a model outside its own family", () => {
  const GPT = {
    token: "ek_test", // secret-scan-ok: a test fixture
    endpoints: {
      anthropic: "http://127.0.0.1:1/proxy/anthropic",
      "anthropic-any": "http://127.0.0.1:1/proxy/anthropic-any",
    },
    models: {
      main: "gpt-6.2-sol",
      provider: "openai-codex",
      profile: "gpt-coding",
      surface: "anthropic-any" as const,
      served: [
        { id: "gpt-6.2-sol", provider: "openai-codex", names: {}, contextWindow: 400_000 },
        { id: "gpt-6-luna", provider: "openai-codex", names: {} },
        { id: "claude-haiku-5-5", provider: "anthropic", names: { claude: "haiku", "claude-cli": "haiku" } },
      ],
    },
  };

  it("leaves the Fable variable unset on the translating surface when no served row is named `fable`", () => {
    expect(harnessEndpointSpawn("claude", GPT)?.environment).not.toHaveProperty("ANTHROPIC_DEFAULT_FABLE_MODEL");
  });

  it("calls the translating surface with its profile in the address, and names every model qualified", () => {
    const spawn = harnessEndpointSpawn("claude", GPT);
    expect(spawn?.environment).toMatchObject({
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1/proxy/anthropic-any/p/gpt-coding",
      ANTHROPIC_MODEL: "openai-codex/gpt-6.2-sol",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "openai-codex/gpt-6.2-sol",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "openai-codex/gpt-6.2-sol",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "anthropic/claude-haiku-5-5",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "400000",
    });
  });

  it("describes each model it does not know in its model picker settings, the session's own first", () => {
    const settings = harnessEndpointSpawn("claude", GPT)?.sessionSettings as {
      modelPicker: { options: Array<{ model: string; behavesAs: string }> };
    };
    expect(settings.modelPicker.options.map((option) => option.model)).toEqual([
      "openai-codex/gpt-6.2-sol",
      "openai-codex/gpt-6-luna",
    ]);
    // A model of its own family it knows behind a gateway: the catalogue's row it calls `sonnet`.
    expect(settings.modelPicker.options[0]?.behavesAs).toMatch(/^claude-sonnet-/u);
  });

  it("tells a session on its own strict surface no window, its profile in the address, and lists the models it has no name for", () => {
    const own = { ...ACCESS, models: { ...MODELS, provider: "anthropic", profile: "claude-code" } };
    const spawn = harnessEndpointSpawn("claude", own);
    expect(spawn?.environment).not.toHaveProperty("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    expect(spawn?.environment.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:1/proxy/anthropic/p/claude-code");
    // Anthropic's own models, by their ids and handled as themselves: no `behavesAs`.
    expect(spawn?.sessionSettings).toEqual({
      cleanupPeriodDays: 36_500,
      modelPicker: { options: [{ model: "claude-fable-5-1", label: "claude-fable-5-1" }] },
    });
  });

  // 25 Nov 2026, Frank: "do we switch off claude code's recycling/archiving of old sessions properly?" Arc resumes a
  // harness's session from its conversation, which Claude Code would delete after 30 days in a folder of Arc's.
  it("hands every Claude Code session a setting that keeps its conversations, with any picker settings beside it", () => {
    expect(harnessEndpointSpawn("claude", GPT)?.sessionSettings).toMatchObject({ cleanupPeriodDays: 36_500 });
    expect(harnessEndpointSpawn("claude", ACCESS)?.sessionSettings).toMatchObject({ cleanupPeriodDays: 36_500 });
  });

  it("puts no profile in the address that is no profile id, nor any for a session with none", () => {
    expect(harnessEndpointSpawn("claude", ACCESS)?.environment.ANTHROPIC_BASE_URL).toBe(ACCESS.endpoints.anthropic);
    const hostile = { ...ACCESS, models: { ...MODELS, profile: "../openai/v1" } };
    expect(harnessEndpointSpawn("claude", hostile)?.environment.ANTHROPIC_BASE_URL).toBe(ACCESS.endpoints.anthropic);
  });

  it("takes the model Arc sets as the qualified id the translating surface serves", () => {
    expect(harnessEndpointModelValue("claude", GPT, "gpt-6-luna")).toBe("openai-codex/gpt-6-luna");
    expect(harnessEndpointModelValue("claude", GPT, "haiku")).toBe("haiku");
  });
});

describe("per-session Codex endpoint home for large developer_instructions", () => {
  const CODEX_ACCESS = { token: ACCESS.token, endpoints: ACCESS.endpoints };

  it("isolates Codex into a per-session CODEX_HOME with TOML-safe developer_instructions and preserves endpoint settings", async () => {
    const tricky = `HEAD_"quotes"_\\slash_\n\r\t_\u007f_🦀_${"a".repeat(32 * 1024 + 64)}_TAIL`;
    const spawn = harnessEndpointSpawn(
      "codex",
      CODEX_ACCESS,
      "/home/sam/.player-one/harnesses/codex/arc-endpoint",
      undefined,
      false,
      {
        tag: "a1b2c3d4e5f60718293a4b5c",
        configOverrides: { developer_instructions: tricky },
      },
    );
    expect(spawn?.settings?.part).toBe("session-a1b2c3d4e5f60718293a4b5c");
    expect(spawn?.settings?.perSession).toBe(true);
    expect(spawn?.environment.CODEX_HOME).toBe(
      "/home/sam/.player-one/harnesses/codex/arc-endpoint/session-a1b2c3d4e5f60718293a4b5c",
    );
    expect(spawn?.environment.P1_SEAT_KEY).toBe(ACCESS.token);
    const files = await spawn?.settings?.files();
    const config = files?.["config.toml"] ?? "";
    expect(config).toContain(`base_url = "${ACCESS.endpoints.openai}"`);
    expect(config).toContain('env_key = "P1_SEAT_KEY"');
    expect(config).not.toContain(ACCESS.token);
    expect(config).toContain("developer_instructions = ");
    expect(config).toContain("\\u007f");
    expect(config).not.toContain("\u007f");
    expect(config).toContain("HEAD_");
    expect(config).toContain("_TAIL");
  });

  it("keeps Codex on the shared arc-endpoint home when no configOverrides are passed and uses Win32 separators for Windows roots", async () => {
    const shared = harnessEndpointSpawn("codex", CODEX_ACCESS, "/home/sam/.player-one/harnesses/codex/arc-endpoint");
    expect(shared?.settings?.part).toBeUndefined();
    expect(shared?.settings?.perSession).toBeUndefined();
    expect(shared?.environment.CODEX_HOME).toBe("/home/sam/.player-one/harnesses/codex/arc-endpoint");
    expect((await shared?.settings?.files())?.["config.toml"]).not.toContain("developer_instructions");

    const winSpawn = harnessEndpointSpawn(
      "codex",
      CODEX_ACCESS,
      "C:\\Users\\sam\\.player-one\\harnesses\\codex\\arc-endpoint",
      undefined,
      false,
      {
        tag: "fedcba9876543210fedcba98",
        configOverrides: { developer_instructions: "win instructions" },
      },
    );
    expect(winSpawn?.environment.CODEX_HOME).toBe(
      "C:\\Users\\sam\\.player-one\\harnesses\\codex\\arc-endpoint\\session-fedcba9876543210fedcba98",
    );
  });

  it("removeEndpointHomePart removes only the targeted per-session folder and rejects invalid names", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-codex-session-home-"));
    try {
      await installEndpointHome({ harness: "codex", stateDir, files: { "config.toml": "shared = true\n" } });
      const sessA = await installEndpointHome({
        harness: "codex",
        stateDir,
        part: "session-aaaaaaaaaaaaaaaaaaaaaaaa",
        files: { "config.toml": 'developer_instructions = "A"\n' },
      });
      const sessB = await installEndpointHome({
        harness: "codex",
        stateDir,
        part: "session-bbbbbbbbbbbbbbbbbbbbbbbb",
        files: { "config.toml": 'developer_instructions = "B"\n' },
      });
      expect(
        await removeEndpointHomePart({ harness: "codex", part: "session-aaaaaaaaaaaaaaaaaaaaaaaa", stateDir }),
      ).toBe(true);
      expect(fs.existsSync(sessA)).toBe(false);
      expect(fs.existsSync(sessB)).toBe(true);
      expect(fs.existsSync(path.join(stateDir, "codex", "arc-endpoint", "config.toml"))).toBe(true);
      expect(
        await removeEndpointHomePart({ harness: "codex", part: "session-aaaaaaaaaaaaaaaaaaaaaaaa", stateDir }),
      ).toBe(false);
      await expect(removeEndpointHomePart({ harness: "codex", part: "../escape", stateDir })).rejects.toThrow();
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
