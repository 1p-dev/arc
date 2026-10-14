/**
 * The reaper's start guard (plugin-migration chunk 09). The plugin's register
 * runs twice per boot, so the guard has to hold across a second evaluation of
 * the module, not only across a second call into the same one: the state
 * that keeps a tenant to ONE hourly sweep lives outside the module.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

vi.mock("../../runtime/src/config/io.js", async (importOriginal) => ({
  // importOriginal plus one override: the reaper's default dependencies read
  // the config for the session store location; a test must never read the
  // developer's config file.
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => ({}),
}));

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";

const REAPER_STATE = Symbol.for("player-one.sessions.passthrough-reaper");

let tmpDir: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "passthrough-reaper-start-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
  delete (globalThis as Record<symbol, unknown>)[REAPER_STATE];
});

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[REAPER_STATE];
  vi.useRealTimers();
  vi.resetModules();
  closeDb();
  setDbPathForTests(null);
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadReaper() {
  return import("../../runtime/src/sessions/passthrough-reaper.js");
}

describe("startPassthroughReaper", () => {
  it("starts once, announces the retention and interval, and ignores a second call", async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const reaper = await loadReaper();
    reaper.startPassthroughReaper(log);
    reaper.startPassthroughReaper(log);
    await vi.runOnlyPendingTimersAsync();

    const starts = log.info.mock.calls.filter(([line]) => String(line).includes("[passthrough-reaper] starting"));
    expect(starts).toEqual([["[passthrough-reaper] starting (retention 72h, interval 60m)"]]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("keeps the guard across a second evaluation of the module", async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    (await loadReaper()).startPassthroughReaper(log);
    vi.resetModules();
    (await loadReaper()).startPassthroughReaper(log);
    await vi.runOnlyPendingTimersAsync();

    const starts = log.info.mock.calls.filter(([line]) => String(line).includes("[passthrough-reaper] starting"));
    expect(starts).toHaveLength(1);
  });
});
