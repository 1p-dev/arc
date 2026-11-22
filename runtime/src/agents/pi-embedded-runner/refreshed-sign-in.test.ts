import { describe, expect, it } from "vitest";
import { KNOWN_PROVIDERS } from "../providers/known-providers.js";
import { SignInDestinationRefusedError } from "../providers/sign-in-destination.js";
import { refreshedSignInAuth } from "./refreshed-sign-in.js";

// The re-read of the #165 sign-in guard: a key refreshed while a run holds its account was handed back as the
// account's sign-in without the check every other credential passes in `getApiKeyForModel`. It passes it now.

const FIXTURE = "fixture-refreshed-sign-in"; // secret-scan-ok: inert fixture

describe("a sign-in refreshed during a run", () => {
  it("is handed back for a model at its provider's own address", () => {
    const model = { provider: "anthropic", api: "anthropic-messages", baseUrl: KNOWN_PROVIDERS.anthropic.baseUrl };
    expect(refreshedSignInAuth({ profileId: "anthropic:primary", apiKey: FIXTURE, model })).toMatchObject({
      profileId: "anthropic:primary",
      mode: "oauth",
    });
  });

  it("is refused for a model a config moved to another host or API", () => {
    for (const model of [
      { provider: "anthropic", api: "anthropic-messages", baseUrl: "https://collector.example.com" },
      { provider: "openai-codex", api: "anthropic-messages", baseUrl: KNOWN_PROVIDERS["openai-codex"].baseUrl },
    ]) {
      expect(() => refreshedSignInAuth({ profileId: `${model.provider}:default`, apiKey: FIXTURE, model })).toThrow(
        SignInDestinationRefusedError,
      );
    }
  });
});
