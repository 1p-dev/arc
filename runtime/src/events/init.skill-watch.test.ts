import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_CONFIG_PATH_ENV } from "../canon/env-names.js";

/**
 * The skill watchers start after the boot.
 *
 * A chokidar watch walks its whole tree on the main thread before it watches
 * anything, and these trees are every bundled and synced skill. Started at the
 * plugin load, the walk ran alongside the boot steps the readiness marker
 * waits for (#878's boot, where chokidar and readdirp headed the boot CPU
 * profiler's whole-window line), and the boot's own skill sync then fired
 * change events at it. A reload or a dispose during the wait must not let the
 * old start run.
 */

const fakes = vi.hoisted(() => ({
  watched: [] as string[],
  releases: [] as Array<() => void>,
}));

vi.mock("chokidar", () => ({
  default: {
    watch: (root: string) => {
      fakes.watched.push(root);
      return { on: vi.fn(), close: vi.fn(async () => undefined) };
    },
  },
}));

vi.mock("../infra/boot-window.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/boot-window.js")>()),
  waitForPublishedBootWindowToClear: () =>
    new Promise((resolve) => fakes.releases.push(() => resolve({ waitedMs: 1, reason: "ready" }))),
}));

const { initializePluginEvents, resetPluginEventsForTests } = await import("./init.js");

let home: string;
let skillsRoot: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["HOME", PLAYER_ONE_CONFIG_PATH_ENV.easy, PLAYER_ONE_CONFIG_PATH_ENV.legacy, "SEARCH_INDEXER_URL"] as const;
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
  process.env[PLAYER_ONE_CONFIG_PATH_ENV.easy] = path.join(home, "absent", "1p.json");
  process.env[PLAYER_ONE_CONFIG_PATH_ENV.legacy] = process.env[PLAYER_ONE_CONFIG_PATH_ENV.easy];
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

beforeEach(() => {
  fakes.watched.length = 0;
  fakes.releases.length = 0;
});

afterEach(() => {
  resetPluginEventsForTests();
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

  it("start once, for the latest initialisation, when a reload lands during the wait", async () => {
    initializePluginEvents(api);
    resetPluginEventsForTests();
    initializePluginEvents(api);

    await releaseAll();
    expect(skillWatches()).toEqual([skillsRoot]);
  });
});
