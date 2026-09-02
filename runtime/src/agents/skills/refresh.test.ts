import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const watchMock = vi.fn(() => ({
  on: vi.fn(),
  close: vi.fn(async () => undefined),
}));

vi.mock("chokidar", () => {
  return {
    default: { watch: watchMock },
  };
});

describe("ensureSkillsWatcher", () => {
  it("ignores node_modules, dist, .git, and Python venvs by default", async () => {
    const mod = await import("./refresh.js");
    mod.ensureSkillsWatcher({ workspaceDir: "/tmp/workspace" });

    expect(watchMock).toHaveBeenCalledTimes(1);
    const firstCall = (
      watchMock.mock.calls as unknown as Array<[string[], { ignored?: unknown }]>
    )[0];
    const targets = firstCall?.[0] ?? [];
    const opts = firstCall?.[1] ?? {};

    expect(opts.ignored).toBe(mod.DEFAULT_SKILLS_WATCH_IGNORED);
    const posix = (p: string) => p.replaceAll("\\", "/");
    expect(targets).toEqual(
      expect.arrayContaining([
        posix(path.join("/tmp/workspace", "skills", "SKILL.md")),
        posix(path.join("/tmp/workspace", "skills", "*", "SKILL.md")),
        posix(path.join("/tmp/workspace", ".agents", "skills", "SKILL.md")),
        posix(path.join("/tmp/workspace", ".agents", "skills", "*", "SKILL.md")),
        posix(path.join(os.homedir(), ".agents", "skills", "SKILL.md")),
        posix(path.join(os.homedir(), ".agents", "skills", "*", "SKILL.md")),
      ]),
    );
    expect(targets.every((target) => target.includes("SKILL.md"))).toBe(true);
    const ignored = mod.DEFAULT_SKILLS_WATCH_IGNORED;

    // Node/JS paths
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/node_modules/pkg/index.js"))).toBe(
      true,
    );
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/dist/index.js"))).toBe(true);
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/.git/config"))).toBe(true);

    // Python virtual environments and caches
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/scripts/.venv/bin/python"))).toBe(
      true,
    );
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/venv/lib/python3.10/site.py"))).toBe(
      true,
    );
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/__pycache__/module.pyc"))).toBe(
      true,
    );
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/.mypy_cache/3.10/foo.json"))).toBe(
      true,
    );
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/.pytest_cache/v/cache"))).toBe(true);

    // Build artifacts and caches
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/build/output.js"))).toBe(true);
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/.cache/data.json"))).toBe(true);

    // Should NOT ignore normal skill files
    expect(ignored.some((re) => re.test("/tmp/.hidden/skills/index.md"))).toBe(false);
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/my-skill/SKILL.md"))).toBe(false);
  });
});

describe("isWorkspaceLocalSkillPath", () => {
  it("classifies the workspace's own skill roots as local", async () => {
    const mod = await import("./refresh.js");
    const ws = "/tmp/ws-a";
    expect(mod.isWorkspaceLocalSkillPath(ws, "/tmp/ws-a/skills/foo/SKILL.md")).toBe(true);
    expect(mod.isWorkspaceLocalSkillPath(ws, "/tmp/ws-a/.agents/skills/foo/SKILL.md")).toBe(true);
  });

  it("classifies shared and foreign paths as global", async () => {
    const mod = await import("./refresh.js");
    const ws = "/tmp/ws-a";
    expect(mod.isWorkspaceLocalSkillPath(ws, path.join(os.homedir(), ".agents/skills/x/SKILL.md"))).toBe(
      false,
    );
    expect(mod.isWorkspaceLocalSkillPath(ws, "/tmp/ws-b/skills/foo/SKILL.md")).toBe(false);
    // Sibling dir whose name shares the prefix must not match.
    expect(mod.isWorkspaceLocalSkillPath(ws, "/tmp/ws-a/skills-archive/foo/SKILL.md")).toBe(false);
    // The root itself (rel === "") is not a skill file change.
    expect(mod.isWorkspaceLocalSkillPath(ws, "/tmp/ws-a/skills")).toBe(false);
  });
});

describe("bumpSkillsSnapshotVersion scope", () => {
  it("keeps workspace-local bumps out of the shared invalidation epoch", async () => {
    const mod = await import("./refresh.js");
    const epochMod = await import("./invalidation-epoch.js");
    const ws = "/tmp/ws-scope-test";

    const before = epochMod.getSkillsInvalidationEpoch();
    const v1 = mod.bumpSkillsSnapshotVersion({
      workspaceDir: ws,
      reason: "watch",
      changedPath: `${ws}/skills/foo/SKILL.md`,
      scope: "workspace-local",
    });
    expect(epochMod.getSkillsInvalidationEpoch()).toBe(before);
    expect(mod.getSkillsSnapshotVersion(ws)).toBeGreaterThanOrEqual(v1);
  });

  it("bumps the epoch for global-scope and unscoped bumps", async () => {
    const mod = await import("./refresh.js");
    const epochMod = await import("./invalidation-epoch.js");
    const ws = "/tmp/ws-scope-test";

    let before = epochMod.getSkillsInvalidationEpoch();
    mod.bumpSkillsSnapshotVersion({ workspaceDir: ws, reason: "watch", scope: "global" });
    expect(epochMod.getSkillsInvalidationEpoch()).toBe(before + 1);

    before = epochMod.getSkillsInvalidationEpoch();
    mod.bumpSkillsSnapshotVersion({ workspaceDir: ws });
    expect(epochMod.getSkillsInvalidationEpoch()).toBe(before + 1);

    before = epochMod.getSkillsInvalidationEpoch();
    mod.bumpSkillsSnapshotVersion();
    expect(epochMod.getSkillsInvalidationEpoch()).toBe(before + 1);

    // Scope without a workspace cannot be proven local: stays global.
    before = epochMod.getSkillsInvalidationEpoch();
    mod.bumpSkillsSnapshotVersion({ reason: "manual", scope: "workspace-local" });
    expect(epochMod.getSkillsInvalidationEpoch()).toBe(before + 1);
  });
});

describe("watcher burst scope coalescing", () => {
  it("escalates a mixed burst to a global bump, keeps pure-local bursts local", async () => {
    vi.useFakeTimers();
    try {
      const mod = await import("./refresh.js");
      const epochMod = await import("./invalidation-epoch.js");
      const ws = "/tmp/ws-burst-test";

      const handlers = new Map<string, (p: string) => void>();
      watchMock.mockImplementationOnce(() => ({
        on: vi.fn((event: string, cb: (p: string) => void) => {
          handlers.set(event, cb);
        }),
        close: vi.fn(async () => undefined),
      }));
      mod.ensureSkillsWatcher({ workspaceDir: ws });
      const change = handlers.get("change");
      expect(change).toBeTypeOf("function");

      // Pure workspace-local burst: epoch untouched, workspace version bumped.
      let epochBefore = epochMod.getSkillsInvalidationEpoch();
      const versionBefore = mod.getSkillsSnapshotVersion(ws);
      change?.(`${ws}/skills/a/SKILL.md`);
      change?.(`${ws}/skills/b/SKILL.md`);
      await vi.advanceTimersByTimeAsync(300);
      expect(epochMod.getSkillsInvalidationEpoch()).toBe(epochBefore);
      expect(mod.getSkillsSnapshotVersion(ws)).toBeGreaterThan(versionBefore);

      // Mixed burst: one shared-dir path escalates the whole burst.
      epochBefore = epochMod.getSkillsInvalidationEpoch();
      change?.(`${ws}/skills/a/SKILL.md`);
      change?.(path.join(os.homedir(), ".agents/skills/x/SKILL.md"));
      change?.(`${ws}/skills/b/SKILL.md`);
      await vi.advanceTimersByTimeAsync(300);
      expect(epochMod.getSkillsInvalidationEpoch()).toBe(epochBefore + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});
