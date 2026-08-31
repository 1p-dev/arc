import { describe, expect, it } from "vitest";

import { lockKeyFor, withWorkspaceFileLocks } from "../../easyclaw/src/workspaces/tools.js";
import type { WorkspaceRef } from "../../easyclaw/src/orchestration/types.js";

/**
 * The per-file lock, pinned before the module moves. Carried obligation from
 * this chunk's coverage matrix (row "a"), which recorded the mutex as a KNOWN
 * LIMIT and named its KEY as the thing to pin when the file tools moved.
 *
 * These cases drive the lock directly rather than racing two tool calls. That
 * was the first attempt and it was abandoned on the evidence: six concurrent
 * workspace_edit_file calls pass with the lock REMOVED ENTIRELY, because the
 * read-modify-write window inside one tool call does not reliably interleave
 * under the test harness. A concurrency test that goes green against no lock
 * at all is worse than no test, so the serialisation is pinned where it is
 * deterministic and the key is pinned as the pure function it is.
 *
 * The limit itself is unchanged and still real: this is an IN-PROCESS mutex,
 * so two gateway processes editing one file still race. Nothing here claims
 * otherwise.
 */

function ref(uri: string): WorkspaceRef {
  return { provider: "local", uri } as WorkspaceRef;
}

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};

describe("the lock key is the resolved absolute path", () => {
  it("collapses the two ways of addressing one physical file onto one key", () => {
    // resolveAccessibleRef folds basePath into ref.uri before this is called,
    // so {basePath: "docs", path: "notes.md"} arrives as a ref at .../ws/docs.
    // Both spellings must produce the same key or the two callers take
    // different locks and one update is silently lost.
    expect(lockKeyFor(ref("/srv/ws"), "docs/notes.md"))
      .toBe(lockKeyFor(ref("/srv/ws/docs"), "notes.md"));
  });

  it("collapses a path that walks back on itself", () => {
    expect(lockKeyFor(ref("/srv/ws"), "docs/../docs/notes.md"))
      .toBe(lockKeyFor(ref("/srv/ws"), "docs/notes.md"));
  });

  it("keeps genuinely different files apart", () => {
    expect(lockKeyFor(ref("/srv/ws"), "docs/a.md"))
      .not.toBe(lockKeyFor(ref("/srv/ws"), "docs/b.md"));
  });
});

describe("the lock serialises by key", () => {
  it("holds a second caller on the same key until the first finishes", async () => {
    const gate = deferred();
    const order: string[] = [];

    const first = withWorkspaceFileLocks(["/srv/ws/notes.md"], async () => {
      order.push("first-in");
      await gate.promise;
      order.push("first-out");
    });
    const second = withWorkspaceFileLocks(["/srv/ws/notes.md"], async () => {
      order.push("second-in");
    });

    // A macrotask turn rather than a counted number of microtask hops. The
    // queue's own chain length is an implementation detail -- it changed when
    // the hand-rolled lock was collapsed onto the shared primitive -- and a
    // test that counts hops breaks on a refactor that keeps the contract. By
    // the time a timeout fires, anything not being held has run.
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    // The second body has not run: this is the whole contract, and it is what
    // a write racing an edit on one file depends on.
    expect(order).toEqual(["first-in"]);

    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(["first-in", "first-out", "second-in"]);
  });

  it("lets unrelated files proceed at the same time", async () => {
    const gate = deferred();
    const order: string[] = [];

    const held = withWorkspaceFileLocks(["/srv/ws/a.md"], async () => {
      order.push("a-in");
      await gate.promise;
    });
    await withWorkspaceFileLocks(["/srv/ws/b.md"], async () => {
      order.push("b-done");
    });

    // b did not wait for a. One busy file must not stall the whole workspace.
    expect(order).toEqual(["a-in", "b-done"]);
    gate.resolve();
    await held;
  });

  it("releases the key when the body throws", async () => {
    await expect(
      withWorkspaceFileLocks(["/srv/ws/notes.md"], async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    // A failed write must not leave the file locked for the rest of the
    // process: the next caller gets the key straight away.
    await expect(
      withWorkspaceFileLocks(["/srv/ws/notes.md"], async () => "second call ran"),
    ).resolves.toBe("second call ran");
  });
});

describe("locking two files at once", () => {
  it("takes them in a canonical order, so two opposite moves cannot deadlock", async () => {
    const a = "/srv/ws/a.md";
    const b = "/srv/ws/b.md";
    // workspace_move_file locks source and destination together. Two moves in
    // opposite directions arriving at once is the classic ABBA deadlock, and
    // the sort inside withWorkspaceFileLocks is what prevents it. Without it
    // this test does not fail -- it HANGS -- so the timeout is the assertion.
    const results = await Promise.all([
      withWorkspaceFileLocks([a, b], async () => "a-then-b"),
      withWorkspaceFileLocks([b, a], async () => "b-then-a"),
    ]);
    expect(results).toEqual(["a-then-b", "b-then-a"]);
  });

  it("does not deadlock on itself when both keys are the same file", async () => {
    // A move whose source and destination resolve to one path would take the
    // same key twice and wait for itself; the dedupe is what stops that.
    await expect(
      withWorkspaceFileLocks(["/srv/ws/a.md", "/srv/ws/a.md"], async () => "ran"),
    ).resolves.toBe("ran");
  });
});
