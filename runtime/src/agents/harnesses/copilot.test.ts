import { describe, expect, it } from "vitest";
import { copilotOwnLoginHome } from "./copilot.js";
import { harnessEndpointHome } from "./endpoint-home.js";
import { harnessEndpointModelValue, harnessEndpointSpawn } from "./endpoint.js";
import { harnessBehaviour } from "./index.js";

// GitHub Copilot CLI through Arc's endpoint: its bring-your-own-key variables alone, which need no GitHub sign-in
// (`copilot help providers-env`, 1.0.114; against a stand-in model on host.example.com, 22 Nov 2026). One model per process.
const ACCESS = {
  token: "ek_copilot_test", // secret-scan-ok: a test fixture
  endpoints: { openai: "http://127.0.0.1:1/proxy/openai/v1" },
  models: {
    main: "claude-sonnet-5-5",
    provider: "anthropic",
    served: [
      { id: "claude-haiku-5-5", names: {}, contextWindow: 200_000, maxTokens: 64_000 },
      { id: "claude-sonnet-5-5", names: {}, contextWindow: 1_000_000, maxTokens: 64_000 },
    ],
  },
};

describe("a routed GitHub Copilot CLI", () => {
  it("speaks chat completions to the OpenAI surface on the session's key, with the session's model and its sizes", () => {
    expect(harnessEndpointSpawn("copilot", ACCESS)?.environment).toEqual({
      COPILOT_HOME: harnessEndpointHome("copilot"),
      COPILOT_PROVIDER_BASE_URL: "http://127.0.0.1:1/proxy/openai/v1",
      COPILOT_PROVIDER_TYPE: "openai",
      COPILOT_PROVIDER_WIRE_API: "completions",
      COPILOT_PROVIDER_API_KEY: ACCESS.token, // secret-scan-ok: a test fixture
      COPILOT_PROVIDER_MODEL_ID: "claude-sonnet-5-5",
      COPILOT_PROVIDER_WIRE_MODEL: "anthropic/claude-sonnet-5-5",
      COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "936000",
      COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "64000",
    });
  });

  it("holds its key in one variable only, the one its command line keeps out of its shell", () => {
    const environment = harnessEndpointSpawn("copilot", ACCESS)?.environment ?? {};
    const holding = Object.entries(environment).filter(([, value]) => value.includes(ACCESS.token));
    expect(holding.map(([name]) => name)).toEqual(["COPILOT_PROVIDER_API_KEY"]);
  });

  it("names the first served model when the session's own is not served, and none when nothing is", () => {
    const unserved = { ...ACCESS, models: { ...ACCESS.models, main: "claude-opus-9" } };
    expect(harnessEndpointSpawn("copilot", unserved)?.environment.COPILOT_PROVIDER_WIRE_MODEL).toBe(
      "anthropic/claude-haiku-5-5",
    );
    const empty = { ...ACCESS, models: { provider: "anthropic", served: [] } };
    expect(harnessEndpointSpawn("copilot", empty)?.environment).not.toHaveProperty("COPILOT_PROVIDER_WIRE_MODEL");
  });

  it("is set to a served model by the bare id it lists it by, as Arc names it", () => {
    // Its session listed `kimi-for-coding` for COPILOT_PROVIDER_MODEL_ID and refused `kimi/kimi-for-coding` (host.example.com).
    expect(harnessEndpointModelValue("copilot", ACCESS, "claude-haiku-5-5")).toBe("claude-haiku-5-5");
  });

  it("keeps its routed sessions' home apart from its own sign-in's, both in the state dir, and writes no settings file", () => {
    expect(harnessEndpointHome("copilot", "/state")).toBe("/state/copilot/arc-endpoint");
    expect(copilotOwnLoginHome("/state")).toBe("/state/copilot/own");
    // Its settings home on a paired computer is the folder the caller names there.
    const remote = harnessEndpointSpawn("copilot", ACCESS, "/home/sam/.player-one/harnesses/copilot");
    expect(remote?.environment.COPILOT_HOME).toBe("/home/sam/.player-one/harnesses/copilot");
    expect(remote?.settings).toBeUndefined();
    expect(harnessBehaviour("copilot").ownLoginEnvironment?.()).toEqual({ COPILOT_HOME: copilotOwnLoginHome() });
  });

  it("goes through no endpoint for a session the gateway handed no OpenAI surface", () => {
    expect(harnessEndpointSpawn("copilot", { ...ACCESS, endpoints: {} })).toBeUndefined();
  });
});

describe("Gemini CLI", () => {
  it("has no endpoint route, so a session's own sign-in is all it has", () => {
    expect(harnessEndpointSpawn("gemini", ACCESS)).toBeUndefined();
  });
});
