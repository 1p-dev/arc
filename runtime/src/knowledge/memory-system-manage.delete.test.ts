import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * old tracker #643: `memory_system_delete` unregistered a Memory Space and
 * trashed its folder but never told the runtime coordinator, so the
 * `engram_memory_settings` row outlived the Space forever -- still marked
 * sleep-enabled, because unlike the `memory_systems.delete` RPC this path did
 * not even call the old `disableCoordinatedSleepForDeletion` half-measure.
 *
 * These are the tests that are RED on the old tool: it made no coordinator call
 * at all.
 *
 * Moved with the module in chunk 08 series 08x. All three doubles below were
 * repointed with it: they named plugin-sdk seams the module no longer imports
 * now that it is runtime code, and a double of a module the code does not call
 * is inert -- `calls` would stay empty and the suite would fail for the wrong
 * reason, or worse, an assertion of absence would pass for the wrong one.
 */

const calls: string[] = [];
const deleteCoordinatedMemory = vi.fn(async (slug: string) => {
  calls.push(`coordinator:${slug}`);
  return { slug, memorySettingsDeleted: true, queueItemSettled: false, cancelledRunId: null };
});
const deleteMemorySystem = vi.fn((slug: string) => {
  calls.push(`registry:${slug}`);
  return true;
});
/** The row's Fold binding, per test. Null/null is an unbound Space. */
const binding: { fold_project: string | null; fold_project_id: string | null } = {
  fold_project: null,
  fold_project_id: null,
};
const getMemorySystem = vi.fn((slug: string) => ({
  slug,
  workspace_path: "/workspaces/memory-systems",
  system_root: `/workspaces/memory-systems/memories/${slug}`,
  ...binding,
}));

// fold-manager is reached only through the tool's dynamic import, so the whole
// module is replaced rather than spread over the real one: the real one opens
// the orchestration DB on the first claim check, and this suite has none.
// Its own decisions (what counts as something to ask about, the claim check,
// the 404) are pinned against a real DB in platform-tests/unit/fold-memory-heal.
const pendingFoldProjectForMemorySystem = vi.fn(async () => null as unknown);
const deleteFoldProjectForMemorySystem = vi.fn(async (row: { fold_project_id: string | null }) => {
  calls.push(`fold:${row.fold_project_id}`);
  return { deleted: true, project: row.fold_project_id } as unknown;
});

vi.mock("./fold-manager.js", () => ({
  pendingFoldProjectForMemorySystem,
  deleteFoldProjectForMemorySystem,
}));

vi.mock("./memory-systems.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./memory-systems.js")>()),
  getMemorySystem,
  deleteMemorySystem,
}));

vi.mock("../engram/coordinator-bridge.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../engram/coordinator-bridge.js")>()),
  deleteCoordinatedMemory,
}));

vi.mock("../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/domain-events/publishers.js")>()),
  emitMemorySystemsUpdated: vi.fn(),
}));

const { createMemorySystemDeleteTool } = await import("./memory-system-manage.js");

// File-level, because both describes below depend on it: an unbound Space and
// a preflight with nothing to ask about is the state every pre-ruling case was
// written against.
beforeEach(() => {
  calls.length = 0;
  deleteCoordinatedMemory.mockClear();
  deleteMemorySystem.mockClear();
  binding.fold_project = null;
  binding.fold_project_id = null;
  pendingFoldProjectForMemorySystem.mockClear().mockResolvedValue(null);
  deleteFoldProjectForMemorySystem.mockClear().mockImplementation(async (row: { fold_project_id: string | null }) => {
    calls.push(`fold:${row.fold_project_id}`);
    return { deleted: true, project: row.fold_project_id } as unknown;
  });
});

describe("memory_system_delete", () => {
  it("removes the coordinator row, not just the registry row", async () => {
    const tool = createMemorySystemDeleteTool();

    const result = (await tool.execute("id", { slug: "doomed" })) as Record<string, unknown>;

    expect(result.status).toBe("ok");
    expect(deleteCoordinatedMemory).toHaveBeenCalledTimes(1);
    expect(deleteCoordinatedMemory).toHaveBeenCalledWith("doomed");
    expect(deleteMemorySystem).toHaveBeenCalledWith("doomed");
  });

  it("deletes the coordinator row BEFORE unregistering the Space", async () => {
    const tool = createMemorySystemDeleteTool();

    await tool.execute("id", { slug: "doomed" });

    // The coordinator lookup resolves through the registry row, so the
    // registry row has to still be there when the coordinator call is made.
    expect(calls).toEqual(["coordinator:doomed", "registry:doomed"]);
  });

  it("does not unregister the Space when the coordinator delete fails", async () => {
    deleteCoordinatedMemory.mockRejectedValueOnce(new Error("coordinator unavailable"));
    const tool = createMemorySystemDeleteTool();

    const result = (await tool.execute("id", { slug: "doomed" })) as Record<string, unknown>;

    // Better to leave a deletable Space than a Space-less coordinator row:
    // the orphan is the thing that cannot be cleaned up afterwards.
    expect(result.status).toBe("error");
    expect(result.error).toBe("coordinator_unreachable");
    // The message has to name the retry, or the operator is left with a failed
    // delete and no idea that trying again is the whole fix.
    expect(String(result.message)).toContain(
      "coordinator unreachable; the Space was not unregistered, delete again when the gateway is up",
    );
    expect(deleteMemorySystem).not.toHaveBeenCalled();
  });
});

/**
 * Operator ruling, 2026-09-04: "deleting a memory space should ask whether or
 * not to delete fold also." `5b1f84e0d` made agent teardown delete the Space's
 * Fold project; this tool still dropped the row and left the project on the
 * Fold server, reachable by nothing (nine such orphans on mai from one day's
 * readings). Deleting it by default is the other wrong answer: an index is not
 * obviously part of "delete the Space", and unlike the files it does not go to
 * a recoverable trash. So the tool asks.
 */
describe("memory_system_delete and the Space's Fold project", () => {
  const bound = { project: "work-notes-idx", project_id: "fp-1", memory_count: 1204 };

  it("deletes nothing and answers the question when the caller has not chosen", async () => {
    binding.fold_project = "work-notes-idx";
    binding.fold_project_id = "fp-1";
    pendingFoldProjectForMemorySystem.mockResolvedValue(bound);
    const tool = createMemorySystemDeleteTool();

    const result = (await tool.execute("id", { slug: "work-notes" })) as Record<string, unknown>;

    expect(result.status).toBe("error");
    expect(result.error).toBe("fold_project_decision_required");
    // Nothing at all happened: not the coordinator row, not the registry row.
    // A half-done delete would leave the operator answering a question about a
    // Space that is already gone.
    expect(deleteCoordinatedMemory).not.toHaveBeenCalled();
    expect(deleteMemorySystem).not.toHaveBeenCalled();
    expect(deleteFoldProjectForMemorySystem).not.toHaveBeenCalled();
    // The question has to carry what the person needs to answer it: which
    // index, how big, both choices by name, and that it does not come back.
    const message = String(result.message);
    expect(message).toContain('project "work-notes-idx"');
    expect(message).toContain("1,204 memories");
    expect(message).toContain("delete_fold_project: true");
    expect(message).toContain("false");
    expect(message).toContain("cannot be undone");
    expect(result.fold_project).toBe("work-notes-idx");
    expect(result.fold_memory_count).toBe(1204);
  });

  it("asks without a size when Fold will not give one", async () => {
    binding.fold_project = "work-notes-idx";
    binding.fold_project_id = "fp-1";
    pendingFoldProjectForMemorySystem.mockResolvedValue({ ...bound, memory_count: null });
    const tool = createMemorySystemDeleteTool();

    const result = (await tool.execute("id", { slug: "work-notes" })) as Record<string, unknown>;

    expect(result.error).toBe("fold_project_decision_required");
    expect(String(result.message)).toContain("size unknown (Fold did not answer)");
    expect(deleteMemorySystem).not.toHaveBeenCalled();
  });

  it("deletes the project on true, immediately before the row goes", async () => {
    binding.fold_project = "work-notes-idx";
    binding.fold_project_id = "fp-1";
    const tool = createMemorySystemDeleteTool();

    const result = (await tool.execute("id", {
      slug: "work-notes",
      delete_fold_project: true,
    })) as Record<string, unknown>;

    expect(result.status).toBe("ok");
    expect(result.fold_project_deleted).toBe(true);
    // Order matters the same way the coordinator's does: the row is what
    // locates the binding, so the Fold call is made while the row is still
    // there. Asking is skipped entirely -- the caller has answered.
    expect(calls).toEqual(["coordinator:work-notes", "fold:fp-1", "registry:work-notes"]);
    expect(pendingFoldProjectForMemorySystem).not.toHaveBeenCalled();
    expect(String(result.message)).toContain("Its Fold search index (fp-1) was deleted.");
  });

  it("says so in its answer when Fold would not release the project", async () => {
    binding.fold_project = "work-notes-idx";
    binding.fold_project_id = "fp-1";
    deleteFoldProjectForMemorySystem.mockResolvedValue({
      deleted: false,
      reason: "shared with workspace:main",
      project: "fp-1",
    });
    const tool = createMemorySystemDeleteTool();

    const result = (await tool.execute("id", {
      slug: "work-notes",
      delete_fold_project: true,
    })) as Record<string, unknown>;

    // The Space still goes: a row nothing can reach is worse than a project
    // the heal sweep reports. But the answer must not claim a deletion.
    expect(result.status).toBe("ok");
    expect(result.fold_project_deleted).toBe(false);
    expect(deleteMemorySystem).toHaveBeenCalledWith("work-notes");
    expect(String(result.message)).toContain("Its Fold search index was kept: shared with workspace:main.");
  });

  it("leaves the project alone on false, and names what it left", async () => {
    binding.fold_project = "work-notes-idx";
    binding.fold_project_id = "fp-1";
    const tool = createMemorySystemDeleteTool();

    const result = (await tool.execute("id", {
      slug: "work-notes",
      delete_fold_project: false,
    })) as Record<string, unknown>;

    expect(result.status).toBe("ok");
    expect(result.fold_project_deleted).toBe(false);
    expect(deleteFoldProjectForMemorySystem).not.toHaveBeenCalled();
    expect(deleteMemorySystem).toHaveBeenCalledWith("work-notes");
    expect(String(result.message)).toContain("Its Fold search index (work-notes-idx) was kept on the Fold server.");
  });

  it("asks nothing about a Space with no index of its own", async () => {
    // The control for every case above: the preflight says there is nothing to
    // ask about, so the delete runs exactly as it did before the ruling.
    const tool = createMemorySystemDeleteTool();

    const result = (await tool.execute("id", { slug: "work-notes" })) as Record<string, unknown>;

    expect(result.status).toBe("ok");
    expect(pendingFoldProjectForMemorySystem).toHaveBeenCalledTimes(1);
    expect(deleteFoldProjectForMemorySystem).not.toHaveBeenCalled();
    expect(result.fold_project).toBeNull();
    expect(result.fold_project_deleted).toBeNull();
    expect(String(result.message)).not.toContain("Fold");
    expect(calls).toEqual(["coordinator:work-notes", "registry:work-notes"]);
  });
});
