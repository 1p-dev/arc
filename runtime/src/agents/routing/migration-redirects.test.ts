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
