import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { harnessEndpointHome } from "./endpoint-home.js";
import { harnessEndpointModelValue, harnessEndpointSpawn } from "./endpoint.js";
import { harnessBehaviour } from "./index.js";

// GitHub Copilot CLI through Arc's endpoint: its bring-your-own-key variables alone, which need no GitHub sign-in
// (`copilot help providers-env`, 1.0.114; against a stand-in model on a test instance, 22 Nov 2026). One model per process.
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
    // Its session listed `kimi-for-coding` for COPILOT_PROVIDER_MODEL_ID and refused `kimi/kimi-for-coding` (a test instance).
    expect(harnessEndpointModelValue("copilot", ACCESS, "claude-haiku-5-5")).toBe("claude-haiku-5-5");
  });

  it("keeps its routed sessions' home in the state dir, and writes no settings file", () => {
    expect(harnessEndpointHome("copilot", "/state")).toBe("/state/copilot/arc-endpoint");
    // Its settings home on a paired computer is the folder the caller names there.
    const remote = harnessEndpointSpawn("copilot", ACCESS, "/home/sam/.player-one/harnesses/copilot");
    expect(remote?.environment.COPILOT_HOME).toBe("/home/sam/.player-one/harnesses/copilot");
    expect(remote?.settings).toBeUndefined();
    // It has no sign-in of its own in Arc, so nothing readies one.
    expect(harnessBehaviour("copilot").ownLogin).toBeUndefined();
  });

  it("goes through no endpoint for a session the gateway handed no OpenAI surface", () => {
    expect(harnessEndpointSpawn("copilot", { ...ACCESS, endpoints: {} })).toBeUndefined();
  });
});

// Lane O's live check, 22 Nov 2026: GitHub Copilot's API limits a request's prompt and its output separately, and a
// Copilot row's window is its default tier's prompt limit, so Copilot CLI on a Copilot row is given the window itself
// as its prompt limit, never the window less the output (GPT-4.1 was given 47,616 tokens of GitHub's 64,000).
describe("GitHub Copilot CLI on a GitHub Copilot account's rows", () => {
  const onCopilotRow = (id: string) => {
    const { row } = realCatalogue.all().find((handle) => handle.ref === `github-copilot/${id}`)!;
    const { contextWindow, maxTokens } = row;
    const access = {
      ...ACCESS,
      models: {
        main: id,
        provider: "github-copilot",
        served: [{ id, names: {}, contextWindow, maxTokens }],
      },
    };
    return harnessEndpointSpawn("copilot", access)?.environment;
  };

  it("is given GPT-4.1's whole prompt, the 64,000 tokens GitHub serves it with", () => {
    expect(onCopilotRow("gpt-4.1")).toMatchObject({
      COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "64000",
      COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "16384",
    });
  });

  it("is given a Claude row's default-tier prompt, no more, so its requests stay on the default tier's rates", () => {
    expect(onCopilotRow("claude-sonnet-5.5")?.COPILOT_PROVIDER_MAX_PROMPT_TOKENS).toBe("200000");
  });
});

describe("Gemini CLI", () => {
  it("has no endpoint route, so a session's own sign-in is all it has", () => {
    expect(harnessEndpointSpawn("gemini", ACCESS)).toBeUndefined();
  });
});
