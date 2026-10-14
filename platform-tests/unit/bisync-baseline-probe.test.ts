import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bisyncSessionName } from "../../runtime/src/workspaces/mounts.js";
import { rcloneHasBisyncBaseline, workspaceSync, workspaceSyncMount } from "../../runtime/src/workspaces/sync.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { recordSyncBaseline } from "../../runtime/src/workspaces/sync-baselines.js";

// #556. Our own answer to "has this pair baselined?" is "is there a `done` row",
// and a pass whose outcome was never read leaves none — so a pair that HAS
// baselined can look unbaselined to us for ever, re-baselining on every pass and
// never propagating a deletion. rclone knows the truth: bisync writes its prior
// listings into the workdir, which persists in the cache volume.
//
// The listing's name is derived here, mirroring rclone's own
// cmd/bisync/bilib/canonical.go:
//
//   FsPath      local → path with a trailing slash; remote → "name:root/"
//   CanonicalPath  trim leading/trailing slashes, then replace [\s\\/:?*] with _
//   SessionName    canon(path1) + ".." + canon(path2), each with any {hexstring}
//                  config suffix stripped
//   listings       <workdir>/<session>.path1.lst and .path2.lst
//
// It is NOT a stable API, which is why every caller reads a name that does not
// resolve as "not baselined" — the answer we gave before asking at all.

describe("bisyncSessionName (#556)", () => {
  it("names a local/remote pair the way rclone does", () => {
    // rclone replaces only [\s\\/:?*], so the hyphen in `player-one` stays.
    expect(bisyncSessionName("/player-one/workspaces/main/knowledge", "gdrive:Knowledge"))
      .toBe("player-one_workspaces_main_knowledge..gdrive_Knowledge");
  });

  it("does not care whether the caller passed a trailing slash", () => {
    // rclone appends one itself before canonicalising, so both spellings of the
    // same pair must find the same listing file.
    expect(bisyncSessionName("/data/ws/", "drive:Folder/"))
      .toBe(bisyncSessionName("/data/ws", "drive:Folder"));
  });

  it("replaces every character rclone replaces, not merely the separators", () => {
    // [\s\\/:?*] — spaces and query/star characters appear in real Drive folder
    // names, and getting one wrong points us at a file that does not exist.
    expect(bisyncSessionName("/data/My Files", "drive:Q? and *star"))
      .toBe("data_My_Files..drive_Q__and__star");
  });

  it("strips a {hexstring} config suffix, as rclone does so backend flags cannot rename the session", () => {
    expect(bisyncSessionName("/data/ws", "gdrive{4f2a9c}:Knowledge"))
      .toBe("data_ws..gdrive_Knowledge");
  });

  it("keeps the two sides distinguishable, so a mirrored pair is not the same session", () => {
    const forward = bisyncSessionName("/data/ws", "drive:Folder");
    const reversed = bisyncSessionName("drive:Folder", "/data/ws");
    expect(forward).not.toBe(reversed);
    expect(forward.split("..")).toHaveLength(2);
  });

  it("is stable for a Windows-style local path, which canonicalises to the same shape", () => {
    // The runtime runs on Linux, but the derivation must not depend on the
    // separator: a backslash is in rclone's replacement set too.
    expect(bisyncSessionName("C:\\data\\ws", "drive:Folder")).toBe("C__data_ws..drive_Folder");
  });
});

/** Answer the rc endpoints the probe uses; anything else is a plain success. */
function mockRclone(handlers: {
  paths?: () => Response;
  stat?: (body: Record<string, unknown>) => Response;
  onStat?: (body: Record<string, unknown>) => void;
}): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (url.endsWith("/config/paths")) {
      return handlers.paths?.() ?? new Response(JSON.stringify({ cache: "/config/.cache/rclone" }), { status: 200 });
    }
    if (url.endsWith("/operations/stat")) {
      handlers.onStat?.(body);
      return handlers.stat?.(body) ?? new Response(JSON.stringify({ item: null }), { status: 200 });
    }
    // The submit answers with a job id, and the job/status poll that follows
    // answers FINISHED. `workspaceSync` resolves on submit but its queued task
    // goes on to pollOperationToCompletion, which sleeps 2s between polls: an
    // unfinished answer leaves a timer that fires after afterEach has closed
    // this test's database, against the NEXT test's ("database is not open",
    // seen as a flake) -- or, after the last test, against the real default
    // path. Finishing the job here ends the poll inside the test that started it.
    if (url.endsWith("/job/status")) {
      return new Response(JSON.stringify({ finished: true, success: true, error: "", output: { error: false, result: "" } }), { status: 200 });
    }
    if (url.endsWith("/core/stats")) {
      return new Response(JSON.stringify({ lastError: "" }), { status: 200 });
    }
    return new Response(JSON.stringify({ jobid: 7 }), { status: 200 });
  });
}

const found = () => new Response(JSON.stringify({ item: { Name: "x.path1.lst", Size: 120 } }), { status: 200 });

describe("rcloneHasBisyncBaseline (#556)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("asks rclone where its cache is and stats the pair's own listing there", async () => {
    let asked: Record<string, unknown> | null = null;
    mockRclone({ stat: found, onStat: (body) => { asked = body; } });

    await expect(rcloneHasBisyncBaseline({ localPath: "/data/ws", remoteFsPath: "drive:Folder" })).resolves.toBe(true);
    // The cache root comes from rclone (config/paths), never from a constant of
    // ours, and `fs: "/"` addresses the rclone container's own filesystem.
    expect(asked).toEqual({ fs: "/", remote: "config/.cache/rclone/bisync/data_ws..drive_Folder.path1.lst" });
  });

  it("says not-baselined when rclone has no such listing", async () => {
    mockRclone({});
    await expect(rcloneHasBisyncBaseline({ localPath: "/data/ws", remoteFsPath: "drive:Folder" })).resolves.toBe(false);
  });

  // The safety property: every way of failing answers "not baselined", which is
  // the behaviour we had before asking. Being wrong costs one re-baseline; it
  // can never let a two-way pass delete on the strength of a listing that is
  // not there.
  it.each([
    ["config/paths errors", { paths: () => new Response("nope", { status: 500 }) }],
    ["config/paths omits the cache", { paths: () => new Response(JSON.stringify({}), { status: 200 }) }],
    ["operations/stat errors", { stat: () => new Response("nope", { status: 500 }) }],
    ["operations/stat is missing entirely", { stat: () => new Response(JSON.stringify({ error: "method not found" }), { status: 404 }) }],
  ])("degrades to not-baselined when %s", async (_label, handlers) => {
    mockRclone(handlers as Parameters<typeof mockRclone>[0]);
    await expect(rcloneHasBisyncBaseline({ localPath: "/data/ws", remoteFsPath: "drive:Folder" })).resolves.toBe(false);
  });
});

describe("the probe only ever removes a needless re-baseline (#556)", () => {
  let root: string;
  const NOW = "2026-08-22T10:00:00.000Z";

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "player-one-baseline-probe-"));
    setDbPathForTests(path.join(root, "orchestration.db"));
    getDb().prepare(
      `INSERT INTO workspace_remotes (id, remoteName, provider, connectionRefId, connectionProjectId, createdAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("remote-1", "drive", "gdrive", null, "project-1", NOW);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    closeDb();
    setDbPathForTests(null);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  });

  const submit = (probeExistingBaseline: boolean) => workspaceSyncMount({
    workspaceId: "ws-1",
    localBasePath: "/workspace",
    remoteId: "remote-1",
    mountId: "mount-1",
    remotePath: "Knowledge",
    localSubPath: "knowledge",
    direction: "bisync",
    resync: true,
    probeExistingBaseline,
  });
  const rowResync = (operationId: string) =>
    (getDb().prepare("SELECT resync FROM sync_operations WHERE id = ?").get(operationId) as Record<string, unknown>).resync;

  it("drops the re-baseline when rclone already holds the pair's listing", async () => {
    mockRclone({ stat: found });
    const { operationId } = await submit(true);
    // The row is the evidence #492 added: this pass was an ordinary two-way
    // sync, so it could propagate deletions.
    expect(rowResync(operationId)).toBe(0);
  });

  it("keeps the re-baseline when rclone has no listing either", async () => {
    mockRclone({});
    const { operationId } = await submit(true);
    expect(rowResync(operationId)).toBe(1);
  });

  it("never second-guesses a re-baseline the caller did not infer", async () => {
    // An operator's Full resync sets forceResync, so the caller does not ask to
    // probe: it must re-baseline even though rclone holds a listing.
    mockRclone({ stat: found });
    const { operationId } = await submit(false);
    expect(rowResync(operationId)).toBe(1);
  });
});

describe("the job path asks the same question (#559)", () => {
  // #556 fixed the mount path; `workspaceSync` (the job path) had the identical
  // defect and was left with it. Its `firstBisync` is always inferred -- this
  // path has no operator-forced re-baseline -- so the probe always applies.
  let root: string;
  const NOW = "2026-08-22T10:00:00.000Z";

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "player-one-jobpath-probe-"));
    setDbPathForTests(path.join(root, "orchestration.db"));
    const db = getDb();
    db.prepare(
      `INSERT INTO jobs (id, title, description, createdAt, updatedAt, workspaces)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("job-1", "Job", "desc", NOW, NOW, JSON.stringify([{ provider: "local", uri: "/workspace/job-1" }]));
    db.prepare(
      `INSERT INTO workspace_remotes (id, remoteName, provider, connectionRefId, connectionProjectId, createdAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("remote-1", "drive", "gdrive", null, "project-1", NOW);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    closeDb();
    setDbPathForTests(null);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  });

  const sync = () => workspaceSync({
    jobId: "job-1",
    remoteId: "remote-1",
    direction: "bisync",
    subPath: "knowledge",
  });
  const rowResync = (operationId: string) =>
    (getDb().prepare("SELECT resync FROM sync_operations WHERE id = ?").get(operationId) as Record<string, unknown>).resync;

  it("does not re-baseline a pair rclone already holds a listing for", async () => {
    // No `done` row exists, so the legacy answer is "never baselined" -- the
    // state a reaped outcome leaves behind, and the one that used to re-baseline
    // this pair for ever.
    mockRclone({ stat: found });
    const { operationId } = await sync();
    // The row records what was actually submitted, not what was first inferred.
    expect(rowResync(operationId)).toBe(0);
  });

  it("still re-baselines when rclone has no listing either", async () => {
    mockRclone({});
    const { operationId } = await sync();
    expect(rowResync(operationId)).toBe(1);
  });

  it("degrades to re-baselining when rclone cannot answer", async () => {
    // Same fail-safe as the mount path: an unanswerable probe gives the answer
    // we gave before asking, never a confident "already baselined".
    mockRclone({ paths: () => new Response("nope", { status: 500 }) });
    const { operationId } = await sync();
    expect(rowResync(operationId)).toBe(1);
  });

  it("leaves an already-baselined pair alone without asking rclone at all", async () => {
    // A sync_baselines row is the record (#467 phase 2), so there is no
    // inferred re-baseline to rescue and no probe to run. A `done` log row
    // alone would NOT do this any more -- see sync-baselines-authority.test.ts.
    let statCalls = 0;
    recordSyncBaseline({ jobId: "job-1", remoteId: "remote-1", direction: "bisync", baselinedAt: NOW });
    mockRclone({ stat: found, onStat: () => { statCalls += 1; } });

    const { operationId } = await sync();
    expect(rowResync(operationId)).toBe(0);
    expect(statCalls).toBe(0);
  });
});

describe("a pair whose state dir moved to ~/.1p keeps its baseline (rulings 45 and 46)", () => {
  // The host step moves ~/.easy (mai) or ~/.openclaw (host.example.com) to ~/.1p and
  // rewrites workspaces.localPath, so every pair's session name changes while
  // its listings stay filed under the old one. Without the adoption rclone
  // finds no prior listings, the pass fails, and the manager retries with
  // --resync --force, on which the local side wins over remote edits.
  let root: string;
  const NOW = "2026-10-14T10:00:00.000Z";
  const BISYNC_DIR = "config/.cache/rclone/bisync";
  const LOCAL = "/home/u/.1p/workspaces/main/knowledge";
  const OLD_SESSION = bisyncSessionName("/home/u/.easy/workspaces/main/knowledge", "drive:Knowledge");
  const NEW_SESSION = bisyncSessionName(LOCAL, "drive:Knowledge");

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "player-one-bisync-adoption-"));
    setDbPathForTests(path.join(root, "orchestration.db"));
    getDb().prepare(
      `INSERT INTO workspace_remotes (id, remoteName, provider, connectionRefId, connectionProjectId, createdAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("remote-1", "drive", "gdrive", null, "project-1", NOW);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    closeDb();
    setDbPathForTests(null);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  });

  /** The daemon, with its bisync workdir held in memory. Records every call in order. */
  function mockDaemonWorkdir(files: string[]): { calls: Array<{ endpoint: string; body: Record<string, unknown> }>; files: Set<string> } {
    const held = new Set(files);
    const calls: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const endpoint = String(input).replace(/^https?:\/\/[^/]+\//, "");
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      calls.push({ endpoint, body });
      const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
      switch (endpoint) {
        case "config/paths":
          return json({ cache: "/config/.cache/rclone" });
        case "operations/list":
          return json({
            list: [...held].map((name) => ({ Name: name, IsDir: false, ModTime: "2026-10-13T12:00:00Z" })),
          });
        case "operations/movefile": {
          const from = String(body.srcRemote).slice(BISYNC_DIR.length + 1);
          const to = String(body.dstRemote).slice(BISYNC_DIR.length + 1);
          held.delete(from);
          held.add(to);
          return json({});
        }
        case "operations/stat": {
          const name = String(body.remote).slice(BISYNC_DIR.length + 1);
          return json({ item: held.has(name) ? { Name: name } : null });
        }
        case "job/status":
          return json({ finished: true, success: true, error: "", output: { error: false, result: "" } });
        case "core/stats":
          return json({ lastError: "" });
        default:
          return json({ jobid: 7 });
      }
    });
    return { calls, files: held };
  }

  const submit = (resync: boolean) => workspaceSyncMount({
    workspaceId: "ws-1",
    localBasePath: "/home/u/.1p/workspaces/main",
    remoteId: "remote-1",
    mountId: "mount-1",
    remotePath: "Knowledge",
    localSubPath: "knowledge",
    direction: "bisync",
    resync,
    probeExistingBaseline: resync,
  });

  it("renames the old listings to the pair's new name before the pass runs", async () => {
    const daemon = mockDaemonWorkdir([
      `${OLD_SESSION}.path1.lst`,
      `${OLD_SESSION}.path2.lst`,
      `${OLD_SESSION}.lck`,
    ]);

    await submit(false);

    expect([...daemon.files].toSorted()).toEqual(
      [`${NEW_SESSION}.path1.lst`, `${NEW_SESSION}.path2.lst`, `${OLD_SESSION}.lck`].toSorted(),
    );
    const endpoints = daemon.calls.map((call) => call.endpoint);
    const bisync = endpoints.indexOf("sync/bisync");
    expect(bisync).toBeGreaterThan(endpoints.lastIndexOf("operations/movefile"));
    // An ordinary two-way pass: rclone now finds the prior listings, so it
    // never fails into the manager's --resync --force retry.
    const payload = daemon.calls[bisync]?.body;
    expect(payload).toMatchObject({ path1: LOCAL, path2: "drive:Knowledge" });
    expect(payload).not.toHaveProperty("resync");
    expect(payload).not.toHaveProperty("force");
  });

  it("lets the baseline probe find the adopted listing, so an inferred re-baseline is dropped", async () => {
    mockDaemonWorkdir([`${OLD_SESSION}.path1.lst`, `${OLD_SESSION}.path2.lst`]);
    const { operationId } = await submit(true);
    const row = getDb().prepare("SELECT resync FROM sync_operations WHERE id = ?").get(operationId) as Record<string, unknown>;
    expect(row.resync).toBe(0);
  });

  it("asks nothing of the workdir for a pair whose path never named an old state dir", async () => {
    const daemon = mockDaemonWorkdir([]);
    await workspaceSyncMount({
      workspaceId: "ws-1",
      localBasePath: "/data/state/workspaces/main",
      remoteId: "remote-1",
      mountId: "mount-1",
      remotePath: "Knowledge",
      localSubPath: "knowledge",
      direction: "bisync",
    });
    expect(daemon.calls.map((call) => call.endpoint)).not.toContain("operations/list");
  });
});
