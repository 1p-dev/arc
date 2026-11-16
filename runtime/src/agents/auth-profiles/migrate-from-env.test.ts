import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { migratedConnectionEndpoint } from "./migrate-from-env.js";

// Where a migrated Bedrock API key connects. The key works only in the region
// it was created in, and today it is used in the host's Bedrock region, so the
// migration keeps that region or refuses: it never connects at the card's
// default and deletes the variable that worked.

const endpoint = (region: string) => `https://bedrock-runtime.${region}.amazonaws.com`;

describe("migratedConnectionEndpoint", () => {
  it("connects in the host's region when the card offers it, read as the runtime reads it", () => {
    expect(migratedConnectionEndpoint("amazon-bedrock", undefined, { AWS_REGION: "us-west-2" })).toEqual({
      ok: true,
      baseUrl: endpoint("us-west-2"),
    });
    expect(migratedConnectionEndpoint("amazon-bedrock", undefined, { AWS_DEFAULT_REGION: "us-east-2" })).toEqual({
      ok: true,
      baseUrl: endpoint("us-east-2"),
    });
    const configured = { models: { bedrockDiscovery: { region: "us-west-2" } } } as PlayerOneConfig;
    expect(migratedConnectionEndpoint("amazon-bedrock", configured, { AWS_REGION: "us-east-1" })).toEqual({
      ok: true,
      baseUrl: endpoint("us-west-2"),
    });
    // Nothing set: the runtime uses us-east-1, so the key was working there.
    expect(migratedConnectionEndpoint("amazon-bedrock", undefined, {})).toEqual({
      ok: true,
      baseUrl: endpoint("us-east-1"),
    });
  });

  it("refuses a region the card does not offer, and says to connect the key in its own region", () => {
    for (const env of [{ AWS_REGION: "eu-west-1" }, { AWS_DEFAULT_REGION: "ap-southeast-2" }]) {
      const result = migratedConnectionEndpoint("amazon-bedrock", undefined, env);
      expect(result.ok, JSON.stringify(env)).toBe(false);
      expect("error" in result && result.error, JSON.stringify(env)).toMatch(/was not imported/);
    }
  });

  it("never reads junk as a region", () => {
    // Not a region name, so the runtime falls back to us-east-1, as it does at dispatch.
    expect(migratedConnectionEndpoint("amazon-bedrock", undefined, { AWS_REGION: "amazonaws" })).toEqual({
      ok: true,
      baseUrl: endpoint("us-east-1"),
    });
  });

  it("leaves every other provider at its default", () => {
    expect(migratedConnectionEndpoint("openai", undefined, { AWS_REGION: "eu-west-1" })).toEqual({ ok: true });
  });
});
