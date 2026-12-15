import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import amazonBedrockPlugin from "../../../extensions/amazon-bedrock/index.js";
import cliproxyPlugin from "../../../extensions/cliproxy/index.js";
import kimiCodingPlugin from "../../../extensions/kimi-coding/index.js";
import moonshotPlugin from "../../../extensions/moonshot/index.js";
import { providersOf } from "../../../test/helpers/bundled-provider-plugins.js";
import { normalizeProviderId } from "../model-selection.js";
import {
  __testing as connectChecksTesting,
  credentialCheckFailure,
  providerConnectionProblem,
  providerCredentialCheck,
} from "./connect-checks.js";
import {
  KimiCredentialValidationError,
  KimiCredentialValidationUnavailableError,
} from "./kimi-credential-validation.js";
import {
  ProviderCredentialValidationError,
  ProviderCredentialValidationUnavailableError,
} from "./provider-credential-validation.js";

/**
 * The connect-time checks delegated to provider extension hooks
 * (`validateConnectionWrite` / `validateCredential`), plus runtime-native
 * `typesafe` and fixed-origin enforcement.
 */

const checks = vi.hoisted(() => ({
  kimi: vi.fn(async () => {}),
  moonshot: vi.fn(async () => {}),
  typesafe: vi.fn(async () => {}),
}));

vi.mock("../../../extensions/kimi-coding/credential-validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../extensions/kimi-coding/credential-validation.js")>()),
  validateKimiCodeCredential: checks.kimi, // secret-scan-ok: a function name
}));
vi.mock("../../../extensions/moonshot/credential-validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../extensions/moonshot/credential-validation.js")>()),
  validateMoonshotCredential: checks.moonshot, // secret-scan-ok: a function name
}));
vi.mock("./typesafe-credential-validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./typesafe-credential-validation.js")>()),
  validateTypeSafeProviderCredential: checks.typesafe, // secret-scan-ok: a function name
}));

const bundledProviders = providersOf(amazonBedrockPlugin, cliproxyPlugin, kimiCodingPlugin, moonshotPlugin);

function findBundledProvider(provider: string) {
  const normalized = normalizeProviderId(provider);
  return bundledProviders.find(
    (entry) =>
      normalizeProviderId(entry.id) === normalized ||
      (entry.aliases ?? []).some((alias) => normalizeProviderId(alias) === normalized),
  );
}

describe("the check a provider runs on a key before it is linked", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connectChecksTesting.setResolveProviderPluginForTest((params) => findBundledProvider(params.provider));
  });

  afterEach(() => {
    connectChecksTesting.resetDepsForTest();
  });

  it("proves a Kimi Code or a Kimi API key via extension validateCredential hooks, with the connection's base URL", async () => {
    await providerCredentialCheck("kimi")?.({ apiKey: "kimi-key", baseUrl: "https://api.kimi.com/coding/v1" }); // secret-scan-ok: test fixture
    await providerCredentialCheck("moonshot")?.({ apiKey: "moonshot-key", baseUrl: undefined }); // secret-scan-ok: test fixture
    expect(checks.kimi.mock.calls).toEqual([
      [{ apiKey: "kimi-key", baseUrl: "https://api.kimi.com/coding/v1" }], // secret-scan-ok: test fixture
    ]);
    expect(checks.moonshot.mock.calls).toEqual([
      [{ apiKey: "moonshot-key", baseUrl: undefined }], // secret-scan-ok: test fixture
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
  beforeEach(() => {
    connectChecksTesting.setResolveProviderPluginForTest((params) => findBundledProvider(params.provider));
  });

  afterEach(() => {
    connectChecksTesting.resetDepsForTest();
  });

  it("holds an Amazon Bedrock write to its own extension rule and rejects bad CLIProxy baseUrl", () => {
    expect(providerConnectionProblem({ id: "amazon-bedrock", api: "openai-completions" })).toContain(
      "Amazon Bedrock connects over bedrock-converse-stream only",
    );
    expect(providerConnectionProblem({ id: "bedrock", type: "ollama" })).toContain("Amazon Bedrock connects as type");
    expect(providerConnectionProblem({ id: "my-router", type: "cliproxy", baseUrl: "ftp://bad" })).toContain(
      "CLIProxyAPI baseUrl",
    );
    expect(providerConnectionProblem({ id: "acme", api: "openai-completions", type: "ollama" })).toBeUndefined();
  });

  it("holds fixed-origin player-one-provider writes strictly to approved proxy origins while leaving 1p-provider untouched", () => {
    // Without PLAYER_ONE_EXTRA_PROXY_HOSTS, an extra host is refused.
    expect(providerConnectionProblem({ id: "player-one-provider", baseUrl: "https://proxy.example.com" })).toContain(
      "https://providers.1p.dev",
    );

    const prevExtraHosts = process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS;
    process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS = "proxy.example.com";
    try {
      for (const okBaseUrl of [
        undefined,
        "https://providers.1p.dev",
        "https://providers.1p.dev/",
        "https://providers.1p.dev/v1",
        "https://providers.1p.dev/v1/",
        "https://PROVIDERS.1P.DEV:443/v1",
        "https://proxy.example.com",
        "https://proxy.example.com/",
        "https://proxy.example.com/v1",
        "https://PROXY.EXAMPLE.COM:443/v1/",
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
        "http://proxy.example.com/v1",
        "https://evil.example",
        "https://providers.1p.dev.evil.com/v1",
        "https://proxy.example.com.",
        "https://providers.1p.dev:8443/v1",
        "https://providers.1p.dev:0443/v1",
        "https://user:secret@providers.1p.dev/v1", // pii-ok: synthetic hostile URL userinfo test fixture
        "https://@proxy.example.com/v1",
        "https://proxy.example.com/v0/../v1",
        "https://providers.1p.dev/v1/v1",
        "https://providers.1p.dev/v0/management",
        "https://providers.1p.dev/v1?x=1",
        "https://proxy.example.com/v1?",
        "https://proxy.example.com/v1#",
      ]) {
        const problem = providerConnectionProblem({ id: "player-one-provider", baseUrl: badBaseUrl });
        expect(problem, badBaseUrl).toContain("https://providers.1p.dev");
        expect(problem, badBaseUrl).toContain("https://proxy.example.com");
      }
    } finally {
      if (prevExtraHosts === undefined) {
        delete process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS;
      } else {
        process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS = prevExtraHosts;
      }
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
