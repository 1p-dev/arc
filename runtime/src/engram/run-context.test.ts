import { describe, expect, it } from "vitest";
import { MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY, type MemorySpaceSnapshot } from "../memory-spaces/provider.js";
import { buildEngramSessionContextEntry } from "./run-context.js";
import { targetBindingFromMemorySpaceSnapshot } from "./target-binding.js";

const REQUEST_TIMESTAMP_MS = Date.UTC(2026, 4, 1, 14, 37, 0);

function snapshot(
  params: {
    kind?: "agent" | "shared";
    notes?: string | null;
    recall?: string | null;
    summary?: string | null;
  } = {},
): MemorySpaceSnapshot {
  return {
    id: "memory-travel",
    slug: "travel-memory",
    title: "Travel memory",
    kind: params.kind ?? "agent",
    ownerAgentId: params.kind === "shared" ? null : "travel-agent",
    audience: "internal",
    purpose: "Remember useful travel context",
    summary: "Travel memory",
    categories: ["trips"],
    projectAssociations: [{ id: "travel-project", name: "Travel" }],
    globallyAvailable: false,
    createdAt: "2026-07-22T00:00:00.000Z",
    identity: {
      id: "memory-travel",
      bindingVersion: 1,
      rootFingerprint: "root:travel-memory:v1",
    },
    workspace: {
      id: "workspace-travel",
      basePath: "memories/travel",
      canonicalRoot: "/data/workspaces/default/memories/travel",
    },
    layout: "two-zone",
    indexedRoot: "memory",
    nestedRoots: [],
    zones: [
      { path: "inbox", policy: "curated", mount: null },
      { path: "trips", policy: "curated", mount: null },
      { path: "drop", policy: "organize-once", mount: null },
    ],
    contracts: {
      readme: "# Travel memory\n\nUseful travel context.\n",
      summary: params.summary === undefined ? "Travel preferences, plans and past outcomes.\n" : params.summary,
      recall:
        params.recall === undefined
          ? "# Recall\n\n## Core\n\n## Conscious\n\n## Subconscious\n\n## Short-term\n"
          : params.recall,
      read: "# When to use travel memory\nTravel preferences, plans and past outcomes. Remember durable travel context here and recall it when it may help a trip.\n",
      write:
        "# Writing to travel memory\nPut ordinary notes in `memory/inbox/` and intact sources in `memory/library/`. Make each note self-contained and retrievable.\n",
      notes: params.notes === undefined ? "# Notes\n- 2026-07-22: Review trips.\n" : params.notes,
      writeSkill: {
        name: "memory-style-travel",
        body: "File durable travel knowledge by subject.",
      },
    },
    fold: {
      sourceId: "source-travel",
      projectSlug: "travel-fold",
      projectId: "fold-project-travel",
      endpointUrl: null,
    },
    pending: {
      hasWork: true,
      inboxPath: "memory/inbox",
      inboxFiles: 1,
      inboxEntries: [{ name: "holiday-note.md", sizeBytes: 149 }],
      organizeOnce: [{ zone: "drop", newFiles: ["drop/receipt.pdf"] }],
      pendingKeys: ["inbox:holiday-note.md", "zone:drop:drop/receipt.pdf"],
    },
  };
}

function buildEntry(target: MemorySpaceSnapshot, ownerRole: string | null, cleanupInstructions: string | null = null) {
  return buildEngramSessionContextEntry({
    snapshot: target,
    binding: targetBindingFromMemorySpaceSnapshot(target),
    ownerRole:
      ownerRole === null
        ? null
        : {
            content: ownerRole,
            sourcePath: "/data/agents/travel-agent/ROLE.md",
          },
    cleanupInstructions,
    idempotencyKey: "engram:context:queue-1",
    requestTimestampMs: REQUEST_TIMESTAMP_MS,
  });
}

function injectedFiles(entry: ReturnType<typeof buildEngramSessionContextEntry>) {
  const data = entry.data as {
    files: Array<{
      name: string;
      content: string;
    }>;
  };
  return data.files;
}

describe("Engram session context", () => {
  it("carries exact files, target authority and admitted work as the sole turn", () => {
    const target = snapshot();
    target.zones.push({ path: "mounted-reference", policy: "curated", mount: "source-archive" });
    target.contracts.read = "# Read\nBefore marker.\n<!-- site-context: valid source-file comment -->\nAfter marker.\n";
    const entry = buildEntry(target, "# Travel agent\nPlan carefully.\n");

    expect(entry.type).toBe("engram-session-context");
    expect(injectedFiles(entry)).toEqual([
      {
        name: "ROLE.md",
        content: "# Travel agent\nPlan carefully.\n",
      },
      {
        name: "README.md",
        content: target.contracts.readme,
      },
      {
        name: "SUMMARY.md",
        content: target.contracts.summary,
      },
      {
        name: "RECALL.md",
        content: target.contracts.recall,
      },
      {
        name: "READ.md",
        content: target.contracts.read,
      },
      {
        name: "WRITE.md",
        content: target.contracts.write,
      },
      {
        name: "NOTES.md",
        content: target.contracts.notes,
      },
    ]);
    expect(entry.data).toMatchObject({
      memorySlug: "travel-memory",
      inboxItems: [{ name: "holiday-note.md", sizeBytes: 149 }],
      organizeOnceItems: [{ name: "receipt.pdf" }],
    });
    expect(
      (entry.data as { files: Array<Record<string, unknown>> }).files.every(
        (file) =>
          !("contentStart" in file) && !("contentLength" in file) && !("toolPath" in file) && !("sourcePath" in file),
      ),
    ).toBe(true);
    expect(entry.text).not.toContain("## Target identity");
    expect(entry.text).toContain("## Writable zone policy");
    expect(entry.text).toContain("- Fold-indexed root: `memory/`.");
    expect(entry.text).toContain("mounted zones already appear as `untouched`");
    expect(entry.text).toContain("Explicitly configured zone roots are permanent boundaries");
    expect(entry.text).toContain("- `memory/inbox/`: `curated`");
    expect(entry.text).toContain("- `memory/trips/`: `curated`");
    expect(entry.text).toContain("- `memory/drop/`: `organize-once`");
    expect(entry.text).toContain("- `memory/mounted-reference/`: `untouched`");
    expect(entry.text).toContain("Scoped workspace tool path: `README.md`");
    expect(entry.text).toContain("This file is read-only in this run.");
    expect(entry.text).toContain("Scoped workspace tool path: `SUMMARY.md`");
    expect(entry.text).toContain("Scoped workspace tool path: `RECALL.md`");
    expect(entry.text).toContain("The Memory Space's purpose and remember/recall guidance is injected here:");
    expect(entry.text).toContain("Scoped workspace tool path: `READ.md`");
    expect(entry.text).toContain("The Memory Space's intake and retrievable-note guidance is injected here:");
    expect(entry.text).toContain("Scoped workspace tool path: `WRITE.md`");
    expect(entry.text).not.toContain("recall-routing contract");
    expect(entry.text).not.toContain("filing contract");
    expect(entry.text).toContain("Scoped workspace tool path: `NOTES.md`");
    expect(entry.text).toContain('Read-only source path: "/data/agents/travel-agent/ROLE.md".');
    expect(entry.text).toContain("scoped workspace tool path `memory/inbox/holiday-note.md`");
    expect(entry.text).toContain('"holiday-note.md" (149 bytes at launch)');
    expect(entry.text).toContain("scoped workspace tool path `memory/drop/receipt.pdf`");
    expect(entry.text).toContain("Manifest scoped workspace tool path: `memory/drop/.organized.json`");
    expect(entry.text).not.toContain("Canonical write protocol");
    expect(entry.text).not.toContain("Legacy maintenance protocol");
    expect(entry.text).not.toContain("memory-style-travel");
    expect(entry.text).not.toContain("File durable travel knowledge by subject.");
    expect(entry.text).toContain("Injected read-only; unavailable through the scoped workspace tools.");
    expect(entry.text).toContain("Process the admitted work now.");
    expect(entry.text).toMatch(
      /Process the admitted work now\.[^\n]*\n\n\[system\] time: 2:37:00pm 1\/May\/2026 UTC \[\/system\]$/,
    );
  });

  it("notes deferred pending inbox items without changing the admitted count heading", () => {
    const target = snapshot();
    const entry = buildEngramSessionContextEntry({
      snapshot: target,
      binding: targetBindingFromMemorySpaceSnapshot(target),
      ownerRole: { content: "# Travel agent", sourcePath: "/data/agents/travel-agent/ROLE.md" },
      totalPendingInboxFiles: 462,
      idempotencyKey: "engram:context:queue-batch",
      requestTimestampMs: REQUEST_TIMESTAMP_MS,
    });

    expect(entry.text).toContain("## Admitted inbox items (1)");
    expect(entry.text).toContain("461 more pending inbox item(s) are deferred to later runs");
  });

  it("labels compatibility fallback roots as removable while reserving intake roots", () => {
    const target = snapshot();
    target.zoneRootsExplicit = false;
    const binding = targetBindingFromMemorySpaceSnapshot(target);
    const entry = buildEntry(target, "# Travel agent");

    expect(binding.zoneRootsExplicit).toBe(false);
    expect(entry.text).toContain("compatibility fallback policies, not permanent directory roots");
    expect(entry.text).toContain("Empty fallback roots may be deleted");
    expect(entry.text).toContain("`inbox/` and `library/` remain reserved");
    expect(entry.text).not.toContain("Explicitly configured zone roots are permanent boundaries");
  });

  it("injects cleanup as one read-only file and keeps one cleanup-first completion flow", () => {
    const cleanup = "# Cleanup sentinel\n\nClean safely.";
    const entry = buildEntry(snapshot(), "# Travel agent", cleanup);

    expect(injectedFiles(entry)).toContainEqual({
      name: "engram-clean.md",
      content: cleanup,
    });
    expect(entry.data).toMatchObject({ cleanupDue: true });
    expect(entry.text.match(/# Cleanup sentinel/g)).toHaveLength(1);
    expect(entry.text).toContain("clean first, then process the admitted work");
    expect(entry.text).toContain("Call `memory_system_sleep_complete` exactly once after both parts");
  });

  it("identifies a coordinator-owned initial cleanup even without a WRITE marker", () => {
    const target = snapshot();
    target.contracts.write = "# Established filing rules";
    target.pending.pendingKeys.push(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY);
    const entry = buildEntry(target, "# Travel agent", "# Cleanup\nShape this space.");

    expect(entry.data).toMatchObject({ cleanupDue: true, cleanupMode: "first_sleep" });
    expect(entry.text).toContain("initial Engram cleanup");
    expect(entry.text).toContain(
      "remove stale or speculative structure, process only the admitted work described below, then establish its useful contracts and final shape",
    );
  });

  it("omits absent summary, notes and owner role for shared Memory Spaces", () => {
    const entry = buildEntry(snapshot({ kind: "shared", notes: null, recall: null, summary: null }), null);

    expect(injectedFiles(entry).map((file) => file.name)).toEqual(["README.md", "READ.md", "WRITE.md"]);
    expect(entry.data).toMatchObject({ cleanupDue: false });
    expect(entry.text).not.toContain("The agent's role file is injected here:");
    expect(entry.text).not.toContain("Scoped workspace tool path: `SUMMARY.md`");
    expect(entry.text).not.toContain("Scoped workspace tool path: `RECALL.md`");
    expect(entry.text).not.toContain("Scoped workspace tool path: `NOTES.md`");
  });

  it("fails closed when an agent-owned Memory Space has no owner role", () => {
    expect(() => buildEntry(snapshot(), null)).toThrow("engram_owner_role_missing");
  });
});
