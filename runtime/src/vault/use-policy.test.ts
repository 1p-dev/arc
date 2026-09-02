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

  it("normalizes read-only public targets and omits the field when empty", () => {
    const publicTarget = {
      host: "Discovery.Example.Test.",
      port: 443,
      methods: ["get", "head", "GET"],
      pathPrefixes: ["/discovery/v1/"],
    };
    expect(normalizeVaultUsePolicy({ ...base, publicTargets: [publicTarget] })).toMatchObject({
      publicTargets: [
        {
          host: "discovery.example.test",
          port: 443,
          methods: ["GET", "HEAD"],
          pathPrefixes: ["/discovery/v1/"],
        },
      ],
    });
    expect(normalizeVaultUsePolicy(base)).not.toHaveProperty("publicTargets");
    expect(normalizeVaultUsePolicy({ ...base, publicTargets: [] })).not.toHaveProperty(
      "publicTargets",
    );
  });

  it.each([
    [{ host: "discovery.example.test", port: 443, methods: ["POST"], pathPrefixes: ["/d/"] }],
    [{ host: "discovery.example.test", port: 443, methods: [], pathPrefixes: ["/d/"] }],
    [{ host: "discovery.example.test", port: 443, methods: ["GET"], pathPrefixes: ["relative"] }],
    [{ host: "*.example.test", port: 443, methods: ["GET"], pathPrefixes: ["/d/"] }],
    [{ host: "discovery.example.test", port: 0, methods: ["GET"], pathPrefixes: ["/d/"] }],
  ])("rejects a writable or malformed public target", (publicTarget) => {
    expect(() =>
      normalizeVaultUsePolicy({ ...base, publicTargets: [publicTarget] }),
    ).toThrow(/vault use policy/i);
  });
});
