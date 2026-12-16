import { describe, expect, it } from "vitest";
import { MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY } from "../memory-spaces/provider.js";
import type { NativeEngramActiveTarget } from "./active-target.js";
import { assertEngramMutationAllowed, type EngramMutationRequest } from "./mutation-policy.js";
import type { EngramTargetBinding } from "./types.js";

type DirectoryMutation = Extract<EngramMutationRequest, { kind: "create-directory" | "delete-directory" }>;

function activeTarget(overrides: Partial<EngramTargetBinding> = {}): NativeEngramActiveTarget {
  return {
    slug: "test-memory",
    sessionKey: "agent:engram:sleep:test-memory:directory-policy",
    pendingSnapshot: ["zone:user:user/fresh.md"],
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
      excludedRoots: ["memory/excluded", "memory/nested-space"],
      zones: [
        { path: "*", policy: "curated" },
        { path: "inbox", policy: "curated" },
        { path: "concepts", policy: "curated" },
        { path: "library", policy: "sharded" },
        { path: "user", policy: "organize-once" },
        { path: "private", policy: "untouched" },
      ],
      ...overrides,
    },
  };
}

function expectAllowed(target: NativeEngramActiveTarget, request: DirectoryMutation): void {
  expect(() => assertEngramMutationAllowed(target, request)).not.toThrow();
}

function expectDenied(target: NativeEngramActiveTarget, request: DirectoryMutation): void {
  expect(() => assertEngramMutationAllowed(target, request)).toThrow("engram_mutation_outside_sleep_policy");
}

describe("Engram directory mutation policy", () => {
  it("allows directory creation and deletion below curated and sharded zones", () => {
    const target = activeTarget();

    for (const path of ["memory/concepts/people", "memory/library/2026/july", "memory/unclassified"]) {
      expectAllowed(target, { kind: "create-directory", path });
      expectAllowed(target, { kind: "delete-directory", path });
    }
  });

  it("denies creation but permits deletion below organize-once zones", () => {
    const target = activeTarget();
    const path = "memory/user/organized/topic";

    expectDenied(target, { kind: "create-directory", path });
    expectAllowed(target, { kind: "delete-directory", path });
  });

  it("protects the Memory Space, indexed root and configured zone roots", () => {
    const target = activeTarget();

    for (const kind of ["create-directory", "delete-directory"] as const) {
      expect(() => assertEngramMutationAllowed(target, { kind, path: "." })).toThrow("engram_mutation_path_invalid");
      for (const path of [
        "memory",
        "memory/inbox",
        "memory/concepts",
        "memory/library",
        "memory/user",
        "memory/private",
      ]) {
        expectDenied(target, { kind, path });
      }
    }
  });

  it("protects reserved indexed directories even under a curated wildcard", () => {
    const target = activeTarget();

    for (const path of ["memory/inbox", "memory/library", "memory/library/inbox"]) {
      expectDenied(target, { kind: "delete-directory", path });
    }
    for (const path of ["memory/inbox", "memory/library"]) {
      expectDenied(target, { kind: "create-directory", path });
    }
  });

  // #768: the base prompt deposits a large inbox source into numbered shards
  // below `memory/library/inbox/`, which the baseline scaffold does not create.
  // Refusing its creation left the first deposit with no possible move and the
  // blocked run paused every Space's sleep. Creating it is allowed; deleting
  // it never is.
  it("lets Engram create the reserved library deposit route and its first shard", () => {
    const target = activeTarget();

    expectAllowed(target, { kind: "create-directory", path: "memory/library/inbox" });
    expectAllowed(target, { kind: "create-directory", path: "memory/library/inbox/0001" });
    expectDenied(target, { kind: "delete-directory", path: "memory/library/inbox" });
  });

  it("lets Engram create the deposit route under a wildcard-only Space", () => {
    const target = activeTarget({ zones: [{ path: "*", policy: "curated" }] });

    expectAllowed(target, { kind: "create-directory", path: "memory/library/inbox" });
    expectDenied(target, { kind: "delete-directory", path: "memory/library/inbox" });
  });

  it("keeps the deposit route closed where its zone is untouched or organize-once", () => {
    for (const policy of ["untouched", "organize-once"] as const) {
      const target = activeTarget({
        zones: [
          { path: "*", policy: "curated" },
          { path: "library", policy },
        ],
      });
      expectDenied(target, { kind: "create-directory", path: "memory/library/inbox" });
    }
  });

  it("allows cleanup to remove guessed fallback roots but keeps reserved roots", () => {
    const target = activeTarget({
      zoneRootsExplicit: false,
      zones: [
        { path: "inbox", policy: "curated" },
        { path: "concepts", policy: "curated" },
        { path: "events", policy: "curated" },
        { path: "library", policy: "sharded" },
        { path: "user", policy: "organize-once" },
      ],
    });

    for (const path of ["memory/concepts", "memory/events", "memory/user"]) {
      expectAllowed(target, { kind: "delete-directory", path });
    }
    for (const path of ["memory/inbox", "memory/library", "memory/library/inbox"]) {
      expectDenied(target, { kind: "delete-directory", path });
    }
  });

  it("keeps a legacy indexed root bounded while removing guessed fallback roots", () => {
    const target = activeTarget({
      layout: "legacy",
      indexedRoot: ".",
      zoneRootsExplicit: false,
      zones: [
        { path: "inbox", policy: "curated" },
        { path: "concepts", policy: "curated" },
        { path: "events", policy: "curated" },
        { path: "engram", policy: "curated" },
        { path: "library", policy: "sharded" },
        { path: "user", policy: "organize-once" },
      ],
    });

    for (const path of ["concepts", "events", "user", "engram/concepts", "engram/events", "engram"]) {
      expectAllowed(target, { kind: "delete-directory", path });
    }
    for (const path of ["inbox", "library", "system", "KNOWLEDGE", "unmapped"]) {
      expectDenied(target, { kind: "delete-directory", path });
    }
    expect(() => assertEngramMutationAllowed(target, { kind: "delete-directory", path: "." })).toThrow(
      "engram_mutation_path_invalid",
    );
  });

  it("lets cleanup retire a stale root-level Engram tree from a two-zone space", () => {
    const ordinary = activeTarget({
      zoneRootsExplicit: true,
      excludedRoots: ["memory/nested-space", "engram/nested-space"],
    });
    const cleanup = activeTarget({
      zoneRootsExplicit: true,
      excludedRoots: ["memory/nested-space", "engram/nested-space"],
    });
    cleanup.pendingSnapshot = [MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY];

    const dirs = [
      "engram/concepts/unused", // identity-scan-ok: synthetic empty-directory test fixture
      "engram/concepts",
      "engram",
    ];
    for (const path of dirs) {
      expectDenied(ordinary, { kind: "delete-directory", path });
      expectDenied(cleanup, { kind: "create-directory", path });
      expectAllowed(cleanup, { kind: "delete-directory", path });
    }
    expectDenied(cleanup, { kind: "delete-directory", path: "engram/nested-space" });
  });

  it("denies untouched, excluded and nested paths", () => {
    const target = activeTarget();

    for (const kind of ["create-directory", "delete-directory"] as const) {
      for (const path of [
        "memory/private/operator-files",
        "memory/excluded",
        "memory/excluded/child",
        "memory/nested-space",
        "memory/nested-space/child",
      ]) {
        expectDenied(target, { kind, path });
      }
    }
  });

  it("allows setting aside an admitted inbox note into held-back/ and blocks every other mutation there", () => {
    const target: NativeEngramActiveTarget = {
      ...activeTarget(),
      pendingSnapshot: ["inbox:unsafe.md"],
    };

    expectAllowed(target, { kind: "create-directory", path: "held-back" });
    expect(() =>
      assertEngramMutationAllowed(target, {
        kind: "move",
        path: "memory/inbox/unsafe.md",
        destinationPath: "held-back/unsafe.md",
      }),
    ).not.toThrow();

    // Unadmitted inbox files, case variants, nested paths, moves out, and destructive ops are denied.
    for (const request of [
      { kind: "delete-directory", path: "held-back" },
      { kind: "create-directory", path: "held-back/nested" },
      { kind: "create-directory", path: "Held-Back" },
      { kind: "write", path: "held-back/unsafe.md" },
      { kind: "edit", path: "held-back/unsafe.md" },
      { kind: "delete", path: "held-back/unsafe.md" },
      { kind: "move", path: "memory/inbox/other.md", destinationPath: "held-back/other.md" },
      { kind: "move", path: "memory/concepts/note.md", destinationPath: "held-back/note.md" },
      { kind: "move", path: "memory/inbox/unsafe.md", destinationPath: "Held-Back/unsafe.md" },
      { kind: "move", path: "memory/inbox/unsafe.md", destinationPath: "held-back/sub/unsafe.md" },
      { kind: "move", path: "held-back/unsafe.md", destinationPath: "memory/concepts/unsafe.md" },
    ] satisfies EngramMutationRequest[]) {
      expect(() => assertEngramMutationAllowed(target, request)).toThrow("engram_mutation_outside_sleep_policy");
    }

    // Legacy spaces (indexedRoot=".") index the Space root, so held-back/ would still
    // be Fold-indexed: deny creating it, moving into it, and mutating inside it.
    const legacyTarget: NativeEngramActiveTarget = {
      ...activeTarget({ layout: "legacy", indexedRoot: "." }),
      pendingSnapshot: ["inbox:unsafe.md"],
    };
    for (const request of [
      { kind: "create-directory", path: "held-back" },
      { kind: "move", path: "inbox/unsafe.md", destinationPath: "held-back/unsafe.md" },
      { kind: "delete", path: "held-back/unsafe.md" },
    ] satisfies EngramMutationRequest[]) {
      expect(() => assertEngramMutationAllowed(legacyTarget, request)).toThrow("engram_mutation_outside_sleep_policy");
    }
  });
});
