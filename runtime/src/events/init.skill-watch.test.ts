import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The skill watchers start after the boot.
 *
 * Skill roots share `watchDirectory` (`@parcel/watcher` with bounded fallback),
 * started once the boot window has cleared so the boot's own skill sync does
 * not fire change events at it. A reload or a dispose during the wait must not
 * let the old start run.
 */

const fakes = vi.hoisted(() => ({
  watched: [] as string[],
  releases: [] as Array<() => void>,
  readyResolvers: [] as Array<() => void>,
  onBatches: [] as Array<
    (events: Array<{ type: "create" | "update" | "delete"; path: string; isDirectory?: boolean }>) => void
  >,
  skillsUpdated: [] as unknown[],
}));

vi.mock("./native-dir-watcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./native-dir-watcher.js")>()),
  watchDirectory: (opts: {
    root: string;
    onBatch: (events: Array<{ type: "create" | "update" | "delete"; path: string; isDirectory?: boolean }>) => void;
  }) => {
    fakes.watched.push(opts.root);
    fakes.onBatches.push(opts.onBatch);
    let resolveReady: (() => void) | null = null;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    fakes.readyResolvers.push(() => resolveReady?.());
    return {
      backend: "parcel-watcher" as const,
      degraded: false,
      overflowCount: 0,
      ready,
      close: vi.fn(async () => undefined),
    };
  },
}));

vi.mock("../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/domain-events/publishers.js")>()),
  emitSkillsUpdated: (payload: unknown) => {
    fakes.skillsUpdated.push(payload);
  },
}));

vi.mock("../infra/boot-window.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/boot-window.js")>()),
  waitForPublishedBootWindowToClear: () =>
    new Promise((resolve) => fakes.releases.push(() => resolve({ waitedMs: 1, reason: "ready" }))),
}));

const { initializePluginEvents, resetPluginEventsForTests, SKILLS_WATCH_SCAN_STEP } = await import("./init.js");
const { openLateBootStepNames, setBootLogger } = await import("../infra/boot-profiler.js");

let home: string;
let skillsRoot: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["HOME", "PLAYER_ONE_CONFIG_PATH", "SEARCH_INDEXER_URL"] as const;
const api = { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } as never;

function skillWatches(): string[] {
  return fakes.watched.filter((root) => root === skillsRoot);
}

async function releaseAll(): Promise<void> {
  for (const release of fakes.releases.splice(0)) {
    release();
  }
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

beforeAll(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  home = mkdtempSync(path.join(os.tmpdir(), "events-skill-watch-"));
  process.env.HOME = home;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(home, "absent", "1p.json");
  delete process.env.SEARCH_INDEXER_URL;
  // The one root that follows HOME directly (`~/.agents/skills`).
  skillsRoot = path.join(home, ".agents", "skills");
  mkdirSync(skillsRoot, { recursive: true });
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  rmSync(home, { recursive: true, force: true });
});

let savedProfiler: unknown;

beforeEach(() => {
  fakes.watched.length = 0;
  fakes.releases.length = 0;
  fakes.readyResolvers.length = 0;
  fakes.onBatches.length = 0;
  fakes.skillsUpdated.length = 0;
  const g = globalThis as Record<string, unknown>;
  savedProfiler = g.__playerOneBootProfiler;
  delete g.__playerOneBootProfiler;
  setBootLogger({ info: () => {}, warn: () => {} });
});

afterEach(() => {
  resetPluginEventsForTests();
  const g = globalThis as Record<string, unknown>;
  if (savedProfiler === undefined) {
    delete g.__playerOneBootProfiler;
  } else {
    g.__playerOneBootProfiler = savedProfiler;
  }
});

describe("the skill watchers", () => {
  it("walk nothing during the boot and start once the boot window has cleared", async () => {
    initializePluginEvents(api);
    await Promise.resolve();
    expect(skillWatches()).toEqual([]);

    await releaseAll();
    expect(skillWatches()).toEqual([skillsRoot]);
  });

  it("do not start when the events were disposed during the wait", async () => {
    initializePluginEvents(api);
    resetPluginEventsForTests();

    await releaseAll();
    expect(skillWatches()).toEqual([]);
  });

  it("hold a named late boot step from the watch to its ready promise (#64)", async () => {
    initializePluginEvents(api);
    await releaseAll();
    expect(skillWatches()).toEqual([skillsRoot]);
    expect(openLateBootStepNames()).toContain(SKILLS_WATCH_SCAN_STEP);

    for (const resolveReady of fakes.readyResolvers) {
      resolveReady();
    }
    await vi.waitFor(() => expect(openLateBootStepNames()).not.toContain(SKILLS_WATCH_SCAN_STEP));
  });

  it("close that step when the events are disposed before the walk is done", async () => {
    initializePluginEvents(api);
    await releaseAll();
    expect(openLateBootStepNames()).toContain(SKILLS_WATCH_SCAN_STEP);

    resetPluginEventsForTests();
    await vi.waitFor(() => expect(openLateBootStepNames()).not.toContain(SKILLS_WATCH_SCAN_STEP));
  });

  it("start once, for the latest initialisation, when a reload lands during the wait", async () => {
    initializePluginEvents(api);
    resetPluginEventsForTests();
    initializePluginEvents(api);

    await releaseAll();
    expect(skillWatches()).toEqual([skillsRoot]);
  });

  it("emits skills.updated only for SKILL.md changes inside the watched root", async () => {
    vi.useFakeTimers();
    try {
      initializePluginEvents(api);
      await releaseAll();
      const idx = fakes.watched.indexOf(skillsRoot);
      expect(idx).toBeGreaterThanOrEqual(0);
      const onBatch = fakes.onBatches[idx];

      onBatch([{ type: "update", path: path.join(skillsRoot, "my-skill", "notes.md") }]);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(fakes.skillsUpdated).toEqual([]);

      onBatch([{ type: "update", path: path.join(skillsRoot, "my-skill", "SKILL.md") }]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fakes.skillsUpdated).toContainEqual({
        action: "file_change",
        root: skillsRoot,
        filename: path.join("my-skill", "SKILL.md"),
      });

      // Moving/creating or deleting a skill folder also triggers skills.updated.
      fakes.skillsUpdated.length = 0;
      onBatch([{ type: "create", path: path.join(skillsRoot, "moved-in-skill"), isDirectory: true }]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fakes.skillsUpdated).toContainEqual({
        action: "file_change",
        root: skillsRoot,
        filename: "moved-in-skill",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
