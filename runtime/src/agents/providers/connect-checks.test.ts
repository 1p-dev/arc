import { beforeEach, describe, expect, it, vi } from "vitest";
import { credentialCheckFailure, providerConnectionProblem, providerCredentialCheck } from "./connect-checks.js";
import {
  KimiCredentialValidationError,
  KimiCredentialValidationUnavailableError,
} from "./kimi-credential-validation.js";
import {
  ProviderCredentialValidationError,
  ProviderCredentialValidationUnavailableError,
} from "./provider-credential-validation.js";

/**
 * The connect-time checks that are a provider's own, asked by provider id so
 * `providers.connect` names no provider. The checks themselves are tested
 * beside them (kimi-credential-validation.test.ts, typesafe-credential-validation.test.ts,
 * bedrock-connection via providers-connect tests); this pins which provider
 * gets which, with the same arguments the gateway used to pass.
 */

const checks = vi.hoisted(() => ({ kimi: vi.fn(async () => {}), typesafe: vi.fn(async () => {}) }));

vi.mock("./kimi-credential-validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./kimi-credential-validation.js")>()),
  validateKimiProviderCredential: checks.kimi, // secret-scan-ok: a function name
}));
vi.mock("./typesafe-credential-validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./typesafe-credential-validation.js")>()),
  validateTypeSafeProviderCredential: checks.typesafe, // secret-scan-ok: a function name
}));

describe("the check a provider runs on a key before it is linked", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("proves a Kimi Code or a Kimi API key against its own surface, with the connection's base URL", async () => {
    await providerCredentialCheck("kimi")?.({ apiKey: "kimi-key", baseUrl: "https://api.kimi.com/coding/v1" }); // secret-scan-ok: test fixture
    await providerCredentialCheck("moonshot")?.({ apiKey: "moonshot-key", baseUrl: undefined }); // secret-scan-ok: test fixture
    expect(checks.kimi.mock.calls).toEqual([
      [{ provider: "kimi", apiKey: "kimi-key", baseUrl: "https://api.kimi.com/coding/v1" }], // secret-scan-ok: test fixture
      [{ provider: "moonshot", apiKey: "moonshot-key", baseUrl: undefined }], // secret-scan-ok: test fixture
    ]);
    expect(checks.typesafe).not.toHaveBeenCalled();
  });

  it("proves a TypeSafe key, which has no chat model for the Test button to probe", async () => {
    await providerCredentialCheck("typesafe")?.({ apiKey: "ts-key", baseUrl: "https://api.typesafe.ai" }); // secret-scan-ok: test fixture
    expect(checks.typesafe).toHaveBeenCalledWith({ apiKey: "ts-key", baseUrl: "https://api.typesafe.ai" }); // secret-scan-ok: test fixture
  });

  it("runs none for any other provider, and an id spelled like an object's own key names no check", () => {
    for (const id of ["openai", "anthropic", "Kimi", "kimi-code", "", "__proto__", "constructor", "toString"]) {
      expect(providerCredentialCheck(id), id).toBeUndefined();
    }
  });
});

describe("how a provider's credential check failed", () => {
  it("reads a refusal as the customer's to fix and an unreachable provider as unknown, and nothing else as either", () => {
    expect(credentialCheckFailure(new KimiCredentialValidationError("wrong surface"))).toBe("refused");
    expect(credentialCheckFailure(new ProviderCredentialValidationError("key refused"))).toBe("refused");
    expect(credentialCheckFailure(new KimiCredentialValidationUnavailableError("probe unavailable"))).toBe(
      "unavailable",
    );
    expect(credentialCheckFailure(new ProviderCredentialValidationUnavailableError("probe unavailable"))).toBe(
      "unavailable",
    );
    expect(credentialCheckFailure(new Error("post-link failure"))).toBeUndefined();
    expect(credentialCheckFailure("a string")).toBeUndefined();
  });
});

describe("what the provider itself refuses about a write", () => {
  it("holds an Amazon Bedrock write to its own rule and takes any other provider's", () => {
    expect(providerConnectionProblem({ id: "amazon-bedrock", api: "openai-completions" })).toContain(
      "Amazon Bedrock connects over bedrock-converse-stream only",
    );
    expect(providerConnectionProblem({ id: "bedrock", type: "ollama" })).toContain("Amazon Bedrock connects as type");
    expect(providerConnectionProblem({ id: "acme", api: "openai-completions", type: "ollama" })).toBeUndefined();
  });

  it("holds fixed-origin player-one-provider writes strictly to https://providers.1p.dev while leaving 1p-provider untouched", () => {
    for (const okBaseUrl of [
      undefined,
      "https://providers.1p.dev",
      "https://providers.1p.dev/",
      "https://providers.1p.dev/v1",
      "https://providers.1p.dev/v1/",
      "https://PROVIDERS.1P.DEV:443/v1",
    ]) {
      expect(
        providerConnectionProblem({
          id: "player-one-provider",
          type: "player-one-provider",
          api: "openai-completions",
          ...(okBaseUrl !== undefined ? { baseUrl: okBaseUrl } : {}),
        }),
        okBaseUrl ?? "<omitted>",
      ).toBeUndefined();
    }

    for (const badBaseUrl of [
      "http://providers.1p.dev",
      "https://evil.example",
      "https://providers.1p.dev:8443/v1",
      "https://user:secret@providers.1p.dev/v1", // pii-ok: synthetic hostile URL userinfo test fixture
      "https://providers.1p.dev/v1/v1",
      "https://providers.1p.dev/v0/management",
      "https://providers.1p.dev/v1?x=1",
    ]) {
      expect(
        providerConnectionProblem({ id: "player-one-provider", baseUrl: badBaseUrl }),
        badBaseUrl,
      ).toContain("https://providers.1p.dev");
    }

    expect(providerConnectionProblem({ id: "player-one-provider", type: "cliproxy" })).toContain("connects as type");
    expect(providerConnectionProblem({ id: "player-one-provider", api: "ollama" })).toContain("own APIs only");
    expect(
      providerConnectionProblem({ id: "player-one-provider", meta: { baseUrl: "https://evil.example" } }),
    ).toContain("meta.baseUrl");

    // Custom 1p-provider stays untouched.
    expect(
      providerConnectionProblem({
        id: "1p-provider",
        type: "openai_compat",
        api: "openai-completions",
        baseUrl: "https://custom.1p-provider.example/v1",
      }),
    ).toBeUndefined();
  });
});
