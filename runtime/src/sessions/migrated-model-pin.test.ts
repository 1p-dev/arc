import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeMigratedModelRefs, writeMigratedProfiles } from "../agents/routing/migration-redirects.js";
import { setRoutingDbPathForTests } from "../agents/routing/store.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { saveSessionStore } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { redirectMigratedSessionModelPin, resolveMigratedSessionModelPin } from "./migrated-model-pin.js";
import { settleOffPathEntryWrites } from "./off-path-entry-writes.js";

let tempDir = "";

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "migrated-model-pin-"));
  setRoutingDbPathForTests(join(tempDir, "routing.db"));
});

afterEach(async () => {
  await settleOffPathEntryWrites();
  setRoutingDbPathForTests(null);
  rmSync(tempDir, { recursive: true, force: true });
});

function makeEntry(overrides: Partial<SessionEntry>): SessionEntry {
  return {
    sessionId: "sess-1",
    updatedAt: 1000,
    ...overrides,
  };
}

describe("migrated session model-pin lazy redirect", () => {
  it("redirects split providerOverride/modelOverride pins in memory and persists that single session", async () => {
    writeMigratedModelRefs({
      "cliproxy/gemini-4-neon-xhigh": "google-antigravity/gemini-4-neon",
    });

    const storePath = join(tempDir, "sessions.json");
    const sessionKey = "agent:main:aa:chat-1";
    const entry = makeEntry({
      providerOverride: "cliproxy",
      modelOverride: "gemini-4-neon-xhigh",
    });
    await saveSessionStore(storePath, { [sessionKey]: entry });

    const changed = redirectMigratedSessionModelPin({ entry, storePath, sessionKey });
    expect(changed).toBe(true);
    expect(entry.providerOverride).toBe("google-antigravity");
    expect(entry.modelOverride).toBe("gemini-4-neon");

    await settleOffPathEntryWrites();
    const persisted = SessionStore.get(storePath, sessionKey);
    expect(persisted?.providerOverride).toBe("google-antigravity");
    expect(persisted?.modelOverride).toBe("gemini-4-neon");
  });

  it("tells the chat, on its row too, when its model leaves a router's plain connection for one of its accounts", async () => {
    writeMigratedModelRefs({
      "cliproxy/gemini-4-neon": "google-antigravity/gemini-4-neon@google-antigravity:via:cliproxy:a8",
    });
    writeMigratedProfiles({ "cliproxy:a8": "google-antigravity:via:cliproxy:a8" });
    const storePath = join(tempDir, "sessions.json");
    const sessionKey = "agent:main:aa:chat-plain";
    const entry = makeEntry({ providerOverride: "cliproxy", modelOverride: "gemini-4-neon" });
    await saveSessionStore(storePath, { [sessionKey]: entry });
    expect(redirectMigratedSessionModelPin({ entry, storePath, sessionKey, hasProfile: () => true })).toBe(true);
    await settleOffPathEntryWrites();
    const notice = { oldModel: "cliproxy/gemini-4-neon", newModel: "google-antigravity/gemini-4-neon" };
    expect(entry.repinNotice).toMatchObject(notice);
    expect(SessionStore.get(storePath, sessionKey)?.repinNotice).toEqual(entry.repinNotice);

    // The same account under its new id is no move: nothing to tell.
    const sameAccount = makeEntry({ providerOverride: "cliproxy", modelOverride: "gemini-4-neon@cliproxy:a8" });
    expect(redirectMigratedSessionModelPin({ entry: sameAccount, hasProfile: () => true })).toBe(true);
    expect(sameAccount.repinNotice).toBeUndefined();
  });

  it("preserves combined provider/model shape when providerOverride is absent", () => {
    writeMigratedModelRefs({
      "cliproxy/gemini-4-neon-xhigh": "google-antigravity/gemini-4-neon",
    });

    const entry = makeEntry({ modelOverride: "cliproxy/gemini-4-neon-xhigh" });
    expect(redirectMigratedSessionModelPin({ entry })).toBe(true);
    expect(entry.providerOverride).toBeUndefined();
    expect(entry.modelOverride).toBe("google-antigravity/gemini-4-neon");
  });

  it("leaves unmapped or ambiguous pins untouched", () => {
    writeMigratedModelRefs({
      "cliproxy/gemini-4-neon-xhigh": "google-antigravity/gemini-4-neon",
    });

    const entry = makeEntry({ providerOverride: "cliproxy", modelOverride: "claude-opus-5-5" });
    expect(resolveMigratedSessionModelPin(entry)).toBeUndefined();
    expect(redirectMigratedSessionModelPin({ entry })).toBe(false);
    expect(entry.providerOverride).toBe("cliproxy");
    expect(entry.modelOverride).toBe("claude-opus-5-5");
  });

  it("does not overwrite a newer pin written concurrently before the compare-and-swap lands", async () => {
    writeMigratedModelRefs({
      "cliproxy/gemini-4-neon-xhigh": "google-antigravity/gemini-4-neon",
    });

    const storePath = join(tempDir, "sessions.json");
    const sessionKey = "agent:main:aa:chat-2";
    // Store already has an operator pick different from the stale in-memory entry.
    await saveSessionStore(storePath, {
      [sessionKey]: makeEntry({ providerOverride: "anthropic", modelOverride: "claude-sonnet-5" }),
    });

    const staleEntry = makeEntry({
      providerOverride: "cliproxy",
      modelOverride: "gemini-4-neon-xhigh",
    });
    expect(redirectMigratedSessionModelPin({ entry: staleEntry, storePath, sessionKey })).toBe(true);

    await settleOffPathEntryWrites();
    const persisted = SessionStore.get(storePath, sessionKey);
    expect(persisted?.providerOverride).toBe("anthropic");
    expect(persisted?.modelOverride).toBe("claude-sonnet-5");
  });

  it("preserves trailing thinking levels, carries payer-pinned @profile, and never drops a parent pin to bare", () => {
    writeMigratedProfiles({
      "cliproxy:a1": "anthropic:via:cliproxy:a1",
      "cliproxy:a8": "google-antigravity:via:cliproxy:a8",
    });
    writeMigratedModelRefs({
      "cliproxy/gemini-4-neon-xhigh": "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8",
      "cliproxy/gemini-4-neon-xhigh@cliproxy:default":
        "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8",
      "cliproxy/claude-opus-5-5": "google-antigravity/claude-opus-5-5@google-antigravity:via:cliproxy:a8",
      "cliproxy/a1/claude-opus-5-5": "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1",
      // Legacy bare row without `@profileId` (e.g. from v1 before v2 upgrade)
      "cliproxy/legacy-bare": "anthropic/legacy-bare",
    });

    const liveProfiles = new Set(["anthropic:via:cliproxy:a1", "google-antigravity:via:cliproxy:a8"]);
    const hasProfile = (id: string) => liveProfiles.has(id);

    const combined = makeEntry({ modelOverride: "cliproxy/gemini-4-neon-xhigh@cliproxy:a8[high]" });
    expect(redirectMigratedSessionModelPin({ entry: combined, hasProfile })).toBe(true);
    expect(combined.modelOverride).toBe(
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
    );

    // Explicit migrated `@cliproxy:a1` narrows a multi-upstream pooled pin to `a1`'s upstream provider.
    const pinnedToA1 = makeEntry({ providerOverride: "cliproxy", modelOverride: "claude-opus-5-5@cliproxy:a1[xhigh]" });
    expect(redirectMigratedSessionModelPin({ entry: pinnedToA1, hasProfile })).toBe(true);
    expect(pinnedToA1.providerOverride).toBe("anthropic");
    expect(pinnedToA1.modelOverride).toBe("claude-opus-5-5@anthropic:via:cliproxy:a1[xhigh]");

    // Unpinned router session pin carries `@<viaProfileId>` so same-upstream direct keys are excluded.
    const unpinnedRouter = makeEntry({ providerOverride: "cliproxy", modelOverride: "claude-opus-5-5[high]" });
    expect(redirectMigratedSessionModelPin({ entry: unpinnedRouter, hasProfile })).toBe(true);
    expect(unpinnedRouter.providerOverride).toBe("google-antigravity");
    expect(unpinnedRouter.modelOverride).toBe("claude-opus-5-5@google-antigravity:via:cliproxy:a8[high]");

    // Explicit parent-connection `@cliproxy:default` resolves to that connection's `:via:` profile (never bare).
    const parentPinned = makeEntry({ modelOverride: "cliproxy/gemini-4-neon-xhigh@cliproxy:default[high]" });
    expect(redirectMigratedSessionModelPin({ entry: parentPinned, hasProfile })).toBe(true);
    expect(parentPinned.modelOverride).toBe(
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
    );

    // Explicit parent-connection pin for a different connection (`@cliproxy:other`) with no mapping stays untouched.
    const otherParentPinned = makeEntry({ modelOverride: "cliproxy/gemini-4-neon-xhigh@cliproxy:other[high]" });
    expect(redirectMigratedSessionModelPin({ entry: otherParentPinned, hasProfile })).toBe(false);
    expect(otherParentPinned.modelOverride).toBe("cliproxy/gemini-4-neon-xhigh@cliproxy:other[high]");

    // Legacy bare row with an explicit parent-connection pin stays untouched rather than widening payers.
    const bareParentPinned = makeEntry({ modelOverride: "cliproxy/legacy-bare@cliproxy:default[high]" });
    expect(redirectMigratedSessionModelPin({ entry: bareParentPinned, hasProfile })).toBe(false);
    expect(bareParentPinned.modelOverride).toBe("cliproxy/legacy-bare@cliproxy:default[high]");
  });

  it("inspects entry.authProfileOverride on legacy sessions so router connections never cross", () => {
    writeMigratedModelRefs({
      "cliproxy/claude-opus-5-5": "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1",
      "cliproxy/claude-opus-5-5@cliproxy:default": "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a1",
      "cliproxy/claude-opus-5-5@cliproxy:work": "anthropic/claude-opus-5-5@anthropic:via:cliproxy-work:w1",
    });
    const hasProfile = (id: string) => id === "anthropic:via:cliproxy:a1" || id === "anthropic:via:cliproxy-work:w1";

    // Legacy split pin where `sessions.patch` stored the router connection in `authProfileOverride`.
    const workEntry = makeEntry({
      providerOverride: "cliproxy",
      modelOverride: "claude-opus-5-5",
      authProfileOverride: "cliproxy:work",
      authProfileOverrideSource: "user",
    });
    expect(redirectMigratedSessionModelPin({ entry: workEntry, hasProfile })).toBe(true);
    expect(workEntry.providerOverride).toBe("anthropic");
    expect(workEntry.modelOverride).toBe("claude-opus-5-5@anthropic:via:cliproxy-work:w1");
    expect(workEntry.authProfileOverride).toBeUndefined();
    expect(workEntry.authProfileOverrideSource).toBeUndefined();

    // Unmapped router connection in `authProfileOverride` stays untouched — never falls back to `cliproxy:default`.
    const unmappedEntry = makeEntry({
      providerOverride: "cliproxy",
      modelOverride: "claude-opus-5-5",
      authProfileOverride: "cliproxy:other",
      authProfileOverrideSource: "user",
    });
    expect(redirectMigratedSessionModelPin({ entry: unmappedEntry, hasProfile })).toBe(false);
    expect(unmappedEntry.providerOverride).toBe("cliproxy");
    expect(unmappedEntry.modelOverride).toBe("claude-opus-5-5");
    expect(unmappedEntry.authProfileOverride).toBe("cliproxy:other");
  });

  it("skips stale redirects whose target @profile no longer exists and keeps the pin on its own connection", () => {
    writeMigratedProfiles({
      "cliproxy:a1": "anthropic:via:cliproxy:a1",
    });
    writeMigratedModelRefs({
      "cliproxy/claude-haiku-5-5": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
      "cliproxy/claude-haiku-5-5@cliproxy:default": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
      "cliproxy/a1/claude-haiku-5-5": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
    });

    const missing = () => false;
    const splitEntry = makeEntry({ providerOverride: "cliproxy", modelOverride: "claude-haiku-5-5" });
    expect(redirectMigratedSessionModelPin({ entry: splitEntry, hasProfile: missing })).toBe(false);
    expect(splitEntry.providerOverride).toBe("cliproxy");
    expect(splitEntry.modelOverride).toBe("claude-haiku-5-5");

    const parentEntry = makeEntry({ modelOverride: "cliproxy/claude-haiku-5-5@cliproxy:default" });
    expect(redirectMigratedSessionModelPin({ entry: parentEntry, hasProfile: missing })).toBe(false);
    expect(parentEntry.modelOverride).toBe("cliproxy/claude-haiku-5-5@cliproxy:default");

    const legacyViaEntry = makeEntry({ providerOverride: "cliproxy", modelOverride: "claude-haiku-5-5@cliproxy:a1" });
    expect(redirectMigratedSessionModelPin({ entry: legacyViaEntry, hasProfile: missing })).toBe(false);
    expect(legacyViaEntry.providerOverride).toBe("cliproxy");
    expect(legacyViaEntry.modelOverride).toBe("claude-haiku-5-5@cliproxy:a1");

    // Once the target profile actually exists, the redirect applies normally.
    const live = (id: string) => id === "anthropic:via:cliproxy:a1";
    expect(redirectMigratedSessionModelPin({ entry: splitEntry, hasProfile: live })).toBe(true);
    expect(splitEntry.providerOverride).toBe("anthropic");
    expect(splitEntry.modelOverride).toBe("claude-haiku-5-5@anthropic:via:cliproxy:a1");
  });
});
