import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearMigratedModelRefs,
  clearMigratedProfiles,
  deleteMigratedModelRef,
  deleteMigratedProfile,
  lookupMigratedModelRef,
  lookupMigratedProfile,
  pruneMigrationRedirects,
  readMigratedModelRefs,
  readMigratedProfiles,
  writeMigratedModelRefs,
  writeMigratedProfiles,
} from "./migration-redirects.js";
import { setRoutingDbPathForTests } from "./store.js";

let tempDir = "";

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "routing-migration-redirects-"));
  setRoutingDbPathForTests(join(tempDir, "routing.db"));
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  rmSync(tempDir, { recursive: true, force: true });
});

describe("migrated_profiles redirect table", () => {
  it("stores, reads, updates, deletes, and invalidates its revision cache cleanly", () => {
    expect(lookupMigratedProfile("cliproxy:a1")).toBeUndefined();

    expect(
      writeMigratedProfiles({
        "cliproxy:a1": "anthropic:via:cliproxy:a1",
        "cliproxy:a2": "google-antigravity:via:cliproxy:a2",
      }),
    ).toBe(2);

    expect(lookupMigratedProfile("cliproxy:a1")).toBe("anthropic:via:cliproxy:a1");
    expect(lookupMigratedProfile("cliproxy:a2")).toBe("google-antigravity:via:cliproxy:a2");
    expect(lookupMigratedProfile("anthropic:direct")).toBeUndefined();
    expect(readMigratedProfiles().size).toBe(2);

    // Updating refreshes cache via routingStoreRevision bump.
    writeMigratedProfiles([{ oldProfileId: "cliproxy:a1", newProfileId: "anthropic:via:cliproxy:a9" }]);
    expect(lookupMigratedProfile("cliproxy:a1")).toBe("anthropic:via:cliproxy:a9");

    expect(deleteMigratedProfile("cliproxy:a1")).toBe(true);
    expect(deleteMigratedProfile("cliproxy:a1")).toBe(false);
    expect(lookupMigratedProfile("cliproxy:a1")).toBeUndefined();

    clearMigratedProfiles();
    expect(readMigratedProfiles().size).toBe(0);
  });

  it("follows bounded multi-hop redirects and terminates safely on cycles", () => {
    writeMigratedProfiles({
      "cliproxy:a1": "cliproxy:a1-v2",
      "cliproxy:a1-v2": "anthropic:via:cliproxy:a1",
      "cycle:a": "cycle:b",
      "cycle:b": "cycle:a",
    });

    expect(lookupMigratedProfile("cliproxy:a1")).toBe("anthropic:via:cliproxy:a1");
    expect(lookupMigratedProfile("cycle:a")).toBe("cycle:b");
  });

  it("isolates cache across routing.db path switches", () => {
    writeMigratedProfiles({ "cliproxy:a1": "anthropic:via:cliproxy:a1" });
    expect(lookupMigratedProfile("cliproxy:a1")).toBe("anthropic:via:cliproxy:a1");

    setRoutingDbPathForTests(join(tempDir, "routing-second.db"));
    expect(lookupMigratedProfile("cliproxy:a1")).toBeUndefined();
  });
});

describe("migrated_model_refs redirect table", () => {
  it("stores and looks up unambiguous legacy cliproxy/<model> refs with provider case normalization", () => {
    expect(lookupMigratedModelRef("cliproxy/gemini-4-neon-xhigh")).toBeUndefined();

    writeMigratedModelRefs({
      "cliproxy/gemini-4-neon-xhigh": "google-antigravity/gemini-4-neon",
    });

    expect(lookupMigratedModelRef("cliproxy/gemini-4-neon-xhigh")).toBe("google-antigravity/gemini-4-neon");
    expect(lookupMigratedModelRef("CLIProxy/gemini-4-neon-xhigh")).toBe("google-antigravity/gemini-4-neon");
    expect(lookupMigratedModelRef("cliproxy/ambiguous-model")).toBeUndefined();
    expect(readMigratedModelRefs().get("cliproxy/gemini-4-neon-xhigh")).toBe("google-antigravity/gemini-4-neon");

    expect(deleteMigratedModelRef("cliproxy/gemini-4-neon-xhigh")).toBe(true);
    expect(lookupMigratedModelRef("cliproxy/gemini-4-neon-xhigh")).toBeUndefined();

    writeMigratedModelRefs({ "cliproxy/a": "anthropic/claude-opus-5-5" });
    clearMigratedModelRefs();
    expect(readMigratedModelRefs().size).toBe(0);
  });

  it("rejects malformed model refs without provider/model separator", () => {
    expect(() => writeMigratedModelRefs({ bare: "anthropic/claude-opus-5-5" })).toThrow(
      "invalid_migrated_model_ref_mapping",
    );
  });
});

describe("pruneMigrationRedirects (disconnect-time cleanup)", () => {
  it("prunes v2 payer-pinned, connection-scoped, prefixed, multi-hop, and v1 bare rows for removed accounts/providers", () => {
    writeMigratedProfiles({
      "cliproxy:a1": "anthropic:via:cliproxy:a1",
      "cliproxy:a1-legacy": "cliproxy:a1",
      "cliproxy:a8": "openai-codex:via:cliproxy:a8",
      "work-router:b1": "anthropic:via:cliproxy:b1",
    });
    writeMigratedModelRefs({
      "cliproxy/claude-haiku-5-5": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
      "cliproxy/a1/claude-haiku-5-5": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
      "cliproxy/claude-haiku-5-5@cliproxy:default": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
      "cliproxy/gpt-6-sol": "openai-codex/gpt-6-sol",
      "work-router/claude-haiku-5-5": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:b1",
    });

    const result = pruneMigrationRedirects({
      profileIds: ["cliproxy:default", "anthropic:via:cliproxy:a1", "openai-codex:via:cliproxy:a8"],
      providerIds: ["cliproxy"],
      liveProfileIds: new Set(["work-router:default", "anthropic:via:cliproxy:b1"]),
    });

    expect(result).toEqual({ profilesDeleted: 3, modelRefsDeleted: 4 });
    expect(lookupMigratedProfile("cliproxy:a1")).toBeUndefined();
    expect(lookupMigratedProfile("cliproxy:a1-legacy")).toBeUndefined();
    expect(lookupMigratedProfile("cliproxy:a8")).toBeUndefined();
    expect(lookupMigratedProfile("work-router:b1")).toBe("anthropic:via:cliproxy:b1");

    expect(lookupMigratedModelRef("cliproxy/claude-haiku-5-5")).toBeUndefined();
    expect(lookupMigratedModelRef("cliproxy/a1/claude-haiku-5-5")).toBeUndefined();
    expect(lookupMigratedModelRef("cliproxy/claude-haiku-5-5@cliproxy:default")).toBeUndefined();
    expect(lookupMigratedModelRef("cliproxy/gpt-6-sol")).toBeUndefined();
    expect(lookupMigratedModelRef("work-router/claude-haiku-5-5")).toBe(
      "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:b1",
    );
  });

  it("keeps redirects whose target profile is still live on another router or surviving account", () => {
    writeMigratedProfiles({
      "player-one-provider:trial-1": "player-one-trial:trial-1",
      "cliproxy:a1": "anthropic:via:cliproxy:a1",
      "cliproxy:a2": "anthropic:via:cliproxy:a2",
    });
    writeMigratedModelRefs({
      "cliproxy/claude-haiku-5-5@cliproxy:one": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
      "cliproxy/claude-haiku-5-5@cliproxy:two": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a2",
      "cliproxy/claude-opus-5-5": "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a2",
    });

    const result = pruneMigrationRedirects({
      profileIds: ["cliproxy:one", "anthropic:via:cliproxy:a1"],
      providerIds: ["player-one-provider"],
      liveProfileIds: new Set(["player-one-trial:trial-1", "cliproxy:two", "anthropic:via:cliproxy:a2"]),
    });

    expect(result).toEqual({ profilesDeleted: 1, modelRefsDeleted: 1 });
    expect(lookupMigratedProfile("player-one-provider:trial-1")).toBe("player-one-trial:trial-1");
    expect(lookupMigratedProfile("cliproxy:a2")).toBe("anthropic:via:cliproxy:a2");
    expect(lookupMigratedProfile("cliproxy:a1")).toBeUndefined();
    expect(lookupMigratedModelRef("cliproxy/claude-haiku-5-5@cliproxy:one")).toBeUndefined();
    expect(lookupMigratedModelRef("cliproxy/claude-haiku-5-5@cliproxy:two")).toBe(
      "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a2",
    );
    expect(lookupMigratedModelRef("cliproxy/claude-opus-5-5")).toBe(
      "anthropic/claude-opus-5-5@anthropic:via:cliproxy:a2",
    );
  });

  it("keeps v1 bare redirects when the target provider still has a live account, while pruning emptied targets (P2-1 / M3)", () => {
    writeMigratedModelRefs({
      "cliproxy/claude-sonnet-5-5": "anthropic/claude-sonnet-5-5",
      "cliproxy/claude-opus-5-5": "anthropic/claude-opus-5-5@anthropic:via:cliproxy:b1",
      "cliproxy/gpt-6-sol": "openai-codex/gpt-6-sol",
    });

    const result = pruneMigrationRedirects({
      providerIds: ["cliproxy"],
      liveProfileIds: new Set(["anthropic:direct", "anthropic:via:cliproxy:b1"]),
    });

    expect(result).toEqual({ profilesDeleted: 0, modelRefsDeleted: 1 });
    expect(lookupMigratedModelRef("cliproxy/claude-sonnet-5-5")).toBe("anthropic/claude-sonnet-5-5");
    expect(lookupMigratedModelRef("cliproxy/claude-opus-5-5")).toBe(
      "anthropic/claude-opus-5-5@anthropic:via:cliproxy:b1",
    );
    expect(lookupMigratedModelRef("cliproxy/gpt-6-sol")).toBeUndefined();
  });

  it("preserves player-one-trial profile redirects so Use this plan restores older sessions (P3-1)", () => {
    writeMigratedProfiles({
      "player-one-provider:plan-trial": "player-one-trial:plan-trial",
      "cliproxy:a1": "anthropic:via:cliproxy:a1",
    });

    const result = pruneMigrationRedirects({
      profileIds: ["player-one-trial:plan-trial", "anthropic:via:cliproxy:a1"],
      providerIds: ["player-one-trial", "cliproxy"],
      liveProfileIds: new Set(),
    });

    expect(result).toEqual({ profilesDeleted: 1, modelRefsDeleted: 0 });
    expect(lookupMigratedProfile("player-one-provider:plan-trial")).toBe("player-one-trial:plan-trial");
    expect(lookupMigratedProfile("cliproxy:a1")).toBeUndefined();
  });
});
