import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __testing,
  clearAllBootstrapSnapshots,
  clearBootstrapSnapshot,
  createBootstrapSnapshotCache,
  getOrLoadBootstrapFiles,
} from "./bootstrap-cache.js";
import type { WorkspaceBootstrapFile } from "./workspace.js";

vi.mock("./workspace.js", () => ({
  loadWorkspaceBootstrapFiles: vi.fn(),
}));

import { loadWorkspaceBootstrapFiles } from "./workspace.js";

const mockLoad = vi.mocked(loadWorkspaceBootstrapFiles);

function makeFile(name: string, content: string): WorkspaceBootstrapFile {
  return {
    name: name as WorkspaceBootstrapFile["name"],
    path: `/ws/${name}`,
    content,
    missing: false,
  };
}

describe("getOrLoadBootstrapFiles", () => {
  const files = [makeFile("AGENTS.md", "# Agent"), makeFile("SOUL.md", "# Soul")];

  beforeEach(() => {
    clearAllBootstrapSnapshots();
    mockLoad.mockResolvedValue(files);
  });

  afterEach(() => {
    clearAllBootstrapSnapshots();
    vi.clearAllMocks();
  });

  it("loads from disk on first call and caches", async () => {
    const result = await getOrLoadBootstrapFiles({
      workspaceDir: "/ws",
      sessionKey: "session-1",
    });

    expect(result).toEqual(files);
    expect(result[0]).toBe(files[0]);
    expect(mockLoad).toHaveBeenCalledTimes(1);
  });

  it("returns cached result on second call", async () => {
    await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "session-1" });
    const result = await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "session-1" });

    expect(result).toEqual(files);
    expect(mockLoad).toHaveBeenCalledTimes(1);
  });

  it("different session keys get independent caches", async () => {
    const files2 = [makeFile("AGENTS.md", "# Agent v2")];
    mockLoad.mockResolvedValueOnce(files).mockResolvedValueOnce(files2);

    const r1 = await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "session-1" });
    const r2 = await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "session-2" });

    expect(r1).toEqual(files);
    expect(r2).toEqual(files2);
    expect(mockLoad).toHaveBeenCalledTimes(2);
  });

  it("hands out a fresh array so in-place mutation cannot poison the snapshot", async () => {
    const first = await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "sk" });
    first.push(makeFile("USER.md", "# injected by a hook"));

    const second = await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "sk" });
    expect(second).toHaveLength(files.length);
    expect(second.map((file) => file.name)).toEqual(files.map((file) => file.name));
  });

  it("interns equal file contents across sessions to one shared string", async () => {
    // Two loads returning DISTINCT string instances with equal bytes, as two
    // fresh disk reads would.
    const contentA = ["# Agent", "body"].join("\n");
    const contentB = ["# Agent", "body"].join("\n");
    expect(contentA).toEqual(contentB);
    mockLoad
      .mockResolvedValueOnce([makeFile("AGENTS.md", contentA)])
      .mockResolvedValueOnce([makeFile("AGENTS.md", contentB)]);

    const r1 = await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "one-shot-1" });
    const r2 = await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "one-shot-2" });

    expect(Object.is(r1[0].content, r2[0].content)).toBe(true);
    expect(__testing.internedContentPoolSize()).toBe(1);
  });

  it("changed file content replaces the pooled entry", async () => {
    mockLoad
      .mockResolvedValueOnce([makeFile("AGENTS.md", "# v1")])
      .mockResolvedValueOnce([makeFile("AGENTS.md", "# v2")]);

    const r1 = await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "s1" });
    const r2 = await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "s2" });

    expect(r1[0].content).toBe("# v1");
    expect(r2[0].content).toBe("# v2");
  });
});

describe("snapshot TTL", () => {
  afterEach(() => {
    clearAllBootstrapSnapshots();
    vi.clearAllMocks();
  });

  it("evicts idle entries after the TTL and reloads on next access", async () => {
    let nowMs = 0;
    const cache = createBootstrapSnapshotCache({ clock: () => nowMs, ttlMs: 1_000 });
    mockLoad.mockResolvedValue([makeFile("AGENTS.md", "# Agent")]);

    await __testing.getOrLoadBootstrapFilesInto(cache, { workspaceDir: "/ws", sessionKey: "sk" });
    expect(mockLoad).toHaveBeenCalledTimes(1);

    nowMs = 500;
    await __testing.getOrLoadBootstrapFilesInto(cache, { workspaceDir: "/ws", sessionKey: "sk" });
    expect(mockLoad).toHaveBeenCalledTimes(1);

    nowMs = 2_000;
    await __testing.getOrLoadBootstrapFilesInto(cache, { workspaceDir: "/ws", sessionKey: "sk" });
    expect(mockLoad).toHaveBeenCalledTimes(2);
  });

  it("slides the TTL window on access, so an active session keeps its snapshot", async () => {
    let nowMs = 0;
    const cache = createBootstrapSnapshotCache({ clock: () => nowMs, ttlMs: 1_000 });
    mockLoad.mockResolvedValue([makeFile("AGENTS.md", "# Agent")]);

    await __testing.getOrLoadBootstrapFilesInto(cache, { workspaceDir: "/ws", sessionKey: "sk" });
    for (const tick of [800, 1_600, 2_400]) {
      nowMs = tick;
      await __testing.getOrLoadBootstrapFilesInto(cache, { workspaceDir: "/ws", sessionKey: "sk" });
    }
    // Each access was within 1s of the previous one; never reloaded.
    expect(mockLoad).toHaveBeenCalledTimes(1);
  });
});

describe("clearBootstrapSnapshot", () => {
  beforeEach(() => {
    clearAllBootstrapSnapshots();
    mockLoad.mockResolvedValue([makeFile("AGENTS.md", "content")]);
  });

  afterEach(() => {
    clearAllBootstrapSnapshots();
    vi.clearAllMocks();
  });

  it("clears a single session entry", async () => {
    await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "sk" });
    clearBootstrapSnapshot("sk");

    // Next call should hit disk again.
    await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "sk" });
    expect(mockLoad).toHaveBeenCalledTimes(2);
  });

  it("does not affect other sessions", async () => {
    await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "sk1" });
    await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "sk2" });

    clearBootstrapSnapshot("sk1");

    // sk2 should still be cached.
    await getOrLoadBootstrapFiles({ workspaceDir: "/ws", sessionKey: "sk2" });
    expect(mockLoad).toHaveBeenCalledTimes(2); // sk1 x1, sk2 x1
  });
});
