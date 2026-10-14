import { describe, expect, it } from "vitest";
import { fixtureModel } from "../../test/helpers/models.js";
import {
  applyCloudflareAiGatewayConfig,
  buildCloudflareAiGatewayConfigPatch,
  cloudflareAiGatewaySetupNotes,
} from "./onboard.js";

const GATEWAY = { accountId: "acct-1", gatewayId: "gw-1" };
const GATEWAY_URL = "https://gateway.ai.cloudflare.com/v1/acct-1/gw-1/anthropic";

describe("Cloudflare AI Gateway onboarding", () => {
  it("writes the gateway connection with no model rows and seeds no default model", () => {
    const cfg = applyCloudflareAiGatewayConfig({}, GATEWAY);

    expect(cfg.models?.providers?.["cloudflare-ai-gateway"]).toMatchObject({
      baseUrl: GATEWAY_URL,
      api: "anthropic-messages",
      models: [],
    });
    expect(cfg.agents?.defaults?.model).toBeUndefined();
    expect(buildCloudflareAiGatewayConfigPatch(GATEWAY).models.providers["cloudflare-ai-gateway"]).toEqual({
      baseUrl: GATEWAY_URL,
      api: "anthropic-messages",
      models: [],
    });
  });

  it("keeps the model rows the operator added", () => {
    const { row } = fixtureModel("api-mini");
    const operatorRow = {
      id: row.id,
      name: row.name,
      reasoning: row.reasoning,
      input: ["text" as const],
      cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1000,
      maxTokens: 100,
    };

    const cfg = applyCloudflareAiGatewayConfig(
      { models: { providers: { "cloudflare-ai-gateway": { baseUrl: GATEWAY_URL, models: [operatorRow] } } } },
      GATEWAY,
    );

    expect(cfg.models?.providers?.["cloudflare-ai-gateway"]?.models).toEqual([operatorRow]);
    expect(cfg.agents?.defaults?.model).toBeUndefined();
  });

  it("changes nothing without an account and gateway id or a stored connection", () => {
    expect(applyCloudflareAiGatewayConfig({})).toEqual({});
  });

  it("tells the operator where the models go and who handles the data", () => {
    const notes = cloudflareAiGatewaySetupNotes().join("\n");

    expect(notes).toContain("models.providers.cloudflare-ai-gateway.models");
    expect(notes).toContain("not Player One's");
  });
});
