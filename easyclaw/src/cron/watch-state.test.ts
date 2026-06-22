import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearWatchState,
  compareAndUpdateWatchState,
  hashSelector,
  readWatchState,
  resolveCronWatchStatePath,
} from "./watch-state.js";

describe("cron watch-state store (G4)", () => {
  let dir: string;
  let filePath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-state-"));
    filePath = path.join(dir, "watch-state.json");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("places the store next to the cron job store", () => {
    const storePath = path.join(dir, "jobs.json");
    expect(resolveCronWatchStatePath(storePath)).toBe(path.join(dir, "watch-state.json"));
  });

  it("reports the first observation as changed and records only the hash", async () => {
    const result = await compareAndUpdateWatchState({
      filePath,
      jobId: "job-1",
      value: "v1",
    });
    expect(result.changed).toBe(true);
    expect(result.firstObservation).toBe(true);
    expect(result.previousHash).toBeUndefined();
    expect(result.currentHash).toBe(hashSelector("v1"));

    // Only the hash is persisted, never the raw value.
    const raw = fs.readFileSync(filePath, "utf-8");
    expect(raw).toContain(hashSelector("v1"));
    expect(raw).not.toContain("v1");
  });

  it("reports no change when the value is the same", async () => {
    await compareAndUpdateWatchState({ filePath, jobId: "job-1", value: "v1" });
    const second = await compareAndUpdateWatchState({ filePath, jobId: "job-1", value: "v1" });
    expect(second.changed).toBe(false);
    expect(second.firstObservation).toBe(false);
    expect(second.previousHash).toBe(hashSelector("v1"));
  });

  it("reports a change and updates the stored hash when the value differs", async () => {
    await compareAndUpdateWatchState({ filePath, jobId: "job-1", value: "v1" });
    const changed = await compareAndUpdateWatchState({ filePath, jobId: "job-1", value: "v2" });
    expect(changed.changed).toBe(true);
    expect(changed.previousHash).toBe(hashSelector("v1"));
    expect(changed.currentHash).toBe(hashSelector("v2"));

    const stored = await readWatchState({ filePath, jobId: "job-1" });
    expect(stored?.hash).toBe(hashSelector("v2"));
  });

  it("does not persist when update is false (peek)", async () => {
    const peek = await compareAndUpdateWatchState({
      filePath,
      jobId: "job-1",
      value: "v1",
      update: false,
    });
    expect(peek.changed).toBe(true);
    expect(fs.existsSync(filePath)).toBe(false);
    const stored = await readWatchState({ filePath, jobId: "job-1" });
    expect(stored).toBeUndefined();
  });

  it("keeps separate slots per key and per job", async () => {
    await compareAndUpdateWatchState({ filePath, jobId: "job-1", key: "a", value: "1" });
    await compareAndUpdateWatchState({ filePath, jobId: "job-1", key: "b", value: "2" });
    await compareAndUpdateWatchState({ filePath, jobId: "job-2", value: "3" });

    // job-1/a unchanged, job-1/b unchanged, but a fresh key is a first observation.
    expect(
      (await compareAndUpdateWatchState({ filePath, jobId: "job-1", key: "a", value: "1" })).changed,
    ).toBe(false);
    expect(
      (await compareAndUpdateWatchState({ filePath, jobId: "job-1", key: "c", value: "1" }))
        .firstObservation,
    ).toBe(true);
    expect((await readWatchState({ filePath, jobId: "job-2" }))?.hash).toBe(hashSelector("3"));
  });

  it("serializes concurrent writes without losing entries", async () => {
    await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        compareAndUpdateWatchState({ filePath, jobId: `job-${i}`, value: `val-${i}` }),
      ),
    );
    const file = JSON.parse(fs.readFileSync(filePath, "utf-8")) as {
      jobs: Record<string, unknown>;
    };
    expect(Object.keys(file.jobs)).toHaveLength(25);
  });

  it("clears watch state for a job", async () => {
    await compareAndUpdateWatchState({ filePath, jobId: "job-1", value: "v1" });
    await clearWatchState({ filePath, jobId: "job-1" });
    expect(await readWatchState({ filePath, jobId: "job-1" })).toBeUndefined();
  });

  it("treats a missing store file as empty", async () => {
    const result = await compareAndUpdateWatchState({
      filePath: path.join(dir, "does-not-exist-yet.json"),
      jobId: "job-1",
      value: "v1",
      update: false,
    });
    expect(result.firstObservation).toBe(true);
  });

  it("accepts an empty observed value as a real state and detects transitions", async () => {
    const baseline = await compareAndUpdateWatchState({ filePath, jobId: "job-1", value: "" });
    expect(baseline.firstObservation).toBe(true);
    expect(baseline.currentHash).toBe(hashSelector(""));
    // empty -> empty is no change
    expect((await compareAndUpdateWatchState({ filePath, jobId: "job-1", value: "" })).changed).toBe(
      false,
    );
    // empty -> non-empty is a change (transition out of the empty state)
    expect(
      (await compareAndUpdateWatchState({ filePath, jobId: "job-1", value: "err" })).changed,
    ).toBe(true);
  });

  it("self-heals from a corrupt store file instead of throwing", async () => {
    fs.writeFileSync(filePath, "{ this is not valid json", "utf-8");
    // Must not throw; the corrupt file is treated as empty and rewritten clean.
    const result = await compareAndUpdateWatchState({ filePath, jobId: "job-1", value: "v1" });
    expect(result.firstObservation).toBe(true);
    expect((await readWatchState({ filePath, jobId: "job-1" }))?.hash).toBe(hashSelector("v1"));
    // The file is now valid JSON again.
    expect(() => JSON.parse(fs.readFileSync(filePath, "utf-8"))).not.toThrow();
  });
});
