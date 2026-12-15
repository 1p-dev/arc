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
    expect(normalizeVaultUsePolicy({ ...base, publicTargets: [] })).not.toHaveProperty("publicTargets");
  });

  it.each([
    [{ host: "discovery.example.test", port: 443, methods: ["POST"], pathPrefixes: ["/d/"] }],
    [{ host: "discovery.example.test", port: 443, methods: [], pathPrefixes: ["/d/"] }],
    [{ host: "discovery.example.test", port: 443, methods: ["GET"], pathPrefixes: ["relative"] }],
    [{ host: "*.example.test", port: 443, methods: ["GET"], pathPrefixes: ["/d/"] }],
    [{ host: "discovery.example.test", port: 0, methods: ["GET"], pathPrefixes: ["/d/"] }],
  ])("rejects a writable or malformed public target", (publicTarget) => {
    expect(() => normalizeVaultUsePolicy({ ...base, publicTargets: [publicTarget] })).toThrow(/vault use policy/i);
  });

  it("normalizes tokenFreeLinks rules and omits the field when empty", () => {
    const normalized = normalizeVaultUsePolicy({
      ...base,
      tokenFreeLinks: [
        { keys: [" @microsoft.graph.downloadUrl ", "thumbnails", "thumbnails"] },
        { keys: ["url"], onPathsWith: " /thumbnails " },
      ],
    });
    expect(normalized).toMatchObject({
      tokenFreeLinks: [
        { keys: ["@microsoft.graph.downloadUrl", "thumbnails"] },
        { keys: ["url"], onPathsWith: "/thumbnails" },
      ],
    });
    expect(normalizeVaultUsePolicy(base)).not.toHaveProperty("tokenFreeLinks");
    expect(normalizeVaultUsePolicy({ ...base, tokenFreeLinks: [] })).not.toHaveProperty("tokenFreeLinks");
  });

  it.each([
    [{ keys: [] }],
    [{ keys: ["  "] }],
    [{ keys: ["bad\nkey"] }],
    [{ keys: ["url"], onPathsWith: "relative" }],
    [{ keys: ["url"], onPathsWith: "/../thumbnails" }],
    [{ keys: ["url"], onPathsWith: "/has space" }],
  ])("rejects malformed tokenFreeLinks rule %o", (rule) => {
    expect(() => normalizeVaultUsePolicy({ ...base, tokenFreeLinks: [rule] })).toThrow(/vault use policy/i);
  });
});

/**
 * #731: every injection shape the broker contract accepts, and a named refusal
 * for each way an agent gets one wrong. The old `switch` had no default, so an
 * unrecognised or absent `type` returned `undefined` and the next normalisation
 * pass threw `Cannot read properties of undefined (reading 'type')`.
 */
describe("normalizeVaultUsePolicy injection", () => {
  const withInjection = (injection: unknown) =>
    normalizeVaultUsePolicy({ ...base, injection } as VaultHttpUsePolicy) as VaultHttpUsePolicy;

  it.each([
    [{ type: "bearer" }, { type: "bearer", header: undefined }],
    [
      { type: "bearer", header: " X-Token " },
      { type: "bearer", header: "X-Token" },
    ],
    [
      { type: "header", name: " X-API-Key " },
      { type: "header", name: "X-API-Key" },
    ],
    [{ type: "basic" }, { type: "basic", username: undefined }],
    [
      { type: "basic", username: " robot " },
      { type: "basic", username: "robot" },
    ],
    [
      { type: "query", name: "api_key" },
      { type: "query", name: "api_key" },
    ],
    [
      { type: "path", marker: " __TOKEN__ " },
      { type: "path", marker: "__TOKEN__" },
    ],
    [
      { type: "json-pointer", pointer: "/auth/token" },
      { type: "json-pointer", pointer: "/auth/token" },
    ],
  ])("normalizes %o", (injection, expected) => {
    expect(withInjection(injection).injection).toEqual(expected);
  });

  it("survives a second normalisation pass, as requestUse then addUseBinding do", () => {
    const once = withInjection({ type: "header", name: "Authorization" });
    expect(normalizeVaultUsePolicy(once)).toEqual(once);
  });

  it.each([
    [undefined, /injection must be an object/i],
    [null, /injection must be an object/i],
    ["header", /injection must be an object/i],
    [[{ type: "header", name: "X" }], /injection must be an object/i],
    // The reporter's shape: a header injection with the discriminator missing.
    [{ name: "Authorization" }, /injection\.type is invalid/i],
    [{ type: "api-key", name: "X-Api-Key" }, /injection\.type is invalid/i],
    [{ type: "header" }, /injection\.name is required/i],
    [{ type: "header", name: "  " }, /injection\.name is required/i],
    [{ type: "header", name: 7 }, /injection\.name is required/i],
    [{ type: "query" }, /injection\.name is required/i],
    [{ type: "query", name: "bad name" }, /injection\.name is invalid/i],
    [{ type: "path" }, /injection\.marker is required/i],
    [{ type: "path", marker: "a/b" }, /injection\.marker is invalid/i],
    [{ type: "json-pointer" }, /injection\.pointer is required/i],
    [{ type: "json-pointer", pointer: "auth/token" }, /injection\.pointer is invalid/i],
    [{ type: "bearer", header: "Bad Header" }, /injection\.header is invalid/i],
    [{ type: "bearer", header: 7 }, /injection\.header for a bearer injection must be a string/i],
  ])("refuses %o by name", (injection, message) => {
    expect(() => withInjection(injection)).toThrow(message);
  });

  it("never returns an undefined injection for any refused shape", () => {
    for (const injection of [undefined, {}, { type: "nope" }, { type: "header" }]) {
      let normalized: VaultHttpUsePolicy | undefined;
      try {
        normalized = withInjection(injection);
      } catch {
        continue;
      }
      expect(normalized?.injection).toBeDefined();
    }
  });
});
