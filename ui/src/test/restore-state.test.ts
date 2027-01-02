/**
 * The Restore tab's reducer: every state the plan lists is reachable from the
 * facts (dropped files, uploads, the runtime's status, a pull), and the phase
 * is derived, so the tab and the pull panel can never disagree about it.
 */
import { describe, expect, it } from "vitest";
import type { FreshCheckStore, ImportStatusResponse, PreviewBlocker } from "@/gateway/backupApi";
import {
  announcement,
  describeFreshFindings,
  holdAwaitingGoLive,
  initialRestoreState,
  missingPartNumbers,
  nextUploadKey,
  passphraseAskedAgain,
  restoreReducer,
  type DroppedManifest,
  type DroppedPart,
  type RestoreAction,
  type RestoreState,
} from "@/pages/backups/restore/restore-state";

function part(exportId: string, partNumber: number, extra: Partial<DroppedPart> = {}): DroppedPart {
  const key = `export-${exportId}-part-${String(partNumber).padStart(3, "0")}.zip${extra.encrypted ? ".age" : ""}`;
  return {
    key,
    name: key,
    file: new File(["x".repeat(10)], key),
    exportId,
    partNumber,
    encrypted: false,
    bytes: 10,
    identifiedBy: "header",
    createdAt: "2026-09-30T10:00:00.000Z",
    ageHeaderBase64: null,
    ...extra,
  };
}

function manifest(exportId: string, partCount: number | null): DroppedManifest {
  const key = `export-${exportId}.master-manifest.json`;
  return { key, name: key, file: new File(["{}"], key), exportId, encrypted: false, partCount, summary: null };
}

function run(actions: RestoreAction[], start: RestoreState = initialRestoreState()): RestoreState {
  return actions.reduce(restoreReducer, start);
}

function status(overrides: Partial<ImportStatusResponse> = {}): ImportStatusResponse {
  return {
    importId: "imp1",
    status: "uploading",
    phase: "receiving",
    source: "upload",
    progress: { entitiesDone: 0, entitiesTotal: 0 },
    parts: [],
    preview: null,
    hold: null,
    checklist: [],
    error: null,
    ...overrides,
  };
}

function previewed(blockers: PreviewBlocker[], fullRestore = true, extra: Partial<ImportStatusResponse> = {}): ImportStatusResponse {
  return status({
    status: "previewed",
    phase: "previewing",
    preview: {
      summary: {
        sourceRuntimeVersion: "0.3.280",
        sourceInstanceLabel: "old",
        counts: { chat: 12, agent: 3 },
        restoredBytes: 1000,
        hasInstanceEntity: fullRestore,
        includesSecrets: false,
        encrypted: false,
      },
      fullRestore,
      fresh: null,
      blockers,
      counts: { new: 15, collision: 0, missingDep: 0 },
      projectMappings: [],
      requiresTargetProject: false,
      projects: [],
      brings: [],
      leftBehind: [],
      leftBehindCount: 0,
    },
    ...extra,
  });
}

const created: RestoreAction = { type: "import/created", importId: "imp1", freeBytes: 1_000_000, source: "upload" };

describe("restore-state: restore from files", () => {
  it("starts idle and shows dragging over while files are held above the zone", () => {
    expect(initialRestoreState().phase).toBe("idle");
    expect(run([{ type: "drag", over: true }]).phase).toBe("draggingOver");
    expect(run([{ type: "drag", over: true }, { type: "drag", over: false }]).phase).toBe("idle");
  });

  it("reads, then turns away a file that is not a backup", () => {
    expect(run([{ type: "files/reading" }]).phase).toBe("reading");
    const state = run([
      { type: "files/reading" },
      { type: "files/read", parts: [], manifest: null, rejected: [{ name: "holiday.jpg", reason: "notBackup" }] },
    ]);
    expect(state.phase).toBe("wrongFile");
    expect(announcement(state)).toMatch(/isn't part of an Arc backup/);
  });

  it("reports a part dropped twice as a duplicate, keeping the first", () => {
    const first = run([{ type: "files/read", parts: [part("abc", 1)], manifest: null, rejected: [] }]);
    const again = restoreReducer({ ...first, rejected: [] }, { type: "files/reading" });
    const state = restoreReducer(again, { type: "files/read", parts: [part("abc", 1)], manifest: null, rejected: [] });
    expect(state.parts).toHaveLength(1);
    expect(state.rejected).toEqual([{ name: "export-abc-part-001.zip", reason: "duplicate" }]);
  });

  it("says duplicate when a drop holds nothing new", () => {
    const state = run([{ type: "files/read", parts: [], manifest: null, rejected: [{ name: "a.zip", reason: "duplicate" }] }]);
    expect(state.phase).toBe("duplicate");
  });

  it("holds parts of a second backup until the operator picks one", () => {
    const state = run([{ type: "files/read", parts: [part("abc", 1), part("def", 1)], manifest: null, rejected: [] }]);
    expect(state.phase).toBe("twoBackups");
    expect(state.otherParts.map((p) => p.exportId)).toEqual(["def"]);
    const kept = restoreReducer(state, { type: "files/keepBackup", exportId: "def" });
    expect(kept.otherParts).toEqual([]);
    expect(kept.parts.map((p) => p.exportId)).toEqual(["def"]);
    expect(kept.exportId).toBe("def");
    expect(Object.keys(kept.uploads)).toEqual(["export-def-part-001.zip"]);
  });

  it("turns away a second backup's part once parts are moving", () => {
    const state = run([
      { type: "files/read", parts: [part("abc", 1)], manifest: null, rejected: [] },
      created,
      { type: "files/read", parts: [part("zzz", 2)], manifest: null, rejected: [] },
    ]);
    expect(state.otherParts).toEqual([]);
    expect(state.rejected).toEqual([{ name: "export-zzz-part-002.zip", reason: "otherBackup" }]);
  });

  it("names the missing parts: gaps below the highest, and up to the manifest's count", () => {
    const gap = run([{ type: "files/read", parts: [part("abc", 1), part("abc", 3)], manifest: null, rejected: [] }]);
    expect(missingPartNumbers(gap)).toEqual([2]);
    expect(gap.phase).toBe("missingPart");
    expect(announcement(gap)).toBe("Still needed: part 2.");
    const counted = run([{ type: "files/read", parts: [part("abc", 1)], manifest: manifest("abc", 3), rejected: [] }]);
    expect(missingPartNumbers(counted)).toEqual([2, 3]);
    expect(announcement(counted)).toBe("Still needed: parts 2 and 3.");
  });

  it("takes the runtime's list of missing parts over its own guess", () => {
    const state = run([
      { type: "files/read", parts: [part("abc", 1)], manifest: null, rejected: [] },
      created,
      { type: "upload/state", key: "export-abc-part-001.zip", state: "done" },
      { type: "server/status", status: previewed([{ code: "missing_parts", detail: { missing: [2, 5] } }]) },
    ]);
    expect(state.phase).toBe("missingPart");
    expect(missingPartNumbers(state)).toEqual([2, 5]);
  });

  it("uploads the manifest, then the last part first, then the rest in order", () => {
    let state = run([
      { type: "files/read", parts: [part("abc", 1), part("abc", 2), part("abc", 3)], manifest: manifest("abc", 3), rejected: [] },
      created,
    ]);
    expect(state.phase).toBe("uploading");
    const order: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const key = nextUploadKey(state);
      expect(key).not.toBeNull();
      order.push(key as string);
      state = restoreReducer(state, { type: "upload/state", key: key as string, state: "uploading" });
      expect(nextUploadKey(state)).toBeNull();
      state = restoreReducer(state, { type: "upload/state", key: key as string, state: "done" });
    }
    expect(order).toEqual([
      "export-abc.master-manifest.json",
      "export-abc-part-003.zip",
      "export-abc-part-001.zip",
      "export-abc-part-002.zip",
    ]);
  });

  it("pauses and resumes: a paused part is sent again from where it stopped", () => {
    let state = run([{ type: "files/read", parts: [part("abc", 1)], manifest: null, rejected: [] }, created]);
    state = restoreReducer(state, { type: "upload/state", key: "export-abc-part-001.zip", state: "uploading" });
    state = restoreReducer(state, { type: "upload/progress", key: "export-abc-part-001.zip", bytesDone: 4 });
    state = restoreReducer(state, { type: "upload/pause" });
    expect(state.paused).toBe(true);
    expect(state.uploads["export-abc-part-001.zip"]).toMatchObject({ state: "paused", bytesDone: 4 });
    expect(nextUploadKey(state)).toBeNull();
    expect(announcement(state)).toBe("Upload paused.");
    state = restoreReducer(state, { type: "upload/resume" });
    expect(nextUploadKey(state)).toBe("export-abc-part-001.zip");
  });

  it("asks for the passphrase of an encrypted backup before any part is sent", () => {
    let state = run([
      { type: "files/read", parts: [part("abc", 1, { encrypted: true, identifiedBy: "name", ageHeaderBase64: "aGVhZGVy" })], manifest: null, rejected: [] },
      created,
    ]);
    expect(state.phase).toBe("passphraseNeeded");
    expect(nextUploadKey(state)).toBeNull();
    state = restoreReducer(state, { type: "unlock/start" });
    state = restoreReducer(state, { type: "unlock/wrong" });
    expect(state.phase).toBe("passphraseNeeded");
    expect(announcement(state)).toBe("That passphrase is wrong.");
    state = restoreReducer(state, { type: "unlock/start" });
    state = restoreReducer(state, { type: "unlock/ok" });
    expect(state.phase).toBe("uploading");
    expect(nextUploadKey(state)).toBe("export-abc-part-001.zip.age");
  });

  it("refuses early when the files do not fit the free space", () => {
    const state = run([
      { type: "files/read", parts: [part("abc", 1, { bytes: 500 })], manifest: null, rejected: [] },
      { type: "import/created", importId: "imp1", freeBytes: 100, source: "upload" },
    ]);
    expect(state.phase).toBe("wontFit");
    expect(nextUploadKey(state)).toBeNull();
  });
});

describe("restore-state: after the parts arrive", () => {
  const arrived = [
    { type: "files/read", parts: [part("abc", 1)], manifest: null, rejected: [] },
    created,
    { type: "upload/state", key: "export-abc-part-001.zip", state: "done" },
  ] satisfies RestoreAction[];

  it("checks, then previews a full restore on a fresh instance", () => {
    expect(run([...arrived, { type: "server/status", status: status({ status: "staged", phase: "checking" }) }]).phase).toBe("checking");
    expect(run([...arrived, { type: "server/status", status: status({ status: "previewing", phase: "previewing" }) }]).phase).toBe("checking");
    expect(run([...arrived, { type: "server/status", status: previewed([]) }]).phase).toBe("preview");
  });

  it("sends a selective backup straight to the merge review", () => {
    expect(run([...arrived, { type: "server/status", status: previewed([], false) }]).phase).toBe("merge");
  });

  it("maps each preview blocker to its state", () => {
    const phaseFor = (code: PreviewBlocker["code"]) =>
      run([...arrived, { type: "server/status", status: previewed([{ code, detail: null }]) }]).phase;
    expect(phaseFor("too_new")).toBe("tooNew");
    expect(phaseFor("too_old")).toBe("tooOld");
    expect(phaseFor("wont_fit")).toBe("wontFit");
    expect(phaseFor("not_fresh")).toBe("instanceInUse");
    expect(phaseFor("passphrase_required")).toBe("passphraseNeeded");
    expect(phaseFor("wrong_passphrase")).toBe("passphraseNeeded");
    expect(phaseFor("foreign_part")).toBe("twoBackups");
    expect(phaseFor("integrity")).toBe("damagedPart");
  });

  it("refuses a full restore of a backup that asks for writes a restore never makes, but not Import chosen items", () => {
    const refused = previewed([{ code: "integrity", detail: { instanceOnly: true, problems: ["file: state:devices"] } }]);
    const state = run([...arrived, { type: "server/status", status: refused }]);
    expect(state.phase).toBe("unrestorable");
    expect(announcement(state)).toMatch(/can't be restored whole/);
    expect(restoreReducer(state, { type: "merge/open" }).phase).toBe("merge");
    expect(run([...arrived, { type: "server/status", status: refused }], initialRestoreState("chosen")).phase).toBe("merge");
    // A damaged part is still a damaged part, whatever else is wrong.
    const damaged = previewed([
      { code: "integrity", detail: { instanceOnly: true, problems: [] } },
      { code: "integrity", detail: null },
    ]);
    expect(run([...arrived, { type: "server/status", status: damaged }]).phase).toBe("damagedPart");
  });

  it("offers Import chosen items on an instance in use, and never a full restore there", () => {
    const inUse = run([...arrived, { type: "server/status", status: previewed([{ code: "not_fresh", detail: null }]) }]);
    expect(inUse.phase).toBe("instanceInUse");
    expect(restoreReducer(inUse, { type: "merge/open" }).phase).toBe("merge");
    const chosen = run(
      [...arrived, { type: "server/status", status: previewed([{ code: "not_fresh", detail: null }]) }],
      initialRestoreState("chosen"),
    );
    expect(chosen.phase).toBe("merge");
    expect(run([...arrived, { type: "server/status", status: previewed([]) }], initialRestoreState("chosen")).phase).toBe("merge");
  });

  it("offers Import chosen items on a backup that is too old for a full restore", () => {
    const tooOld = run([
      ...arrived,
      { type: "server/status", status: previewed([{ code: "too_old", detail: { instanceOnly: true } }]) },
    ]);
    expect(tooOld.phase).toBe("tooOld");
    expect(restoreReducer(tooOld, { type: "merge/open" }).phase).toBe("merge");
    expect(
      run(
        [...arrived, { type: "server/status", status: previewed([{ code: "too_old", detail: null }]) }],
        initialRestoreState("chosen"),
      ).phase,
    ).toBe("merge");
    // A real non-instance blocker still stops Import chosen items even when the backup is also too old.
    expect(
      run(
        [
          ...arrived,
          {
            type: "server/status",
            status: previewed([
              { code: "too_old", detail: { instanceOnly: true } },
              { code: "wont_fit", detail: null },
            ]),
          },
        ],
        initialRestoreState("chosen"),
      ).phase,
    ).toBe("wontFit");
  });

  it("restores, restarts once when the connection drops, then is done", () => {
    const applying = run([...arrived, { type: "server/status", status: status({ status: "applying", phase: "applying" }) }]);
    expect(applying.phase).toBe("restoring");
    expect(restoreReducer(applying, { type: "server/lost" }).phase).toBe("restarting");
    const waiting = restoreReducer(applying, { type: "server/status", status: status({ status: "awaiting_restart", phase: "restarting" }) });
    expect(waiting.phase).toBe("restarting");
    expect(announcement(waiting)).toMatch(/reconnects by itself/);
    const done = restoreReducer(waiting, { type: "server/status", status: status({ status: "applied", phase: "done" }) });
    expect(done.phase).toBe("done");
    expect(done.connectionLost).toBe(false);
  });

  it("fails on the runtime's failure and on a local error", () => {
    expect(run([...arrived, { type: "server/status", status: status({ status: "failed", error: "boom" }) }]).phase).toBe("failed");
    expect(run([{ type: "failed", message: "nope" }]).phase).toBe("failed");
  });

  it("records Go live, with what it could not switch on", () => {
    const done = run([...arrived, { type: "server/status", status: status({ status: "applied", phase: "done" }) }]);
    const live = restoreReducer(restoreReducer(done, { type: "golive/start" }), {
      type: "golive/done",
      enabled: [{ kind: "scheduledTask", id: "t1" }],
      failed: ["webhook w1: store busy"],
      restarting: true,
    });
    expect(live.goLive).toEqual({
      status: "done",
      enabled: [{ kind: "scheduledTask", id: "t1" }],
      failed: ["webhook w1: store busy"],
      restarting: true,
    });
    expect(live.phase).toBe("done");
  });

  it("ticks the Go live checklist item on golive/done and leaves it open on golive/failed", () => {
    const checklist = [
      { kind: "goLive" as const, label: "Make sure the old Arc is stopped, then press Go live", link: null, done: false, detail: null },
      { kind: "webhookUrl" as const, label: "Update webhook URLs", link: null, done: false, detail: null },
    ];
    const done = run([
      ...arrived,
      { type: "server/status", status: status({ status: "applied", phase: "done", checklist }) },
    ]);

    const failed = restoreReducer(restoreReducer(done, { type: "golive/start" }), {
      type: "golive/failed",
      message: "Go live refused",
    });
    expect(failed.server?.checklist[0].done).toBe(false);
    expect(failed.server?.checklist[1].done).toBe(false);

    const live = restoreReducer(restoreReducer(done, { type: "golive/start" }), {
      type: "golive/done",
      enabled: [{ kind: "scheduledTask", id: "t1" }],
      failed: [],
      restarting: false,
    });
    expect(live.server?.checklist[0].done).toBe(true);
    expect(live.server?.checklist[1].done).toBe(false);

    // An older in-flight status poll for the same import cannot untick Go live.
    const afterStalePoll = restoreReducer(live, {
      type: "server/status",
      status: status({ status: "applied", phase: "done", checklist }),
    });
    expect(afterStalePoll.server?.checklist[0].done).toBe(true);
    expect(afterStalePoll.server?.checklist[1].done).toBe(false);
  });

  it("keeps Go live's restarting state until Arc drops and clears it once Arc is back, keeping results", () => {
    const done = run([...arrived, { type: "server/status", status: status({ status: "applied", phase: "done" }) }]);
    const enabled = [{ kind: "installedCode" as const, store: "plugins" as const, name: "acme" }];
    const failed = ["webhook w1: store busy"];
    const restarting = restoreReducer(restoreReducer(done, { type: "golive/start" }), {
      type: "golive/done",
      enabled,
      failed,
      restarting: true,
    });

    // A status poll before Arc goes down must leave the restarting banner up.
    const preDropPoll = restoreReducer(restarting, {
      type: "server/status",
      status: status({ status: "applied", phase: "done" }),
    });
    expect(preDropPoll.goLive).toEqual({ status: "done", enabled, failed, restarting: true });

    const dropped = restoreReducer(preDropPoll, { type: "server/lost" });
    expect(dropped.phase).toBe("done");
    expect(dropped.connectionLost).toBe(true);
    expect(dropped.goLive).toEqual({ status: "done", enabled, failed, restarting: true });

    const back = restoreReducer(dropped, { type: "server/back" });
    expect(back.phase).toBe("done");
    expect(back.connectionLost).toBe(false);
    expect(back.goLive).toEqual({ status: "done", enabled, failed, restarting: false });

    // If a status poll answers first after the drop, it clears restarting too.
    const backViaPoll = restoreReducer(dropped, {
      type: "server/status",
      status: status({ status: "applied", phase: "done" }),
    });
    expect(backViaPoll.connectionLost).toBe(false);
    expect(backViaPoll.goLive).toEqual({ status: "done", enabled, failed, restarting: false });
  });

  it("offers Go live on a restore that finished with steps to look at, and only then Start over", () => {
    const hold = {
      importId: "imp1",
      createdAt: "2026-09-30T12:00:00.000Z",
      releasedAt: null,
      items: [{ kind: "channelAccount" as const, channel: "telegram", accountId: "default" }],
    };
    const attention = run([
      ...arrived,
      { type: "server/status", status: status({ status: "needs_attention", phase: "done", error: "a step failed", hold }) },
    ]);
    expect(attention.phase).toBe("failed");
    expect(holdAwaitingGoLive(attention)).toBe(true);
    const live = restoreReducer(restoreReducer(attention, { type: "golive/start" }), {
      type: "golive/done",
      enabled: hold.items,
      failed: [],
      restarting: false,
    });
    // Still the failure, now with nothing held: Start over is back.
    expect(live.phase).toBe("failed");
    expect(holdAwaitingGoLive(live)).toBe(false);
    // A released hold, as the runtime reports it after a reload, holds nothing either.
    const reloaded = run([
      ...arrived,
      {
        type: "server/status",
        status: status({ status: "needs_attention", hold: { ...hold, releasedAt: "2026-09-30T13:00:00.000Z" } }),
      },
    ]);
    expect(holdAwaitingGoLive(reloaded)).toBe(false);
    // A restore that failed outright holds nothing Go live could release.
    expect(holdAwaitingGoLive(run([...arrived, { type: "server/status", status: status({ status: "failed", hold }) }]))).toBe(false);
  });

  it("resets to idle, keeping the intent", () => {
    const state = restoreReducer(run(arrived, initialRestoreState("chosen")), { type: "reset" });
    expect(state).toEqual(initialRestoreState("chosen"));
  });

  it("words what made the instance in use", () => {
    expect(
      describeFreshFindings({
        fresh: false,
        checkedAt: "",
        findings: [
          { area: { kind: "entity", entityType: "chat" }, count: 12, examples: [] },
          { area: { kind: "entity", entityType: "agent" }, count: 3, examples: [] },
        ],
      }),
    ).toEqual([{ group: "work", heading: "Your work", words: "12 chats and 3 agents" }]);
    expect(describeFreshFindings({ fresh: true, checkedAt: "" })).toEqual([]);
  });

  it("names every kind of store the fresh check reads by what it is, grouped, never as one repeated phrase", () => {
    // The live refusal that read "1 connected account or setting" again and again, one for 808 team chat rows.
    const stores: FreshCheckStore[] = [
      "channels",
      "providerAccounts",
      "apiKeys",
      "vaultItems",
      "hostedSites",
      "dynamicTools",
      "installedHooks",
      "installedPlugins",
      "a2aPairings",
      "webhookEndpoints",
      "phoneLines",
      "teamChat",
      "modelRouting",
      "providerConnections",
      "teams",
    ];
    const findings = stores.map((store, index) => ({
      area: { kind: "store" as const, censusKey: `test:${store}`, store },
      count: store === "teamChat" ? 808 : index + 1,
      examples: [],
    }));
    const lines = describeFreshFindings({
      fresh: false,
      checkedAt: "",
      findings: [{ area: { kind: "entity", entityType: "projects" }, count: 2, examples: [] }, ...findings],
    });
    expect(lines.map((line) => line.heading)).toEqual([
      "Your work",
      "Accounts and keys",
      "Things added to Arc",
      "Settings and history",
    ]);
    const text = lines.map((line) => line.words).join(" | ");
    expect(text).toContain("2 projects");
    expect(text).toContain("808 team chat threads");
    expect(text).toContain("1 messaging channel account");
    expect(text).toContain("4 items in the vault");
    expect(text).toContain("8 installed plugins");
    // Teams are the operator's own work, beside the projects.
    expect(lines[0]).toEqual({ group: "work", heading: "Your work", words: "2 projects and 15 teams" });
    // Every store has its own words: as many distinct counted phrases as findings.
    const phrases = text.split(/ \| |, | and /);
    expect(phrases).toHaveLength(findings.length + 1);
    expect(new Set(phrases.map((phrase) => phrase.replace(/^[\d,]+ /, ""))).size).toBe(phrases.length);
    expect(text).not.toMatch(/connected accounts? or settings?/);
  });

  it("still words a finding from a store it does not know", () => {
    const lines = describeFreshFindings({
      fresh: false,
      checkedAt: "",
      findings: [{ area: { kind: "store", censusKey: "path:state:new.db", store: "somethingNew" as unknown as FreshCheckStore }, count: 2, examples: [] }],
    });
    expect(lines).toEqual([
      { group: "history", heading: "Settings and history", words: "2 other settings a full restore would replace" },
    ]);
  });

  it("asks for the passphrase again when the runtime holds none, even after this page unlocked", () => {
    const unlocked = run([
      { type: "import/opened", importId: "imp1" },
      { type: "unlock/ok" },
      { type: "server/status", status: status({ status: "staged", phase: "checking" }) },
    ]);
    expect(unlocked.phase).toBe("checking");
    // Player One restarted: the preview that ran meanwhile stopped on the locked parts, and the runtime says why.
    const forgotten = restoreReducer(unlocked, {
      type: "server/status",
      status: status({ status: "staged", phase: "checking", error: "this backup is encrypted", errorCode: "passphrase_required" }),
    });
    expect(forgotten.unlock.status).toBe("needed");
    expect(forgotten.phase).toBe("passphraseNeeded");
    const checking = restoreReducer(forgotten, { type: "unlock/start" });
    expect(checking.phase).toBe("passphraseNeeded");
    expect(checking.unlock.status).toBe("checking");
  });

  it("says a check that stopped, with its reason, rather than checking for ever", () => {
    const stopped = run([
      { type: "import/opened", importId: "imp1" },
      { type: "server/status", status: status({ status: "staged", phase: "checking", error: "master manifest not found in staged parts" }) },
    ]);
    expect(stopped.phase).toBe("checkFailed");
    expect(announcement(stopped)).toBe("The backup couldn't be checked.");
    // The control: staged with no error is still being checked.
    expect(run([{ type: "import/opened", importId: "imp1" }, { type: "server/status", status: status({ status: "staged", phase: "checking" }) }]).phase).toBe(
      "checking",
    );
  });
});

describe("restore-state: pull from another Arc", () => {
  const summary = {
    sourceRuntimeVersion: "0.3.280",
    sourceInstanceLabel: "old",
    counts: { chat: 2 },
    restoredBytes: 10,
    hasInstanceEntity: true,
    includesSecrets: false,
    encrypted: false,
  };

  it("checks the code, shows the summary, then pulls", () => {
    const checking = run([{ type: "pull/checking" }]);
    expect(checking.phase).toBe("pullChecking");
    const found = restoreReducer(checking, { type: "pull/started", importId: "imp9", summary, encrypted: false, sourceHost: "old.example.test" });
    expect(found.phase).toBe("pullSummary");
    expect(found.pull?.sourceHost).toBe("old.example.test");
    const pulling = restoreReducer(found, { type: "pull/confirmed" });
    expect(pulling.phase).toBe("pulling");
    expect(announcement(pulling)).toMatch(/You can close this page/);
  });

  it("maps every refusal to its state", () => {
    const phaseFor = (refusal: Parameters<typeof restoreReducer>[1] & { type: "pull/refused" }) =>
      run([{ type: "pull/checking" }, refusal]).phase;
    expect(phaseFor({ type: "pull/refused", refusal: "invalid_code" })).toBe("pullRefused");
    expect(phaseFor({ type: "pull/refused", refusal: "expired" })).toBe("pullRefused");
    expect(phaseFor({ type: "pull/refused", refusal: "revoked" })).toBe("pullRefused");
    expect(phaseFor({ type: "pull/refused", refusal: "already_claimed" })).toBe("pullRefused");
    expect(phaseFor({ type: "pull/refused", refusal: "own_code" })).toBe("pullOwnCode");
    expect(phaseFor({ type: "pull/refused", refusal: "unreachable" })).toBe("pullUnreachable");
    expect(phaseFor({ type: "pull/refused", refusal: "no_public_address" })).toBe("pullNoPublicAddress");
    expect(phaseFor({ type: "pull/refused", refusal: "part_too_large", detail: { partNumber: 3, bytes: 2e9 } })).toBe("pullPartTooLarge");
    expect(phaseFor({ type: "pull/refused", refusal: "too_new" })).toBe("tooNew");
  });

  it("asks for the passphrase of an encrypted pull before the parts move", () => {
    const state = run([{ type: "pull/checking" }, { type: "pull/started", importId: "imp9", summary, encrypted: true, sourceHost: "old.example.test" }]);
    expect(state.phase).toBe("passphraseNeeded");
    expect(restoreReducer(state, { type: "unlock/ok" }).phase).toBe("pullSummary");
  });

  it("asks a first-time pull for its passphrase in first-time words, though the runtime wants one", () => {
    const started = run([
      { type: "pull/checking" },
      { type: "pull/started", importId: "imp9", summary, encrypted: true, sourceHost: "old.example.test" },
      { type: "server/status", status: status({ importId: "imp9", source: "pull", errorCode: "passphrase_required" }) },
    ]);
    // The runtime does want it, and the tab asks for it.
    expect(started.server?.errorCode).toBe("passphrase_required");
    expect(started.phase).toBe("passphraseNeeded");
    // Nothing was unlocked before, so nothing was forgotten.
    expect(passphraseAskedAgain(started)).toBe(false);
  });

  it("asks again only when the runtime says an earlier unlock was forgotten", () => {
    const forgotten = run([
      { type: "pull/checking" },
      { type: "pull/started", importId: "imp9", summary, encrypted: true, sourceHost: "old.example.test" },
      { type: "unlock/ok" },
      { type: "pull/confirmed" },
      {
        type: "server/status",
        status: status({ importId: "imp9", source: "pull", status: "staged", phase: "checking", errorCode: "passphrase_required", unlockedBefore: true }),
      },
    ]);
    expect(forgotten.phase).toBe("passphraseNeeded");
    expect(passphraseAskedAgain(forgotten)).toBe(true);
    // Unlocked before but nothing wanted now: no prompt words at all to choose.
    expect(passphraseAskedAgain(run([{ type: "server/status", status: status({ unlockedBefore: true }) }]))).toBe(false);
  });

  it("shares the import's states once the parts are in", () => {
    const pulled = run([
      { type: "pull/checking" },
      { type: "pull/started", importId: "imp9", summary, encrypted: false, sourceHost: "old.example.test" },
      { type: "pull/confirmed" },
      { type: "pull/status", status: { importId: "imp9", state: "pulled", parts: [], refusal: null, refusalDetail: null } },
      { type: "server/status", status: previewed([], true, { importId: "imp9", source: "pull" }) },
    ]);
    expect(pulled.phase).toBe("preview");
  });

  it("keeps a reopened pull in the pulling state before the panel reports", () => {
    const state = run([
      { type: "import/opened", importId: "imp9" },
      { type: "server/status", status: status({ importId: "imp9", source: "pull", parts: [{ partNumber: 1, bytesDone: 0, bytes: 10, state: "waiting" }] }) },
    ]);
    expect(state.phase).toBe("pulling");
  });
});
