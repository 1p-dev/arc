import { describe, expect, it } from "vitest";
import { accountNoticeName, accountUseUpgradeNotice } from "./account-use-upgrade.js";
import { servedKindsOfStoredProfile } from "./routability.js";
import type { AuthProfileStore } from "./types.js";

// The upgrade notice names accounts in plain words (Mai, 7 Dec 2026): an early notice read "default (brave)",
// "default (elevenlabs)" and "api-key (xAI)", bare profile ids and raw provider ids. An account's own name stays, with
// its provider; one without reads as its provider, with its kind only beside another account of that provider.

const key = (provider: string, name?: string) => ({
  type: "api_key",
  provider,
  key: "k", // secret-scan-ok
  ...(name ? { metadata: { displayName: name } } : {}),
});

/** Accounts the upgrade turned "Other people's use" off for, and the xAI sign-in beside its key. */
const SAMPLE: AuthProfileStore = {
  version: 1,
  profiles: {
    "openai:default": key("openai", "G1"),
    "openrouter:default": key("openrouter"),
    "google:default": key("google"),
    "brave:default": key("brave"),
    "elevenlabs:default": key("elevenlabs"),
    "xai:api-key": key("xai"),
    "player-one-provider:default": key("player-one-provider"),
    "typesafe:default": key("typesafe"),
    "xai:default": { type: "oauth", provider: "xai", access: "a", refresh: "r", expires: 1 }, // secret-scan-ok
  },
} as AuthProfileStore;

const OFF = [
  "openai:default",
  "openrouter:default",
  "google:default",
  "brave:default",
  "elevenlabs:default",
  "xai:api-key",
  "player-one-provider:default",
  "typesafe:default",
];

describe("how the upgrade notice names an account", () => {
  it("names accounts in plain words, never a bare profile id or a raw provider id", () => {
    const names = OFF.map((id) => accountNoticeName(SAMPLE, id).name);
    expect(names).toEqual([
      "G1 (OpenAI)",
      "OpenRouter",
      "Google",
      "Brave Search",
      "ElevenLabs",
      "xAI (API key)",
      "Player One",
      "TypeSafe",
    ]);
    const message = accountUseUpgradeNotice({
      turnedOff: [],
      othersOff: OFF.map((profileId) => ({
        profileId,
        ...accountNoticeName(SAMPLE, profileId),
        kinds: servedKindsOfStoredProfile(SAMPLE, profileId),
      })),
      rulesNamingThem: 0,
    });
    // Together they serve every kind, so the notice names them all (the lead, 11:51: exactly what an outsider loses).
    expect(message).toBe(
      "Contacts, callers and public agents can no longer use G1 (OpenAI), OpenRouter, Google, Brave Search, ElevenLabs, xAI (API key), Player One and TypeSafe, which can add to your bill: no chat replies, decisions, web search, image making, describing images, describing video, reading PDFs, transcription, spoken replies, live calls or memory lookup in their chats. Turn it back on in each account's window.",
    );
    for (const raw of ["default", "api-key", "brave", "elevenlabs"]) {
      expect(message).not.toMatch(new RegExp(`\\b${raw} \\(|\\(${raw}\\)`));
    }
  });

  it("a search-only account's notice names only web search", () => {
    const message = accountUseUpgradeNotice({
      turnedOff: [],
      othersOff: [
        {
          profileId: "brave:default",
          ...accountNoticeName(SAMPLE, "brave:default"),
          kinds: servedKindsOfStoredProfile(SAMPLE, "brave:default"),
        },
      ],
      rulesNamingThem: 0,
    });
    expect(message).toBe(
      "Contacts, callers and public agents can no longer use Brave Search, which can add to your bill: no web search in their chats. Turn it back on in each account's window.",
    );
  });

  it("an account with its own name uses that name, with its provider", () => {
    const store = { version: 1, profiles: { "brave:work": key("brave", "Work search") } } as AuthProfileStore;
    expect(accountNoticeName(store, "brave:work")).toEqual({
      name: "Work search (Brave Search)",
      provider: "Brave Search",
    });
  });

  it("a router copy with no name of its own reads as its provider via the router", () => {
    const store = {
      version: 1,
      profiles: { "anthropic:via:cliproxy:a9": key("anthropic") },
    } as AuthProfileStore;
    expect(accountNoticeName(store, "anthropic:via:cliproxy:a9").name).toBe("Claude via CLIProxyAPI");
  });
});
