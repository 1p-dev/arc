import { describe, expect, it } from "vitest";
import { harnessEndpointArcModelName, harnessEndpointModelValue, harnessEndpointSpawn } from "./harness-endpoint.js";

// What a routed Claude Code is told about models (roll 120 on mai, and a runner probe with Claude Code 2.1 behind a
// 5.x-only stand-in, 2026-11-17): behind a gateway it knows models by the Claude CLI's names, and an id it does not know
// sends a request Anthropic refuses. So the session's model goes in by Claude Code's own alias, Arc's names are
// translated into those, and what it lists is read back into Arc's.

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
  it("runs the session's model by Claude Code's own alias, never an id it may not know", () => {
    expect(harnessEndpointSpawn("claude", ACCESS)?.environment).toMatchObject({ ANTHROPIC_MODEL: "opus" });
    const sonnet = { ...ACCESS, models: { ...MODELS, main: "claude-sonnet-5-5" } };
    expect(harnessEndpointSpawn("claude", sonnet)?.environment).toMatchObject({ ANTHROPIC_MODEL: "sonnet" });
  });

  it("sets no model of its own when the catalogue has no alias for the session's model, so Claude Code's default runs", () => {
    const fable = { ...ACCESS, models: { ...MODELS, main: "claude-fable-5-1" } };
    expect(harnessEndpointSpawn("claude", fable)?.environment).not.toHaveProperty("ANTHROPIC_MODEL");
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
    expect(harnessEndpointArcModelName("claude", ACCESS, "claude-fable-5[1m]")).toBe("claude-fable-5[1m]");
  });

  it("leaves a session on its own login, and another harness, exactly as they are", () => {
    expect(harnessEndpointModelValue("claude", undefined, "default")).toBe("default");
    expect(harnessEndpointArcModelName("claude", undefined, "sonnet")).toBe("sonnet");
    expect(harnessEndpointModelValue("codex", ACCESS, "gpt-6-luna")).toBe("gpt-6-luna");
    expect(harnessEndpointArcModelName("codex", ACCESS, "gpt-6-luna[low]")).toBe("gpt-6-luna[low]");
  });
});
