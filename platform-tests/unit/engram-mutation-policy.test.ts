import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { NativeEngramActiveTarget } from "../../runtime/src/engram/active-target.js";
import { MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY } from "../../runtime/src/memory-spaces/provider.js";
import type { EngramTargetBinding } from "../../runtime/src/engram/types.js";

import {
  assertEngramManifestWriteIsMonotonic,
  assertEngramMutationAllowed,
  type EngramMutationRequest,
} from "../../runtime/src/engram/mutation-policy.js";

function target(
  overrides: Partial<EngramTargetBinding> = {},
  pendingSnapshot: string[] = ["zone:user:user/fresh.md"],
): NativeEngramActiveTarget {
  return {
    slug: "test-memory",
    sessionKey: "agent:engram:sleep:test-memory:1",
    pendingSnapshot,
    targetBinding: {
      memoryId: "11111111-1111-4111-8111-111111111111",
      bindingVersion: 1,
      rootFingerprint: "fingerprint",
      workspaceId: "workspace-1",
      basePath: "memories/test-memory",
      foldSourceId: "fold:test-memory",
      foldProjectSlug: "test-memory",
      foldProjectId: "fold-project-id",
      foldEndpointUrl: "https://fold.invalid",
      layout: "two-zone",
      indexedRoot: "memory",
      excludedRoots: [],
      zones: [
        { path: "inbox", policy: "curated" },
        { path: "concepts", policy: "curated" },
        { path: "library", policy: "sharded" },
        { path: "user", policy: "organize-once" },
        { path: "user/legal", policy: "untouched" },
        { path: "archive", policy: "untouched" },
      ],
      ...overrides,
    },
  };
}

function expectAllowed(active: NativeEngramActiveTarget, request: EngramMutationRequest): void {
  expect(() => assertEngramMutationAllowed(active, request)).not.toThrow();
}

function expectDenied(active: NativeEngramActiveTarget, request: EngramMutationRequest): void {
  expect(() => assertEngramMutationAllowed(active, request)).toThrow(
    "engram_mutation_outside_sleep_policy",
  );
}

describe("Engram mutation policy", () => {
  it("lets a neutral new space establish taxonomy through its curated wildcard", () => {
    const active = target(
      {
        excludedRoots: ["memory/nested-space"],
        zones: [
          { path: "*", policy: "curated" },
          { path: "inbox", policy: "curated" },
          { path: "library", policy: "sharded" },
          { path: "private", policy: "untouched" },
        ],
      },
      ["inbox:first-note.md"],
    );

    expectAllowed(active, { kind: "write", path: "memory/unclassified/first-note.md" });
    expectAllowed(active, {
      kind: "move",
      path: "memory/inbox/first-note.md",
      destinationPath: "memory/people/first-note.md",
    });
    expectAllowed(active, { kind: "write", path: "memory/library/2026/source.md" });
    expectDenied(active, { kind: "write", path: "memory/private/secret.md" });
    expectDenied(active, { kind: "write", path: "memory/nested-space/private-note.md" });
    expectDenied(active, { kind: "delete", path: "memory/nested-space" });
    expectDenied(active, {
      kind: "move",
      path: "memory/inbox/first-note.md",
      destinationPath: "memory/nested-space/first-note.md",
    });
    expectDenied(active, {
      kind: "move",
      path: "memory/nested-space/first-note.md",
      destinationPath: "memory/people/first-note.md",
    });
    expectDenied(active, { kind: "write", path: "system/settings.json" });
    expectAllowed(active, { kind: "write", path: "SUMMARY.md" });
    expectAllowed(active, { kind: "edit", path: "SUMMARY.md" });
    expectDenied(active, { kind: "delete", path: "SUMMARY.md" });
    expectAllowed(active, { kind: "write", path: "RECALL.md" });
    expectAllowed(active, { kind: "edit", path: "RECALL.md" });
    expectDenied(active, { kind: "delete", path: "RECALL.md" });
    expectDenied(active, { kind: "write", path: "README.md" });
  });

  it("permits normal curation and mechanical sharding", () => {
    const active = target({}, ["zone:user:user/fresh.md", "inbox:note.md"]);

    expectAllowed(active, { kind: "write", path: "memory/concepts/topic.md" });
    expectAllowed(active, { kind: "edit", path: "memory/inbox/note.md" });
    expectAllowed(active, { kind: "delete", path: "memory/concepts/stale.md" });
    expectAllowed(active, {
      kind: "move",
      path: "memory/inbox/note.md",
      destinationPath: "memory/concepts/note.md",
    });
    expectAllowed(active, { kind: "write", path: "memory/library/2026/source.md" });
    expectAllowed(active, {
      kind: "move",
      path: "memory/library/source.md",
      destinationPath: "memory/library/2026/source.md",
    });
  });

  it("forbids mutating unadmitted or new inbox files, moving into the inbox, or bypassing via case variants (T-1212)", () => {
    const active = target(
      {
        zones: [
          { path: "*", policy: "curated" },
          { path: "inbox", policy: "curated" },
          { path: "concepts", policy: "curated" },
          { path: "library", policy: "sharded" },
        ],
      },
      ["inbox:admitted.md"],
    );

    expectAllowed(active, { kind: "write", path: "memory/inbox/admitted.md" });
    expectAllowed(active, { kind: "edit", path: "memory/inbox/admitted.md" });
    expectAllowed(active, { kind: "delete", path: "memory/inbox/admitted.md" });
    expectAllowed(active, {
      kind: "move",
      path: "memory/inbox/admitted.md",
      destinationPath: "memory/library/inbox/001/admitted.md",
    });

    expectDenied(active, { kind: "write", path: "memory/inbox/deferred.md" });
    expectDenied(active, { kind: "edit", path: "memory/inbox/deferred.md" });
    expectDenied(active, { kind: "write", path: "memory/inbox/new-item.md" });
    expectDenied(active, { kind: "delete", path: "memory/inbox/deferred.md" });
    expectDenied(active, {
      kind: "move",
      path: "memory/inbox/deferred.md",
      destinationPath: "memory/concepts/deferred.md",
    });
    expectDenied(active, {
      kind: "move",
      path: "memory/concepts/topic.md",
      destinationPath: "memory/inbox/deferred.md",
    });

    expectDenied(active, { kind: "delete", path: "memory/Inbox/deferred.md" });
    expectDenied(active, { kind: "write", path: "memory/Inbox/deferred.md" });
    expectDenied(active, { kind: "edit", path: "memory/Inbox/admitted.md" });
    expectDenied(active, {
      kind: "move",
      path: "memory/INBOX/deferred.md",
      destinationPath: "memory/concepts/deferred.md",
    });
    expectDenied(active, {
      kind: "move",
      path: "memory/concepts/topic.md",
      destinationPath: "memory/INBOX/new-item.md",
    });
    expectDenied(active, { kind: "delete-directory", path: "memory/Inbox" });
  });

  it("allows only write and edit for the root contracts", () => {
    const active = target();

    for (const path of ["RECALL.md", "READ.md", "WRITE.md", "NOTES.md"]) {
      expectAllowed(active, { kind: "write", path });
      expectAllowed(active, { kind: "edit", path });
      expectDenied(active, { kind: "delete", path });
      expectDenied(active, {
        kind: "move",
        path,
        destinationPath: "memory/concepts/contract.md",
      });
      expectDenied(active, {
        kind: "move",
        path: "memory/concepts/topic.md",
        destinationPath: path,
      });
    }
  });

  it("denies README, system, unknown, untouched and invalid paths", () => {
    const active = target();

    for (const path of [
      "README.md",
      "system/settings.json",
      "memory/unknown/file.md",
      "memory/archive/file.md",
      "memory/user/legal/contract.md",
    ]) {
      expectDenied(active, { kind: "write", path });
      expectDenied(active, { kind: "edit", path });
      expectDenied(active, { kind: "delete", path });
    }
    expect(() =>
      assertEngramMutationAllowed(active, { kind: "write", path: "../outside.md" }),
    ).toThrow("engram_mutation_path_invalid");
  });

  it("allows cleanup, but not an ordinary pass, to retire legacy memory indexes", () => {
    const legacy = target({
      layout: "legacy",
      indexedRoot: ".",
      zoneRootsExplicit: false,
      zones: [
        { path: "inbox", policy: "curated" },
        { path: "engram", policy: "curated" },
      ],
    });

    expectAllowed(legacy, { kind: "write", path: "memory.md" });
    expectAllowed(legacy, { kind: "edit", path: "memory.md" });
    expectDenied(legacy, { kind: "delete", path: "memory.md" });
    expectDenied(legacy, {
      kind: "move",
      path: "memory.md",
      destinationPath: "inbox/memory.md",
    });
    expectDenied(legacy, { kind: "delete", path: "engram/memory.md" });

    const cleanup = target(
      {
        layout: "legacy",
        indexedRoot: ".",
        zoneRootsExplicit: false,
        zones: [
          { path: "inbox", policy: "curated" },
          { path: "engram", policy: "curated" },
        ],
      },
      [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
    );
    expectAllowed(cleanup, { kind: "delete", path: "memory.md" });
    expectAllowed(cleanup, { kind: "delete", path: "engram/memory.md" });
    expectAllowed(cleanup, { kind: "delete", path: "engram/concepts/topic.md" }); // identity-scan-ok: synthetic Engram policy test path

    const wrappedCleanup = target(
      {
        layout: "legacy",
        indexedRoot: "engram",
        zoneRootsExplicit: false,
        zones: [
          { path: "inbox", policy: "curated" },
          { path: "concepts", policy: "curated" },
        ],
      },
      [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
    );
    expectAllowed(wrappedCleanup, { kind: "delete", path: "engram/memory.md" });
    expectDenied(target(), { kind: "write", path: "memory/memory.md" });
  });

  it("lets cleanup delete stale root-level Engram files from a two-zone space", () => {
    const ordinary = target();
    const cleanup = target({}, [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY]);

    for (const path of ["engram/memory.md", "engram/concepts/legacy-topic.md"]) { // identity-scan-ok: synthetic Engram policy test path
      expectDenied(ordinary, { kind: "delete", path });
      expectDenied(cleanup, { kind: "write", path });
      expectDenied(cleanup, { kind: "edit", path });
      expectAllowed(cleanup, { kind: "delete", path });
    }
    expectDenied(cleanup, {
      kind: "move",
      path: "engram/concepts/legacy-topic.md", // identity-scan-ok: synthetic Engram policy test path
      destinationPath: "memory/concepts/legacy-topic.md",
    });
  });

  it("lets organize-once move only fresh files within the same zone and update its manifest", () => {
    const active = target();

    expectAllowed(active, { kind: "write", path: "memory/user/.organized.json" });
    expectDenied(active, { kind: "edit", path: "memory/user/.organized.json" });
    expectDenied(active, { kind: "delete", path: "memory/user/.organized.json" });
    expectAllowed(active, {
      kind: "move",
      path: "memory/user/fresh.md",
      destinationPath: "memory/user/travel/fresh.md",
    });

    expectDenied(active, { kind: "write", path: "memory/user/fresh.md" });
    expectDenied(active, { kind: "edit", path: "memory/user/fresh.md" });
    expectDenied(active, { kind: "delete", path: "memory/user/fresh.md" });
    expectDenied(active, {
      kind: "move",
      path: "memory/user/settled.md",
      destinationPath: "memory/user/travel/settled.md",
    });
    expectDenied(active, {
      kind: "move",
      path: "memory/user/fresh.md",
      destinationPath: "memory/concepts/fresh.md",
    });
    expectDenied(active, {
      kind: "move",
      path: "memory/concepts/topic.md",
      destinationPath: "memory/user/topic.md",
    });
    expectDenied(active, {
      kind: "move",
      path: "memory/user/.organized.json",
      destinationPath: "memory/user/manifest-backup.json",
    });
    expectDenied(active, {
      kind: "move",
      path: "memory/user/fresh.md",
      destinationPath: "memory/user/.organized.json",
    });
  });

  it("checks both move endpoints and honours the deepest nested zone", () => {
    const active = target();

    expectDenied(active, {
      kind: "move",
      path: "memory/archive/source.md",
      destinationPath: "memory/concepts/source.md",
    });
    expectDenied(active, {
      kind: "move",
      path: "memory/concepts/source.md",
      destinationPath: "memory/archive/source.md",
    });
    expectDenied(active, {
      kind: "move",
      path: "memory/user/fresh.md",
      destinationPath: "memory/user/legal/fresh.md",
    });
    expectDenied(active, {
      kind: "move",
      path: "memory/concepts/source.md",
      destinationPath: "memory/unknown/source.md",
    });
  });

  it("requires append-only final paths and safely migrates a non-array manifest", () => {
    const root = mkdtempSync(join(tmpdir(), "engram-manifest-policy-"));
    const manifest = join(root, "memory", "user", ".organized.json");
    mkdirSync(join(root, "memory", "user"), { recursive: true });
    writeFileSync(
      manifest,
      JSON.stringify([
        "user/absent-history.md",
        { original: "user/present.md", filed: "user/topic/present.md" },
      ]),
    );
    writeFileSync(join(root, "memory", "user", "new.md"), "new\n");

    try {
      expect(() =>
        assertEngramManifestWriteIsMonotonic(
          target({}, ["zone:user:user/new.md"]),
          root,
          "memory/user/.organized.json",
          "not json",
        ),
      ).toThrow("engram_manifest_json_invalid");
      expect(() =>
        assertEngramManifestWriteIsMonotonic(
          target({}, ["zone:user:user/new.md"]),
          root,
          "memory/user/.organized.json",
          JSON.stringify([{ original: "user/present.md", filed: "user/topic/present.md" }]),
        ),
      ).toThrow("engram_manifest_history_removal");
      expect(() =>
        assertEngramManifestWriteIsMonotonic(
          target({}, ["zone:user:user/new.md"]),
          root,
          "memory/user/.organized.json",
          JSON.stringify([
            "user/absent-history.md",
            { original: "user/present.md", filed: "user/topic/present.md" },
            "user/new.md",
          ]),
        ),
      ).not.toThrow();

      mkdirSync(join(root, "memory", "user", "topic"), { recursive: true });
      writeFileSync(join(root, "memory", "user", "topic", "fresh.md"), "moved\n");
      expect(() =>
        assertEngramManifestWriteIsMonotonic(
          target({}, ["zone:user:user/fresh.md"]),
          root,
          "memory/user/.organized.json",
          JSON.stringify([
            "user/absent-history.md",
            { original: "user/present.md", filed: "user/topic/present.md" },
            "user/topic/fresh.md",
          ]),
        ),
      ).not.toThrow();
      expect(() =>
        assertEngramManifestWriteIsMonotonic(
          target({}, ["zone:user:user/fresh.md"]),
          root,
          "memory/user/.organized.json",
          JSON.stringify([
            "user/absent-history.md",
            { original: "user/present.md", filed: "user/topic/present.md" },
            { original: "user/fresh.md", filed: "user/topic/fresh.md" },
          ]),
        ),
      ).toThrow("engram_manifest_entry_invalid");

      mkdirSync(join(root, "memory", "concepts"), { recursive: true });
      writeFileSync(join(root, "memory", "concepts", "fresh.md"), "wrong zone\n");
      expect(() =>
        assertEngramManifestWriteIsMonotonic(
          target({}, ["zone:user:user/fresh.md"]),
          root,
          "memory/user/.organized.json",
          JSON.stringify([
            "user/absent-history.md",
            { original: "user/present.md", filed: "user/topic/present.md" },
            "concepts/fresh.md",
          ]),
        ),
      ).toThrow("engram_manifest_destination_outside_zone");

      writeFileSync(join(root, "memory", "user", "fresh.md"), "not moved\n");
      expect(() =>
        assertEngramManifestWriteIsMonotonic(
          target({}, ["zone:user:user/fresh.md"]),
          root,
          "memory/user/.organized.json",
          JSON.stringify([
            "user/absent-history.md",
            { original: "user/present.md", filed: "user/topic/present.md" },
            "user/topic/fresh.md",
          ]),
        ),
      ).toThrow("engram_manifest_move_not_proven");

      mkdirSync(join(root, "memory", "user", "legal"), { recursive: true });
      writeFileSync(join(root, "memory", "user", "legal", "private.md"), "private\n");
      symlinkSync(
        join(root, "memory", "user", "legal", "private.md"),
        join(root, "memory", "user", "linked.md"),
        "file",
      );
      expect(() =>
        assertEngramManifestWriteIsMonotonic(
          target({}, ["zone:user:user/link-source.md"]),
          root,
          "memory/user/.organized.json",
          JSON.stringify([
            "user/absent-history.md",
            { original: "user/present.md", filed: "user/topic/present.md" },
            "user/linked.md",
          ]),
        ),
      ).toThrow("engram_manifest_destination_invalid");

      const legacyValue = { files: ["user/legacy.md"], version: 1 };
      writeFileSync(manifest, JSON.stringify(legacyValue));
      expect(() =>
        assertEngramManifestWriteIsMonotonic(
          target({}, ["zone:user:user/new.md"]),
          root,
          "memory/user/.organized.json",
          JSON.stringify([legacyValue, "user/new.md"]),
        ),
      ).not.toThrow();
      expect(() =>
        assertEngramManifestWriteIsMonotonic(
          target({}, ["zone:user:user/new.md"]),
          root,
          "memory/user/.organized.json",
          JSON.stringify(["user/new.md"]),
        ),
      ).toThrow("engram_manifest_history_removal");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
