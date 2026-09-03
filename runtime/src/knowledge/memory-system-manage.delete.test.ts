import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * agency-agent#643: `memory_system_delete` unregistered a Memory Space and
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
const getMemorySystem = vi.fn((slug: string) => ({
  slug,
  workspace_path: "/workspaces/memory-systems",
  system_root: `/workspaces/memory-systems/memories/${slug}`,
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

describe("memory_system_delete", () => {
  beforeEach(() => {
    calls.length = 0;
    deleteCoordinatedMemory.mockClear();
    deleteMemorySystem.mockClear();
  });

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
