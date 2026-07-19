import { describe, expect, it } from "vitest";
import type { VaultHttpUsePolicy } from "./types.js";
import { normalizeVaultUsePolicy } from "./use-policy.js";

const base: VaultHttpUsePolicy = {
  protocol: "http",
  transport: "structured",
  scheme: "https",
  host: "API.Example.Test.",
  port: 443,
  methods: ["get", "POST", "GET"],
  pathPrefixes: ["/v1/items"],
  injection: { type: "header", name: "X-API-Key" },
  envAliases: ["EXAMPLE_API_KEY"],
  allowPrivateNetwork: false,
  allowSameOriginRedirects: false,
  maxRequestBytes: 1_024,
  maxResponseBytes: 2_048,
  responseMode: "full",
};

describe("normalizeVaultUsePolicy", () => {
  it("normalizes command reference replacement without agent-supplied policy fields", () => {
    expect(
      normalizeVaultUsePolicy({
        protocol: "command",
        ignored: "value",
      } as never),
    ).toEqual({ protocol: "command" });
  });

  it("normalizes an exact HTTP authority and allowlist", () => {
    expect(normalizeVaultUsePolicy(base)).toMatchObject({
      host: "api.example.test",
      methods: ["GET", "POST"],
      injection: { type: "header", name: "X-API-Key" },
    });
  });

  it.each([
    { ...base, host: "*.example.test" },
    { ...base, methods: [] },
    { ...base, pathPrefixes: ["relative"] },
    { ...base, injection: { type: "header", name: "Bad\r\nHeader" } },
    { ...base, envAliases: ["BAD-NAME"] },
  ] as VaultHttpUsePolicy[])("rejects a broad or malformed policy", (policy) => {
    expect(() => normalizeVaultUsePolicy(policy)).toThrow(/vault use policy/i);
  });
});
