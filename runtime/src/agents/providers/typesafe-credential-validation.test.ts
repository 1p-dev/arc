import { describe, expect, it, vi } from "vitest";
import {
  ProviderCredentialValidationError,
  ProviderCredentialValidationUnavailableError,
} from "./provider-credential-validation.js";
import { TYPESAFE_KEY_CONSOLE_URL, validateTypeSafeProviderCredential } from "./typesafe-credential-validation.js";

function fetchAnswering(status: number) {
  return vi.fn(async () => new Response("{}", { status })) as unknown as typeof fetch;
}

describe("validateTypeSafeProviderCredential", () => {
  it("accepts a key the models endpoint answers 200 for, with one free GET", async () => {
    const fetchFn = fetchAnswering(200);
    await expect(validateTypeSafeProviderCredential({ apiKey: "k", fetchFn })).resolves.toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.typesafe.ai/v1/models");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer k");
  });

  it("refuses a key TypeSafe rejects, and says it is in preview and where keys live", async () => {
    const error = await validateTypeSafeProviderCredential({ apiKey: "bad", fetchFn: fetchAnswering(401) }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ProviderCredentialValidationError);
    expect((error as Error).message).toContain("Check it, or create a new one");
    expect((error as Error).message).not.toMatch(/invit|private preview/);
    expect((error as Error).message).toContain(TYPESAFE_KEY_CONSOLE_URL);
  });

  it("never reads an outage as a bad key", async () => {
    await expect(
      validateTypeSafeProviderCredential({ apiKey: "k", fetchFn: fetchAnswering(529) }),
    ).rejects.toBeInstanceOf(ProviderCredentialValidationUnavailableError);
    const failing = vi.fn(async () => {
      throw new Error("socket hang up");
    }) as unknown as typeof fetch;
    await expect(validateTypeSafeProviderCredential({ apiKey: "k", fetchFn: failing })).rejects.toBeInstanceOf(
      ProviderCredentialValidationUnavailableError,
    );
  });

  it("does not disclose the key to TypeSafe when the connection points at a private proxy", async () => {
    const fetchFn = fetchAnswering(200);
    await validateTypeSafeProviderCredential({ apiKey: "k", baseUrl: "https://judge.internal.example/v1", fetchFn });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
