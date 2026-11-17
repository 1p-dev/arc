import { describe, expect, it } from "vitest";
import { HARNESS_NAME_KEYS } from "../../../../src/catalog/catalogue-format.js";
import {
  CLAUDE_MODEL_NAMES,
  harnessEndpointArcModelName,
  harnessEndpointModelValue,
  harnessEndpointSpawn,
} from "./harness-endpoint.js";

// What a routed Claude Code is told about models (roll 120 on mai, and a runner probe with Claude Code 2.1 behind a
// 5.x-only stand-in, 2026-11-17): left to itself it runs its own release's default, which the endpoint does not serve.
// So its model and its aliases are pointed at the ids the endpoint serves, Arc's names are translated into Claude
// Code's aliases behind a gateway, and what it lists is read back into Arc's.

const MODELS = {
  main: "claude-opus-5-5",
  served: [
    { id: "claude-opus-5-5", names: { claude: "opus", "claude-cli": "opus" } },
    { id: "claude-sonnet-5-5", names: { claude: "default", "claude-cli": "sonnet" } },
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

  it("names no model when it was handed none, so its aliases are all it is told", () => {
    const env = harnessEndpointSpawn("claude", { ...ACCESS, models: { served: MODELS.served } })?.environment;
    expect(env).not.toHaveProperty("ANTHROPIC_MODEL");
    expect(env).toMatchObject({ ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5" });
    expect(harnessEndpointSpawn("claude", { ...ACCESS, models: undefined })?.environment).not.toHaveProperty(
      "ANTHROPIC_MODEL",
    );
  });

  it("takes the model Arc sets by the name Claude Code knows behind the endpoint", () => {
    expect(harnessEndpointModelValue("claude", ACCESS, "default")).toBe("sonnet");
    expect(harnessEndpointModelValue("claude", ACCESS, "opus")).toBe("opus");
    expect(harnessEndpointModelValue("claude", ACCESS, "claude-haiku-5-5")).toBe("haiku");
    expect(harnessEndpointModelValue("claude", ACCESS, "claude-fable-5-1")).toBe("claude-fable-5-1");
  });

  it("reads what it lists behind the endpoint back into Arc's names, its 1M variants included", () => {
    expect(harnessEndpointArcModelName("claude", ACCESS, "opus[1m]")).toBe("opus");
    expect(harnessEndpointArcModelName("claude", ACCESS, "sonnet")).toBe("default");
    expect(harnessEndpointArcModelName("claude", ACCESS, "sonnet[1m]")).toBe("default");
    expect(harnessEndpointArcModelName("claude", ACCESS, "claude-opus-5-5")).toBe("opus");
    expect(harnessEndpointArcModelName("claude", ACCESS, "claude-fable-5[1m]")).toBe("claude-fable-5[1m]");
  });

  it("runs the session's model for an alias the endpoint serves no row for, never Claude Code's own id", () => {
    const onlyOpus = { ...ACCESS, models: { main: "claude-opus-5-5", served: [MODELS.served[0]!] } };
    expect(harnessEndpointSpawn("claude", onlyOpus)?.environment).toMatchObject({
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-opus-5-5",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-opus-5-5",
    });
  });

  it("reads the catalogue's own harness-name keys", () => {
    expect(HARNESS_NAME_KEYS).toContain(CLAUDE_MODEL_NAMES.arc);
    expect(HARNESS_NAME_KEYS).toContain(CLAUDE_MODEL_NAMES.endpoint);
  });

  it("leaves a session on its own login, and another harness, exactly as they are", () => {
    expect(harnessEndpointModelValue("claude", undefined, "default")).toBe("default");
    expect(harnessEndpointArcModelName("claude", undefined, "sonnet")).toBe("sonnet");
    expect(harnessEndpointModelValue("codex", ACCESS, "gpt-6-luna")).toBe("gpt-6-luna");
    expect(harnessEndpointArcModelName("codex", ACCESS, "gpt-6-luna[low]")).toBe("gpt-6-luna[low]");
  });
});
