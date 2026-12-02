import { afterEach, describe, expect, it, vi } from "vitest";
import {
  flushEngramFoldNotifications,
  recordEngramSleepFoldMutation,
  resetEngramFoldNotificationsForTests,
  toEngramFoldRelativePath,
} from "./fold-notify.js";

describe("engram fold-notify", () => {
  afterEach(() => {
    resetEngramFoldNotificationsForTests();
    vi.useRealTimers();
  });

  it("translates two-zone and legacy system_root paths to Fold-relative paths", () => {
    expect(toEngramFoldRelativePath("/ws/space-a", "memory/inbox/note.md", "memory")).toBe("inbox/note.md");
    expect(toEngramFoldRelativePath("/ws/space-a", "memory/concepts/topic.md", "memory")).toBe("concepts/topic.md");
    // Contract files outside memory/ are not indexed by Fold.
    expect(toEngramFoldRelativePath("/ws/space-a", "README.md", "memory")).toBeNull();
    expect(toEngramFoldRelativePath("/ws/space-a", "WRITE.md", "memory")).toBeNull();

    // Legacy layout indexes the space root directly.
    expect(toEngramFoldRelativePath("/ws/legacy", "inbox/note.md", ".")).toBe("inbox/note.md");
    expect(toEngramFoldRelativePath("/ws/legacy", "concepts/topic.md", ".")).toBe("concepts/topic.md");
  });

  it("batches writes, moves, and deletes per slug and flushes immediately on completion", async () => {
    const calls: Array<{ slug: string; changed: string[]; removed: string[] }> = [];
    const notifyFn = vi.fn(async (slug: string, files: { changed: string[]; removed: string[] }) => {
      calls.push({ slug, changed: [...files.changed].toSorted(), removed: [...files.removed].toSorted() });
    });

    recordEngramSleepFoldMutation({
      slug: "team-mem",
      systemRoot: "/ws/team-mem",
      indexedRoot: "memory",
      changed: ["memory/concepts/a.md"],
      notifyFn,
    });
    // Move inbox/raw.md -> memory/events/raw.md
    recordEngramSleepFoldMutation({
      slug: "team-mem",
      systemRoot: "/ws/team-mem",
      indexedRoot: "memory",
      removed: ["memory/inbox/raw.md"],
      changed: ["memory/events/raw.md"],
      notifyFn,
    });
    // Write then delete collapses to removed only.
    recordEngramSleepFoldMutation({
      slug: "team-mem",
      systemRoot: "/ws/team-mem",
      indexedRoot: "memory",
      changed: ["memory/inbox/ephemeral.md"],
      notifyFn,
    });
    recordEngramSleepFoldMutation({
      slug: "team-mem",
      systemRoot: "/ws/team-mem",
      indexedRoot: "memory",
      removed: ["memory/inbox/ephemeral.md"],
      notifyFn,
    });
    // Contract file outside indexedRoot is ignored.
    recordEngramSleepFoldMutation({
      slug: "team-mem",
      systemRoot: "/ws/team-mem",
      indexedRoot: "memory",
      changed: ["README.md"],
      notifyFn,
    });

    expect(calls).toHaveLength(0);

    const flushed = await flushEngramFoldNotifications("team-mem");
    expect(flushed).toBe(true);
    expect(calls).toEqual([
      {
        slug: "team-mem",
        changed: ["concepts/a.md", "events/raw.md"],
        removed: ["inbox/ephemeral.md", "inbox/raw.md"],
      },
    ]);

    // Second flush is a no-op.
    expect(await flushEngramFoldNotifications("team-mem")).toBe(false);
    expect(notifyFn).toHaveBeenCalledTimes(1);
  });

  it("flushes automatically after the debounce window if Sleep never calls complete", async () => {
    vi.useFakeTimers();
    const notifyFn = vi.fn(async () => undefined);

    recordEngramSleepFoldMutation({
      slug: "timed-out",
      systemRoot: "/ws/timed-out",
      indexedRoot: "memory",
      removed: ["memory/inbox/stale.md"],
      notifyFn,
    });

    await vi.advanceTimersByTimeAsync(2_100);
    expect(notifyFn).toHaveBeenCalledWith("timed-out", { changed: [], removed: ["inbox/stale.md"] });
  });

  it("swallows Fold transport errors so Sleep completion is never blocked", async () => {
    const notifyFn = vi.fn(async () => {
      throw new Error("fold unreachable");
    });
    recordEngramSleepFoldMutation({
      slug: "down-space",
      systemRoot: "/ws/down-space",
      indexedRoot: "memory",
      changed: ["memory/concepts/x.md"],
      notifyFn,
    });

    await expect(flushEngramFoldNotifications("down-space")).resolves.toBe(false);
  });

  it("re-queues and retries when Fold replies 'already in progress'", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const notifyFn = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        return { job_id: "", message: "Indexing already in progress for project" };
      }
      return { job_id: "job-42", message: "queued" };
    });

    recordEngramSleepFoldMutation({
      slug: "busy-space",
      systemRoot: "/ws/busy-space",
      indexedRoot: "memory",
      removed: ["memory/inbox/moved.md"],
      changed: ["memory/concepts/moved.md"],
      notifyFn,
      retryDelayMs: 5_000,
    });

    // First flush sees "already in progress" and schedules retry.
    await expect(flushEngramFoldNotifications("busy-space")).resolves.toBe(false);
    expect(notifyFn).toHaveBeenCalledTimes(1);

    // After retryDelayMs, the batch is re-sent and accepted.
    await vi.advanceTimersByTimeAsync(5_100);
    expect(notifyFn).toHaveBeenCalledTimes(2);
    expect(notifyFn).toHaveBeenLastCalledWith("busy-space", {
      changed: ["concepts/moved.md"],
      removed: ["inbox/moved.md"],
    });
  });
});
