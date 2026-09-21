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
  it("hands chokidar DIRECTORIES, depth-limited, never globs", async () => {
    const mod = await import("./refresh.js");
    mod.ensureSkillsWatcher({ workspaceDir: "/tmp/workspace" });

    expect(watchMock).toHaveBeenCalledTimes(1);
    const firstCall = (watchMock.mock.calls as unknown as Array<[string[], { ignored?: unknown; depth?: number }]>)[0];
    const targets = firstCall?.[0] ?? [];
    const opts = firstCall?.[1] ?? {};

    expect(opts.ignored).toBe(mod.skillsWatchIgnored);
    // `<root>/SKILL.md` and `<root>/<skill>/SKILL.md`, and nothing deeper.
    expect(opts.depth).toBe(1);
    expect(targets).toEqual(
      expect.arrayContaining([
        path.join("/tmp/workspace", "skills"),
        path.join("/tmp/workspace", ".agents", "skills"),
        path.join(os.homedir(), ".agents", "skills"),
      ]),
    );
    // The regression that made this watcher mute for two major versions of
    // chokidar. A target carrying a glob matches nothing on v4+, and the file
    // suffix is what the depth limit and the ignore predicate now express.
    expect(targets.some((target) => target.includes("*"))).toBe(false);
    expect(targets.some((target) => target.endsWith("SKILL.md"))).toBe(false);
    const ignored = mod.DEFAULT_SKILLS_WATCH_IGNORED;

    // Node/JS paths
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/node_modules/pkg/index.js"))).toBe(true);
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/dist/index.js"))).toBe(true);
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/.git/config"))).toBe(true);

    // Python virtual environments and caches
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/scripts/.venv/bin/python"))).toBe(true);
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/venv/lib/python3.10/site.py"))).toBe(true);
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/__pycache__/module.pyc"))).toBe(true);
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/.mypy_cache/3.10/foo.json"))).toBe(true);
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/.pytest_cache/v/cache"))).toBe(true);

    // Build artifacts and caches
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/build/output.js"))).toBe(true);
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/.cache/data.json"))).toBe(true);

    // Should NOT ignore normal skill files
    expect(ignored.some((re) => re.test("/tmp/.hidden/skills/index.md"))).toBe(false);
    expect(ignored.some((re) => re.test("/tmp/workspace/skills/my-skill/SKILL.md"))).toBe(false);
  });
});

describe("skillsWatchIgnored", () => {
  const dir = { isFile: () => false } as unknown as import("node:fs").Stats;
  const file = { isFile: () => true } as unknown as import("node:fs").Stats;

  it("never ignores a path whose stats are unknown", async () => {
    const { skillsWatchIgnored } = await import("./refresh.js");
    // chokidar asks about the ROOT before it has stat()ed anything. A
    // predicate answering from the path alone ignores the root -- its basename
    // is not SKILL.md -- and the watcher then watches nothing at all. That is
    // the bug the first draft of this fix had, caught by probing the real
    // chokidar rather than reasoning about it.
    expect(skillsWatchIgnored("/tmp/workspace/skills")).toBe(false);
    expect(skillsWatchIgnored("/tmp/workspace/skills/my-skill")).toBe(false);
    expect(skillsWatchIgnored("/tmp/workspace/skills/my-skill/SKILL.md")).toBe(false);
  });

  it("ignores a known file that is not a SKILL.md, and keeps directories", async () => {
    const { skillsWatchIgnored } = await import("./refresh.js");
    expect(skillsWatchIgnored("/tmp/workspace/skills/my-skill/SKILL.md", file)).toBe(false);
    expect(skillsWatchIgnored("/tmp/workspace/skills/my-skill/reference.md", file)).toBe(true);
    expect(skillsWatchIgnored("/tmp/workspace/skills/my-skill/data.csv", file)).toBe(true);
    expect(skillsWatchIgnored("/tmp/workspace/skills/my-skill", dir)).toBe(false);
  });

  it("still ignores the noise directories whatever the stats say", async () => {
    const { skillsWatchIgnored } = await import("./refresh.js");
    expect(skillsWatchIgnored("/tmp/workspace/skills/node_modules")).toBe(true);
    expect(skillsWatchIgnored("/tmp/workspace/skills/x/node_modules/pkg/SKILL.md", file)).toBe(true);
    expect(skillsWatchIgnored("/tmp/workspace/skills/.git", dir)).toBe(true);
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
    expect(mod.isWorkspaceLocalSkillPath(ws, path.join(os.homedir(), ".agents/skills/x/SKILL.md"))).toBe(false);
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
