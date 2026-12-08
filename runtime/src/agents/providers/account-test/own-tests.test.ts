import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../../config/config.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../../plugins/runtime.js";
import { findProviderOwnTest } from "./own-tests.js";

// mai (roll 69): the active registry holds no search provider, and its fallback reads the allowlist strictly.
vi.mock("../../../plugins/web-search-providers.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../plugins/web-search-providers.runtime.js")>()),
  resolveRuntimeWebSearchProviders: () => [],
}));
// No plugin is loaded from disk here: the bundled builders and the bundled search registrations are what is read.
vi.mock("../../../plugins/loader.js", async () => {
  const { createEmptyPluginRegistry: empty } = await import("../../../plugins/registry-empty.js");
  return { loadPlayerOnePlugins: () => empty() };
});

/** A `plugins.allow` like mai's, naming none of the providers whose tests are looked for. */
const RESTRICTIVE: PlayerOneConfig = {
  plugins: { allow: ["acpx", "player-one-models", "email", "voice-call", "nostr"] },
};

beforeEach(() => {
  setActivePluginRegistry(createEmptyPluginRegistry(), "account-test-own-tests");
});
afterEach(() => {
  resetPluginRuntimeStateForTest();
});

describe("a provider's own test is found as its runtime finds it, under a plugin allowlist that leaves it out", () => {
  it.each([
    // web search: plugins the allowlist filters, found with web search's own compatibility
    "brave",
    "exa",
    "tavily",
    "firecrawl",
    // voice, transcription and images: bundled builders
    "elevenlabs",
    "deepgram",
    "groq",
    "fal",
    // the platform's own transcriber (T-1207): before, its Test fell to the address check, which has no address
    "player-one-voice",
    // no plugin: the core's own (decisions, embeddings)
    "typesafe",
    "voyage",
  ])("%s", (provider) => {
    expect(findProviderOwnTest(provider, RESTRICTIVE)).toEqual(expect.any(Function));
  });

  it("finds none for a search plugin the operator denied or switched off, as a search would not run on it", () => {
    expect(findProviderOwnTest("brave", { plugins: { ...RESTRICTIVE.plugins, deny: ["brave"] } })).toBeUndefined();
    expect(
      findProviderOwnTest("brave", { plugins: { ...RESTRICTIVE.plugins, entries: { brave: { enabled: false } } } }),
    ).toBeUndefined();
  });

  it("finds none for a chat provider, whose Test is a chat", () => {
    expect(findProviderOwnTest("anthropic", RESTRICTIVE)).toBeUndefined();
  });
});
