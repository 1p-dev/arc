import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCronServiceState } from "./service/state.js";
import { ensureLoaded, persist } from "./service/store.js";

const tmpDirs: string[] = [];

function makeTempStore(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cron-store-cache-"));
  tmpDirs.push(dir);
  return path.join(dir, "jobs.json");
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("cron ensureLoaded forceReload stat guard", () => {
  it("skips re-reading an unchanged store file outside the coarse-mtime window and reloads on edit", async () => {
    const storePath = makeTempStore();
    fs.writeFileSync(storePath, JSON.stringify({ version: 1, jobs: [] }), "utf-8");
    // Backdate mtime by 10 s so it is outside the 1.5 s racy-clean guard.
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(storePath, oldTime, oldTime);

    const state = createCronServiceState({
      storePath,
      cronEnabled: true,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn(),
    });

    await ensureLoaded(state, { forceReload: true, skipRecompute: true });
    expect(state.store?.jobs).toEqual([]);

    const readSpy = vi.spyOn(fs.promises, "readFile");
    await ensureLoaded(state, { forceReload: true, skipRecompute: true });
    expect(readSpy).not.toHaveBeenCalled();

    // External edit changes size/mtime -> must reload immediately.
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        jobs: [
          {
            id: "j1",
            name: "Job 1",
            enabled: true,
            createdAtMs: 1,
            updatedAtMs: 1,
            schedule: { kind: "every", everyMs: 60_000 },
            sessionTarget: "main",
            wakeMode: "now",
            payload: { kind: "systemEvent", text: "hi" },
            state: {},
          },
        ],
      }),
      "utf-8",
    );
    await ensureLoaded(state, { forceReload: true, skipRecompute: true });
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(state.store?.jobs.map((j) => j.id)).toEqual(["j1"]);

    // After persist + backdate past racy window, steady-state tick skips read again.
    await persist(state, { skipBackup: true });
    const older = new Date(Date.now() - 10_000);
    fs.utimesSync(storePath, older, older);
    // Sync recorded mtime to the backdated stat as if 10 s elapsed naturally.
    const st = fs.statSync(storePath);
    state.storeFileMtimeMs = st.mtimeMs;
    state.storeFileMeta = { mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs, ino: st.ino };
    readSpy.mockClear();

    await ensureLoaded(state, { forceReload: true, skipRecompute: true });
    expect(readSpy).not.toHaveBeenCalled();
  });
});
