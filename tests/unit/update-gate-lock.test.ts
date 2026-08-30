// ---------------------------------------------------------------------------
// Walkthrough lock — the single-run guard on the update gate. The
// load-bearing property tested throughout: EVERY degenerate lock state
// (stale, malformed, future-stamped, missing db) degrades OPEN — acquisition
// succeeds and the directive fires. A lock can delay a walkthrough by at most
// UPDATE_LOCK_STALE_MS of holder silence; it can never block one.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  beginUpdateWalkthrough,
  buildMainUpdateDirective,
  clearUpdateGate,
  readUpdateStatus,
  refreshUpdateLockIfMine,
  updateDbPath,
  UPDATE_LOCK_STALE_MS,
} from "../../easyclaw/src/update-gate/index.js";

let tmpDir: string;
// The gate takes the shipped-notes directory as an argument, so each test owns
// a private one. Nothing here depends on what this checkout happens to ship.
let shippedUpdatesDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "update-gate-lock-"));
  shippedUpdatesDir = fs.mkdtempSync(path.join(os.tmpdir(), "update-gate-lock-notes-"));
});

afterEach(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(shippedUpdatesDir, { recursive: true, force: true }); } catch {}
});

function readDb() {
  return JSON.parse(fs.readFileSync(updateDbPath(tmpDir), "utf-8"));
}

function writeDb(obj: Record<string, unknown>) {
  fs.mkdirSync(path.dirname(updateDbPath(tmpDir)), { recursive: true });
  fs.writeFileSync(updateDbPath(tmpDir), JSON.stringify(obj));
}

function isoAgo(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

const SESSION_A = "agent:main:aa:aaaaaaaa-0000-0000-0000-000000000001";
const SESSION_B = "agent:main:aa:bbbbbbbb-0000-0000-0000-000000000002";
const TARGET_VERSION = "0.2.18";

describe("beginUpdateWalkthrough", () => {
  it("acquires a free lock and preserves the rest of the db", async () => {
    writeDb({ lastVersion: "0.1.4", updatedAt: isoAgo(0), clearedReason: "prior-run" });
    const res = await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_A,
      targetVersion: TARGET_VERSION,
    });
    expect(res.acquired).toBe(true);
    if (res.acquired) expect(res.tookOver).toBe("none");
    const db = readDb();
    expect(db.lastVersion).toBe("0.1.4");
    expect(db.clearedReason).toBe("prior-run");
    expect(db.inProgress.sessionKey).toBe(SESSION_A);
    expect(db.inProgress.targetVersion).toBe(TARGET_VERSION);
  });

  it("refuses a second session while the holder is fresh", async () => {
    writeDb({ lastVersion: "0.1.4", updatedAt: isoAgo(0) });
    await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_A,
      targetVersion: TARGET_VERSION,
    });
    const res = await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_B,
      targetVersion: TARGET_VERSION,
    });
    expect(res.acquired).toBe(false);
    if (!res.acquired) {
      expect(res.heldBySessionKey).toBe(SESSION_A);
      expect(res.lastActiveMinutes).toBe(0);
    }
    expect(readDb().inProgress.sessionKey).toBe(SESSION_A);
  });

  it("re-acquiring your own lock keeps startedAt (tookOver: own)", async () => {
    writeDb({ lastVersion: "0.1.4", updatedAt: isoAgo(0) });
    const first = await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_A,
      targetVersion: TARGET_VERSION,
    });
    const again = await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_A,
      targetVersion: TARGET_VERSION,
    });
    expect(again.acquired).toBe(true);
    if (again.acquired && first.acquired) {
      expect(again.tookOver).toBe("own");
      expect(again.startedAt).toBe(first.startedAt);
    }
  });

  it("force takes over a live walkthrough (tookOver: forced)", async () => {
    writeDb({ lastVersion: "0.1.4", updatedAt: isoAgo(0) });
    await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_A,
      targetVersion: TARGET_VERSION,
    });
    const res = await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_B,
      targetVersion: TARGET_VERSION,
      force: true,
    });
    expect(res.acquired).toBe(true);
    if (res.acquired) expect(res.tookOver).toBe("forced");
    expect(readDb().inProgress.sessionKey).toBe(SESSION_B);
  });

  it("supersedes a fresh claim belonging to an earlier platform version", async () => {
    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: "0.2.17",
        startedAt: isoAgo(5 * 60_000),
        lastSeenAt: isoAgo(0),
      },
    });

    const res = await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_B,
      targetVersion: TARGET_VERSION,
    });

    expect(res.acquired).toBe(true);
    if (res.acquired) expect(res.tookOver).toBe("superseded");
    expect(readDb().inProgress).toMatchObject({
      sessionKey: SESSION_B,
      targetVersion: TARGET_VERSION,
    });
  });

  it("a quiet holder expires: stale lock is taken over without force", async () => {
    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: TARGET_VERSION,
        startedAt: isoAgo(60 * 60_000),
        lastSeenAt: isoAgo(UPDATE_LOCK_STALE_MS + 60_000),
      },
    });
    const res = await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_B,
      targetVersion: TARGET_VERSION,
    });
    expect(res.acquired).toBe(true);
    if (res.acquired) expect(res.tookOver).toBe("stale");
    expect(readDb().inProgress.sessionKey).toBe(SESSION_B);
  });

  it("a malformed lock is ignored (degrade open)", async () => {
    writeDb({ lastVersion: "0.1.4", updatedAt: isoAgo(0), inProgress: { bogus: true } });
    const res = await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_B,
      targetVersion: TARGET_VERSION,
    });
    expect(res.acquired).toBe(true);
    if (res.acquired) expect(res.tookOver).toBe("none");
  });

  it("a future-stamped lock (clock skew) is treated as stale, not honoured forever", async () => {
    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: TARGET_VERSION,
        startedAt: isoAgo(0),
        lastSeenAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      },
    });
    const res = await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_B,
      targetVersion: TARGET_VERSION,
    });
    expect(res.acquired).toBe(true);
    if (res.acquired) expect(res.tookOver).toBe("stale");
  });

  it("a missing update-db acquires without inventing state (degrade open)", async () => {
    const res = await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_A,
      targetVersion: TARGET_VERSION,
    });
    expect(res.acquired).toBe(true);
    expect(fs.existsSync(updateDbPath(tmpDir))).toBe(false);
  });

  it("two simultaneous claims resolve to exactly one holder", async () => {
    writeDb({ lastVersion: "0.1.4", updatedAt: isoAgo(0) });
    const [a, b] = await Promise.all([
      beginUpdateWalkthrough({
        mainWorkspace: tmpDir,
        sessionKey: SESSION_A,
        targetVersion: TARGET_VERSION,
      }),
      beginUpdateWalkthrough({
        mainWorkspace: tmpDir,
        sessionKey: SESSION_B,
        targetVersion: TARGET_VERSION,
      }),
    ]);
    expect([a.acquired, b.acquired].filter(Boolean)).toHaveLength(1);
  });

  it("clearUpdateGate releases the lock and the next claim succeeds", async () => {
    writeDb({ lastVersion: "0.1.4", updatedAt: isoAgo(0) });
    await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_A,
      targetVersion: TARGET_VERSION,
    });
    await clearUpdateGate({ mainWorkspace: tmpDir, currentVersion: "0.2.19" });
    expect(readDb().inProgress).toBeUndefined();
    const res = await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_B,
      targetVersion: TARGET_VERSION,
    });
    expect(res.acquired).toBe(true);
  });
});

describe("refreshUpdateLockIfMine", () => {
  it("bumps lastSeenAt for the holder once past the throttle, keeping startedAt", async () => {
    const old = isoAgo(2 * 60_000);
    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: TARGET_VERSION,
        startedAt: old,
        lastSeenAt: old,
      },
    });
    await refreshUpdateLockIfMine({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_A,
      targetVersion: TARGET_VERSION,
    });
    expect(readDb().inProgress.lastSeenAt).not.toBe(old);
    expect(readDb().inProgress.startedAt).toBe(old);
  });

  it("never touches a lock held by someone else", async () => {
    const old = isoAgo(2 * 60_000);
    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: TARGET_VERSION,
        startedAt: old,
        lastSeenAt: old,
      },
    });
    await refreshUpdateLockIfMine({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_B,
      targetVersion: TARGET_VERSION,
    });
    expect(readDb().inProgress.lastSeenAt).toBe(old);
  });

  it("never carries the holder's heartbeat into a later platform version", async () => {
    const old = isoAgo(2 * 60_000);
    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: "0.2.17",
        startedAt: old,
        lastSeenAt: old,
      },
    });
    await refreshUpdateLockIfMine({
      mainWorkspace: tmpDir,
      sessionKey: SESSION_A,
      targetVersion: TARGET_VERSION,
    });
    expect(readDb().inProgress.lastSeenAt).toBe(old);
  });
});

describe("buildMainUpdateDirective with the lock", () => {
  function arrangePending() {
    fs.mkdirSync(path.join(shippedUpdatesDir, "2098"), { recursive: true });
    fs.writeFileSync(path.join(shippedUpdatesDir, "2098", "0.2.18.md"), "test update\n");
  }

  it("fires normally when no lock exists", async () => {
    arrangePending();
    writeDb({ lastVersion: "0.1.4", updatedAt: isoAgo(0) });
    const d = await buildMainUpdateDirective({ mainWorkspace: tmpDir, currentVersion: "0.2.18", shippedUpdatesDir, sessionKey: SESSION_A });
    expect(d).toContain("## Platform update pending");
    expect(d).toContain("skills_load");
  });

  it("stands another session down while the holder is fresh", async () => {
    arrangePending();
    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: TARGET_VERSION,
        startedAt: isoAgo(5 * 60_000),
        lastSeenAt: isoAgo(60_000),
      },
    });
    const d = await buildMainUpdateDirective({ mainWorkspace: tmpDir, currentVersion: "0.2.18", shippedUpdatesDir, sessionKey: SESSION_B });
    expect(d).toContain("already being handled in another chat");
    expect(d).not.toContain("Shipped updates folder");
    expect(d).toContain("cannot stick");
  });

  it("keeps firing for the holder and heartbeats its lock", async () => {
    arrangePending();
    const old = isoAgo(5 * 60_000);
    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: TARGET_VERSION,
        startedAt: old,
        lastSeenAt: old,
      },
    });
    const d = await buildMainUpdateDirective({ mainWorkspace: tmpDir, currentVersion: "0.2.18", shippedUpdatesDir, sessionKey: SESSION_A });
    expect(d).toContain("## Platform update pending");
    expect(readDb().inProgress.lastSeenAt).not.toBe(old);
  });

  it("does not let an earlier-version holder suppress or heartbeat the new release", async () => {
    arrangePending();
    const old = isoAgo(5 * 60_000);
    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: "0.2.17",
        startedAt: old,
        lastSeenAt: old,
      },
    });

    const d = await buildMainUpdateDirective({
      mainWorkspace: tmpDir,
      currentVersion: TARGET_VERSION,
      shippedUpdatesDir,
      sessionKey: SESSION_A,
    });

    expect(d).toContain("## Platform update pending");
    expect(d).toContain("earlier platform version was ignored");
    expect(d).not.toContain("already being handled in another chat");
    expect(readDb().inProgress.lastSeenAt).toBe(old);
  });

  it("fires with a went-quiet hint over a stale lock", async () => {
    arrangePending();
    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: TARGET_VERSION,
        startedAt: isoAgo(60 * 60_000),
        lastSeenAt: isoAgo(UPDATE_LOCK_STALE_MS + 60_000),
      },
    });
    const d = await buildMainUpdateDirective({ mainWorkspace: tmpDir, currentVersion: "0.2.18", shippedUpdatesDir, sessionKey: SESSION_B });
    expect(d).toContain("## Platform update pending");
    expect(d).toContain("went quiet");
  });

  it("fires the FULL directive when the caller has no session identity (degrade open)", async () => {
    arrangePending();
    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: TARGET_VERSION,
        startedAt: isoAgo(60_000),
        lastSeenAt: isoAgo(0),
      },
    });
    const d = await buildMainUpdateDirective({ mainWorkspace: tmpDir, currentVersion: "0.2.18", shippedUpdatesDir });
    expect(d).toContain("## Platform update pending");
    expect(d).not.toContain("already being handled");
  });

  it("stays silent when nothing is pending, lock or no lock", async () => {
    writeDb({
      lastVersion: "0.2.18",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: TARGET_VERSION,
        startedAt: isoAgo(60_000),
        lastSeenAt: isoAgo(0),
      },
    });
    const d = await buildMainUpdateDirective({ mainWorkspace: tmpDir, currentVersion: "0.2.18", shippedUpdatesDir, sessionKey: SESSION_B });
    expect(d).toBe("");
  });
});

describe("readUpdateStatus inProgress", () => {
  it("reports a fresh lock and hides a stale one", async () => {
    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: TARGET_VERSION,
        startedAt: isoAgo(60_000),
        lastSeenAt: isoAgo(0),
      },
    });
    let status = await readUpdateStatus({ mainWorkspace: tmpDir, currentVersion: "0.2.18", shippedUpdatesDir });
    expect(status.inProgress?.sessionKey).toBe(SESSION_A);

    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: TARGET_VERSION,
        startedAt: isoAgo(60 * 60_000),
        lastSeenAt: isoAgo(UPDATE_LOCK_STALE_MS + 60_000),
      },
    });
    status = await readUpdateStatus({ mainWorkspace: tmpDir, currentVersion: "0.2.18", shippedUpdatesDir });
    expect(status.inProgress).toBeNull();
  });

  it("hides a fresh lock belonging to an earlier platform version", async () => {
    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        targetVersion: "0.2.17",
        startedAt: isoAgo(60_000),
        lastSeenAt: isoAgo(0),
      },
    });

    const status = await readUpdateStatus({
      mainWorkspace: tmpDir,
      currentVersion: TARGET_VERSION,
      shippedUpdatesDir,
    });

    expect(status.inProgress).toBeNull();
  });

  it("hides a legacy fresh lock that predates version-scoped claims", async () => {
    writeDb({
      lastVersion: "0.1.4",
      updatedAt: isoAgo(0),
      inProgress: {
        sessionKey: SESSION_A,
        startedAt: isoAgo(60_000),
        lastSeenAt: isoAgo(0),
      },
    });

    const status = await readUpdateStatus({
      mainWorkspace: tmpDir,
      currentVersion: TARGET_VERSION,
      shippedUpdatesDir,
    });

    expect(status.inProgress).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Canonical walkthrough session — the identity that makes a reload resume the
// operator's walkthrough instead of opening an empty chat that then reads as a
// rival one and offers to take over itself.
// ---------------------------------------------------------------------------

describe("canonical walkthrough session", () => {
  beforeEach(() => {
    fs.mkdirSync(path.join(shippedUpdatesDir, "2098"), { recursive: true });
    fs.writeFileSync(path.join(shippedUpdatesDir, "2098", "0.2.18.md"), "test update\n");
  });

  it("mints once and returns the same key to every later read", async () => {
    writeDb({ lastVersion: "0.1.4", updatedAt: isoAgo(0) });

    const first = await readUpdateStatus({ mainWorkspace: tmpDir, currentVersion: TARGET_VERSION, shippedUpdatesDir });
    expect(first.pending).toBe(true);
    expect(first.walkthroughSessionKey).toMatch(/^agent:main:aa:[0-9a-f-]{36}$/);

    const second = await readUpdateStatus({ mainWorkspace: tmpDir, currentVersion: TARGET_VERSION, shippedUpdatesDir });
    expect(second.walkthroughSessionKey).toBe(first.walkthroughSessionKey);
    expect(readDb().walkthroughSession.targetVersion).toBe(TARGET_VERSION);
  });

  it("preserves the rest of the db when it mints", async () => {
    writeDb({ lastVersion: "0.1.4", updatedAt: isoAgo(0), clearedReason: "prior-run" });
    await readUpdateStatus({ mainWorkspace: tmpDir, currentVersion: TARGET_VERSION, shippedUpdatesDir });
    const db = readDb();
    expect(db.lastVersion).toBe("0.1.4");
    expect(db.clearedReason).toBe("prior-run");
  });

  it("gives each release its own session", async () => {
    writeDb({ lastVersion: "0.1.4", updatedAt: isoAgo(0) });
    const first = await readUpdateStatus({ mainWorkspace: tmpDir, currentVersion: TARGET_VERSION, shippedUpdatesDir });

    fs.writeFileSync(path.join(shippedUpdatesDir, "2098", "0.2.19.md"), "next update\n");
    const next = await readUpdateStatus({ mainWorkspace: tmpDir, currentVersion: "0.2.19", shippedUpdatesDir });

    expect(next.walkthroughSessionKey).not.toBe(first.walkthroughSessionKey);
    expect(readDb().walkthroughSession.targetVersion).toBe("0.2.19");
  });

  it("retires the session when the walkthrough records a terminal result", async () => {
    writeDb({ lastVersion: "0.1.4", updatedAt: isoAgo(0) });
    await readUpdateStatus({ mainWorkspace: tmpDir, currentVersion: TARGET_VERSION, shippedUpdatesDir });
    expect(readDb().walkthroughSession).toBeDefined();

    await clearUpdateGate({ mainWorkspace: tmpDir, currentVersion: TARGET_VERSION });
    expect(readDb().walkthroughSession).toBeUndefined();
  });

  it("mints nothing while no update is pending", async () => {
    writeDb({ lastVersion: TARGET_VERSION, updatedAt: isoAgo(0) });
    const status = await readUpdateStatus({ mainWorkspace: tmpDir, currentVersion: TARGET_VERSION, shippedUpdatesDir });
    expect(status.pending).toBe(false);
    expect(status.walkthroughSessionKey).toBeNull();
    expect(readDb().walkthroughSession).toBeUndefined();
  });

  it("reports the lock under the canonical key once that session claims it", async () => {
    // The round trip that removes the takeover prompt on reload: the UI mounts
    // the canonical session, main claims the lock from inside it, and the next
    // status read shows a lock whose session key is the one the UI already has.
    writeDb({ lastVersion: "0.1.4", updatedAt: isoAgo(0) });
    const { walkthroughSessionKey } = await readUpdateStatus({
      mainWorkspace: tmpDir,
      currentVersion: TARGET_VERSION,
      shippedUpdatesDir,
    });

    const claim = await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: walkthroughSessionKey!,
      targetVersion: TARGET_VERSION,
    });
    expect(claim.acquired).toBe(true);

    const afterReload = await readUpdateStatus({
      mainWorkspace: tmpDir,
      currentVersion: TARGET_VERSION,
      shippedUpdatesDir,
    });
    expect(afterReload.walkthroughSessionKey).toBe(walkthroughSessionKey);
    expect(afterReload.inProgress?.sessionKey).toBe(walkthroughSessionKey);
  });

  it("re-claims as its own when the same session begins again after a reload", async () => {
    writeDb({ lastVersion: "0.1.4", updatedAt: isoAgo(0) });
    const { walkthroughSessionKey } = await readUpdateStatus({
      mainWorkspace: tmpDir,
      currentVersion: TARGET_VERSION,
      shippedUpdatesDir,
    });
    await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: walkthroughSessionKey!,
      targetVersion: TARGET_VERSION,
    });

    const again = await beginUpdateWalkthrough({
      mainWorkspace: tmpDir,
      sessionKey: walkthroughSessionKey!,
      targetVersion: TARGET_VERSION,
    });
    expect(again.acquired).toBe(true);
    if (again.acquired) expect(again.tookOver).toBe("own");
  });
});
