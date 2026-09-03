import { describe, expect, it, vi } from "vitest";
import { textFromUnknown } from "../../shared/unknown-text.js";
import {
  __testing,
  KimiCredentialValidationError,
  KimiCredentialValidationUnavailableError,
  validateKimiProviderCredential,
} from "./kimi-credential-validation.js";

describe("validateKimiProviderCredential", () => {
  it("accepts a Kimi Code key on the first-party models endpoint", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      expect(input).toBe(__testing.KIMI_CODE_MODELS_URL);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer code-key");
      return new Response('{"data":[]}', { status: 200 });
    });

    await expect(
      validateKimiProviderCredential({ provider: "kimi", apiKey: "code-key", fetchFn }),
    ).resolves.toBeUndefined();

    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("accepts Kimi API keys on the configured official region", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      expect(input).toBe(__testing.KIMI_API_CN_BALANCE_URL);
      return new Response('{"status":true}', { status: 200 });
    });

    await expect(
      validateKimiProviderCredential({
        provider: "moonshot",
        apiKey: "api-key",
        baseUrl: "https://api.moonshot.cn/v1",
        fetchFn,
      }),
    ).resolves.toBeUndefined();

    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("never sends custom-host credentials to an official Kimi endpoint", async () => {
    const fetchFn = vi.fn<typeof fetch>();

    for (const [provider, baseUrl] of [
      ["kimi", "https://kimi-proxy.example/v1"],
      ["moonshot", "https://moonshot-proxy.example/v1"],
    ] as const) {
      await expect(
        validateKimiProviderCredential({ provider, apiKey: "proxy-key", baseUrl, fetchFn }),
      ).resolves.toBeUndefined();
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("validates both official Kimi Code base URL forms", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response("", { status: 200 }));

    for (const baseUrl of ["https://api.kimi.com/coding/", "https://api.kimi.com/coding/v1"]) {
      await validateKimiProviderCredential({
        provider: "kimi",
        apiKey: "code-key",
        baseUrl,
        fetchFn,
      });
    }
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls.every(([url]) => url === __testing.KIMI_CODE_MODELS_URL)).toBe(true);
  });

  it("identifies a pay-as-you-go key pasted into Kimi Code", async () => {
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = textFromUnknown(input);
      return new Response("", {
        status: url === __testing.KIMI_API_AI_BALANCE_URL ? 200 : 401,
      });
    });

    await expect(
      validateKimiProviderCredential({ provider: "kimi", apiKey: "api-key", fetchFn }),
    ).rejects.toBeInstanceOf(KimiCredentialValidationError);
    await expect(validateKimiProviderCredential({ provider: "kimi", apiKey: "api-key", fetchFn })).rejects.toThrow(
      /Kimi API pay-as-you-go key.*Kimi Code subscription key/i,
    );
  });

  it("identifies a Kimi Code key pasted into Kimi API", async () => {
    const fetchFn = vi.fn(
      async (input: string | URL | Request) =>
        new Response("", {
          status: textFromUnknown(input) === __testing.KIMI_CODE_MODELS_URL ? 200 : 401,
        }),
    );

    await expect(validateKimiProviderCredential({ provider: "moonshot", apiKey: "code-key", fetchFn })).rejects.toThrow(
      /Kimi Code subscription key.*Kimi API pay-as-you-go key/i,
    );
  });

  it("rejects a key accepted by neither product with the correct console", async () => {
    const fetchFn = vi.fn(async () => new Response("", { status: 401 }));

    await expect(validateKimiProviderCredential({ provider: "moonshot", apiKey: "bad-key", fetchFn })).rejects.toThrow(
      /platform\.kimi\.ai\/console\/api-keys/,
    );
  });

  it.each([429, 500])("classifies HTTP %s as unavailable without probing another product", async (status) => {
    const fetchFn = vi.fn(async () => new Response("", { status }));

    await expect(validateKimiProviderCredential({ provider: "kimi", apiKey: "key", fetchFn })).rejects.toBeInstanceOf(
      KimiCredentialValidationUnavailableError,
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("treats HTTP 403 as unavailable rather than a wrong-product key", async () => {
    const fetchFn = vi.fn(async () => new Response("", { status: 403 }));

    await expect(validateKimiProviderCredential({ provider: "kimi", apiKey: "key", fetchFn })).rejects.toBeInstanceOf(
      KimiCredentialValidationUnavailableError,
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("classifies an unavailable primary endpoint separately from a bad key", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("network unavailable");
    });

    await expect(validateKimiProviderCredential({ provider: "kimi", apiKey: "key", fetchFn })).rejects.toBeInstanceOf(
      KimiCredentialValidationUnavailableError,
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
