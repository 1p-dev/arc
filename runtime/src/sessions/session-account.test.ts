import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeMigratedProfiles } from "../agents/routing/migration-redirects.js";
import { setRoutingDbPathForTests } from "../agents/routing/store.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { saveSessionStore } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { settleOffPathEntryWrites } from "./off-path-entry-writes.js";
import {
  harnessAccountsOf,
  redirectMigratedSessionAccount,
  resolveSessionAccount,
  withHarnessAccount,
} from "./session-account.js";

// Account placement part 3: every session's account is on record, and one reader says which it is. The row's override
// (the placer's or the operator's pick), else the harness endpoint's pin, else the account the last request went out on.

function lastTurn(authProfileId?: string, startedAt = 1_000): SessionEntry["lastTurn"] {
  return {
    sessionId: "s",
    turn: {},
    request: {
      startedAt,
      provider: "anthropic",
      model: "claude-x",
      promptTokens: 10,
      ...(authProfileId ? { authProfileId } : {}),
    },
  };
}

describe("the session's account", () => {
  it("is the row's override when one is set, with how it was set", () => {
    expect(
      resolveSessionAccount({
        authProfileOverride: "anthropic:d2",
        authProfileOverrideSource: "user",
        lastTurn: lastTurn("anthropic:d2"),
      }),
    ).toEqual({ profileId: "anthropic:d2", source: "override-user" });
    expect(resolveSessionAccount({ authProfileOverride: "anthropic:d2", authProfileOverrideSource: "auto" })).toEqual({
      profileId: "anthropic:d2",
      source: "override-auto",
    });
    // An override with no source is the runtime's own pick.
    expect(resolveSessionAccount({ authProfileOverride: "anthropic:d2" })).toEqual({
      profileId: "anthropic:d2",
      source: "override-auto",
    });
  });

  // T-15b94974f8f3: the record names the account that served the last turn, and keeps the override (the next turn's
  // first try) beside it.
  it("names the account a model fallback to another provider served, with the auto override beside it", () => {
    const entry = {
      sessionId: "s",
      authProfileOverride: "player-one-provider:default",
      authProfileOverrideSource: "auto",
      lastTurn: lastTurn("anthropic:d4"),
    };
    expect(resolveSessionAccount(entry)).toEqual({
      profileId: "anthropic:d4",
      source: "last-turn",
      override: { profileId: "player-one-provider:default", source: "override-auto" },
    });
    // A reader that names the override's provider still gets the override: the next turn on it starts there.
    expect(resolveSessionAccount(entry, "player-one-provider")).toEqual({
      profileId: "player-one-provider:default",
      source: "override-auto",
    });
  });

  it("names the account a user's pin yielded to at a limit, keeping the pin beside it", () => {
    const entry = {
      authProfileOverride: "anthropic:d2",
      authProfileOverrideSource: "user",
      lastTurn: lastTurn("anthropic:d4"),
    };
    expect(resolveSessionAccount(entry)).toEqual({
      profileId: "anthropic:d4",
      source: "last-turn",
      override: { profileId: "anthropic:d2", source: "override-user" },
    });
    // The provider-named readers (the compactors) still read the pin; whoami asks for the served account first.
    expect(resolveSessionAccount(entry, "anthropic")).toEqual({ profileId: "anthropic:d2", source: "override-user" });
    expect(resolveSessionAccount(entry, "anthropic", { servedFirst: true })).toEqual({
      profileId: "anthropic:d4",
      source: "last-turn",
      override: { profileId: "anthropic:d2", source: "override-user" },
    });
    // servedFirst for another provider than the override's: the override does not apply, so no override beside.
    expect(
      resolveSessionAccount({ ...entry, authProfileOverride: "openai-codex:a" }, "anthropic", { servedFirst: true }),
    ).toEqual({ profileId: "anthropic:d4", source: "last-turn" });
  });

  it("matches the last request's provider by its auth alias", () => {
    const entry = {
      lastTurn: { ...lastTurn("z-ai:work"), request: { ...lastTurn("z-ai:work")!.request, provider: "z-ai" } },
    };
    expect(resolveSessionAccount(entry, "zai")).toEqual({ profileId: "z-ai:work", source: "last-turn" });
  });

  it("keeps the override when the last request was another transcript's or named no account", () => {
    const entry = { authProfileOverride: "anthropic:d2", authProfileOverrideSource: "auto" };
    expect(resolveSessionAccount({ ...entry, sessionId: "new", lastTurn: lastTurn("openai-codex:a") })).toEqual({
      profileId: "anthropic:d2",
      source: "override-auto",
    });
    expect(resolveSessionAccount({ ...entry, lastTurn: lastTurn(undefined) })).toEqual({
      profileId: "anthropic:d2",
      source: "override-auto",
    });
  });

  it("ignores an override that belongs to another provider when a provider is requested", () => {
    const entry = {
      authProfileOverride: "anthropic:d2",
      authProfileOverrideSource: "user",
      harnessAccounts: {
        "openai-codex": { profileId: "openai-codex:a", at: 9 },
      },
      lastTurn: lastTurn("anthropic:d4"),
    };
    // Matching provider (case-insensitive and alias-normalised) keeps the override.
    expect(resolveSessionAccount(entry, "Anthropic")).toEqual({
      profileId: "anthropic:d2",
      source: "override-user",
    });
    expect(resolveSessionAccount({ authProfileOverride: "z-ai:work" }, "zai")).toEqual({
      profileId: "z-ai:work",
      source: "override-auto",
    });
    // Another provider skips the override and falls through to harness-pin / last-turn / undefined.
    expect(resolveSessionAccount(entry, "openai-codex")).toEqual({
      profileId: "openai-codex:a",
      source: "harness-pin",
    });
    expect(
      resolveSessionAccount(
        {
          authProfileOverride: "openai-codex:a",
          lastTurn: lastTurn("anthropic:d4"),
        },
        "anthropic",
      ),
    ).toEqual({
      profileId: "anthropic:d4",
      source: "last-turn",
    });
    expect(resolveSessionAccount(entry, "google")).toBeUndefined();
    // A legacy override id with no provider prefix stays untouched.
    expect(resolveSessionAccount({ authProfileOverride: "custom-profile" }, "openai-codex")).toEqual({
      profileId: "custom-profile",
      source: "override-auto",
    });
  });

  it("is the account the last request went out on, for a spawned session with no override", () => {
    expect(resolveSessionAccount({ lastTurn: lastTurn("anthropic:d2") })).toEqual({
      profileId: "anthropic:d2",
      source: "last-turn",
    });
  });

  it("is the harness endpoint's pin for the provider, before the last request", () => {
    const entry = {
      harnessAccounts: {
        anthropic: { profileId: "anthropic:d4", at: 5 },
        "openai-codex": { profileId: "openai-codex:a", at: 9 },
      },
      lastTurn: lastTurn("anthropic:d2"),
    };
    expect(resolveSessionAccount(entry, "Anthropic")).toEqual({ profileId: "anthropic:d4", source: "harness-pin" });
    expect(resolveSessionAccount(entry, "openai-codex")).toEqual({
      profileId: "openai-codex:a",
      source: "harness-pin",
    });
    // No provider named: the pin written last.
    expect(resolveSessionAccount(entry)).toEqual({ profileId: "openai-codex:a", source: "harness-pin" });
    // A provider the harness has no pin for falls to the last request, when that request went to it.
    expect(resolveSessionAccount({ lastTurn: entry.lastTurn }, "anthropic")).toEqual({
      profileId: "anthropic:d2",
      source: "last-turn",
    });
    expect(resolveSessionAccount(entry, "google")).toBeUndefined();
  });

  it("ignores a last request recorded for another transcript of the session", () => {
    expect(resolveSessionAccount({ sessionId: "new", lastTurn: lastTurn("anthropic:d2") })).toBeUndefined();
    expect(resolveSessionAccount({ sessionId: "s", lastTurn: lastTurn("anthropic:d2") })).toEqual({
      profileId: "anthropic:d2",
      source: "last-turn",
    });
  });

  it("is nothing when the row records none, and ignores malformed values", () => {
    expect(resolveSessionAccount(undefined)).toBeUndefined();
    expect(resolveSessionAccount({})).toBeUndefined();
    expect(resolveSessionAccount({ lastTurn: lastTurn(undefined) })).toBeUndefined();
    expect(
      resolveSessionAccount({
        authProfileOverride: "  ",
        harnessAccounts: { anthropic: { profileId: 7, at: "x" } } as never,
        lastTurn: { request: "broken" } as never,
      }),
    ).toBeUndefined();
  });
});

describe("the harness pin on the row", () => {
  it("reads only well-formed entries, by lowercased provider", () => {
    expect(
      harnessAccountsOf({
        harnessAccounts: {
          Anthropic: { profileId: "anthropic:d4", at: 5 },
          bad: { profileId: "" },
          worse: "x",
        } as never,
      }),
    ).toEqual({ anthropic: { profileId: "anthropic:d4", at: 5 } });
    expect(
      harnessAccountsOf({
        harnessAccounts: {
          anthropic: { profileId: "d1", at: 5, conversation: "c-a" },
          openai: { profileId: "c1", at: 6, conversation: 42 },
        } as never,
      }),
    ).toEqual({ anthropic: { profileId: "d1", at: 5, conversation: "c-a" }, openai: { profileId: "c1", at: 6 } });
    expect(harnessAccountsOf({ harnessAccounts: [] as never })).toEqual({});
    expect(harnessAccountsOf(undefined)).toEqual({});
  });

  it("sets one provider's pin and keeps the others; clearing leaves none behind", () => {
    const entry = { harnessAccounts: { "openai-codex": { profileId: "openai-codex:a", at: 1 } } };
    expect(withHarnessAccount(entry, "Anthropic", { profileId: "anthropic:d4", at: 2 })).toEqual({
      "openai-codex": { profileId: "openai-codex:a", at: 1 },
      anthropic: { profileId: "anthropic:d4", at: 2 },
    });
    expect(withHarnessAccount(entry, "openai-codex", undefined)).toBeUndefined();
  });
});

describe("lazy single-session redirect via migrated_profiles", () => {
  const tempDirs: string[] = [];

  function withRoutingDb(): string {
    const dir = mkdtempSync(join(tmpdir(), "session-account-redirect-"));
    tempDirs.push(dir);
    setRoutingDbPathForTests(join(dir, "routing.db"));
    return dir;
  }

  afterEach(async () => {
    await settleOffPathEntryWrites();
    setRoutingDbPathForTests(null);
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("lazily resolves and rewrites migrated authProfileOverride and harnessAccounts on a single session", async () => {
    const dir = withRoutingDb();
    writeMigratedProfiles({
      "cliproxy:a1": "anthropic:via:cliproxy:a1",
      "cliproxy:a2": "openai-codex:via:cliproxy:a2",
    });

    const storePath = join(dir, "sessions.json");
    const sessionKey = "agent:main:aa:chat-redirect";
    const entry: SessionEntry = {
      sessionId: "s-1",
      updatedAt: 100,
      authProfileOverride: "cliproxy:a1",
      authProfileOverrideSource: "user",
      harnessAccounts: {
        cliproxy: { profileId: "cliproxy:a2", at: 50 },
      },
    };
    await saveSessionStore(storePath, { [sessionKey]: entry });

    const resolved = resolveSessionAccount(entry, "anthropic", { storePath, sessionKey });
    expect(resolved).toEqual({
      profileId: "anthropic:via:cliproxy:a1",
      source: "override-user",
    });
    expect(entry.authProfileOverride).toBe("anthropic:via:cliproxy:a1");
    expect(entry.harnessAccounts).toEqual({
      "openai-codex": { profileId: "openai-codex:via:cliproxy:a2", at: 50 },
    });

    await settleOffPathEntryWrites();
    const persisted = SessionStore.get(storePath, sessionKey);
    expect(persisted?.authProfileOverride).toBe("anthropic:via:cliproxy:a1");
    expect(persisted?.harnessAccounts).toEqual({
      "openai-codex": { profileId: "openai-codex:via:cliproxy:a2", at: 50 },
    });
  });

  it("redirects harnessAccounts on provider-specific lookup even without store persistence", () => {
    withRoutingDb();
    writeMigratedProfiles({
      "cliproxy:a1": "anthropic:via:cliproxy:a1",
    });

    const entry = {
      harnessAccounts: {
        cliproxy: { profileId: "cliproxy:a1", at: 20 },
      },
    };
    expect(resolveSessionAccount(entry, "anthropic")).toEqual({
      profileId: "anthropic:via:cliproxy:a1",
      source: "harness-pin",
    });
    expect(entry.harnessAccounts).toEqual({
      anthropic: { profileId: "anthropic:via:cliproxy:a1", at: 20 },
    });
  });

  it("preserves concurrent operator updates via compare-and-swap when persisting a lazy redirect", async () => {
    const dir = withRoutingDb();
    writeMigratedProfiles({
      "cliproxy:a1": "anthropic:via:cliproxy:a1",
    });

    const storePath = join(dir, "sessions.json");
    const sessionKey = "agent:main:aa:chat-cas";
    // Store already moved to a newer direct account before the stale row's lazy write runs.
    await saveSessionStore(storePath, {
      [sessionKey]: {
        sessionId: "s-2",
        updatedAt: 200,
        authProfileOverride: "anthropic:direct",
        authProfileOverrideSource: "user",
      },
    });

    const staleRow = {
      authProfileOverride: "cliproxy:a1",
      authProfileOverrideSource: "user",
    };
    expect(redirectMigratedSessionAccount({ entry: staleRow, storePath, sessionKey })).toBe(true);
    await settleOffPathEntryWrites();

    const persisted = SessionStore.get(storePath, sessionKey);
    expect(persisted?.authProfileOverride).toBe("anthropic:direct");
  });

  it("handles frozen rows cleanly without throwing while returning the redirected profile ID", () => {
    withRoutingDb();
    writeMigratedProfiles({ "cliproxy:a1": "anthropic:via:cliproxy:a1" });
    const frozen = Object.freeze({ authProfileOverride: "cliproxy:a1", authProfileOverrideSource: "auto" as const });
    expect(resolveSessionAccount(frozen, "anthropic")).toEqual({
      profileId: "anthropic:via:cliproxy:a1",
      source: "override-auto",
    });
  });
});
