/**
 * Migrating a Memory Space with the memory_accounts tool (memory-space-providers,
 * section 07): copy_plan sends nothing, copy_start puts the copy to the
 * operator on a card in this chat, picking up an unfinished copy where it
 * stopped, copy_status follows it, and the operator's Allow runs the copy and
 * reports its end back into the chat that asked. Real 1p.db; the providers'
 * read and write and the card are stood in for.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  made: 0,
  written: [] as string[],
  there: new Map<string, string>(),
  reached: new Set<string>(),
  askForAccess: vi.fn(),
  delivered: [] as Array<Record<string, unknown>>,
}));

vi.mock("../../memory-providers/fold-community/copy-out.js", () => ({
  foldCommunityCopyOut: {
    read: async () => ({
      files: [
        { path: "memory/inbox/venue.md", text: "Doors at seven." },
        { path: "memory/library/bakers.md", text: "Rose Bakery." },
      ],
      left: [{ path: "memory/RECALL.md", why: "the recall index is rebuilt there" }],
    }),
    describe: () => ({ title: "Launches", purpose: "What the launches team learned." }),
  },
}));

vi.mock("../../memory-providers/fold-cloud/copy-in.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../memory-providers/fold-cloud/copy-in.js")>();
  return {
    foldCloudCopyIn: {
      plan: original.planFoldCopy,
      make: async () => {
        state.made += 1;
        return "launches-x1y2";
      },
      present: async () => new Map(state.there),
      write: async (_account: unknown, _space: string, file: { path: string; text: string }) => {
        state.written.push(file.path);
        const { createHash } = await import("node:crypto");
        state.there.set(file.path, createHash("sha256").update(file.text, "utf8").digest("hex"));
        return { written: true };
      },
    },
  };
});

vi.mock("../../memory-providers/accounts/twins.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../memory-providers/accounts/twins.js")>();
  const { FoldSourcesError } = await import("../../knowledge/fold-sources/types.js");
  return {
    ...original,
    copyTargetRefusal: (_provider: string, _account: string, target: string) =>
      state.reached.has(target)
        ? new FoldSourcesError("copy_target_already_connected", "That space is already reached here by Docs.")
        : null,
  };
});

vi.mock("../tool-result-mask/secrets.js", () => ({ maskableSecrets: async () => [] }));
vi.mock("../../memory-providers/accounts/memories.js", () => ({
  connectMigratedSpace: async () => "manual-fold:launches",
}));
vi.mock("./permission-request-tool.js", () => ({ askForAccess: state.askForAccess }));
vi.mock("../policy/local-resource-principal.js", () => ({ agentHasLocalResourcePrincipal: () => true }));

const { setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { readStoredMemoryAccount, saveStoredMemoryAccount } = await import("../../memory-providers/accounts/store.js");
const { saveCopyRecord, readCopyRecord } = await import("../../memory-providers/copy-store.js");
const { startCopy } = await import("../../memory-providers/copy.js");
const { installCopyReports } = await import("../../memory-providers/copy-report.js");
const { applyMemoryRequest } = await import("../../memory-providers/accounts/requests.js");
const { createMemoryAccountsTool } = await import("./memory-accounts.js");

const CHAT = "agent:main:chat-copy";
const run = (params: Record<string, unknown>) =>
  createMemoryAccountsTool({ agentId: "main", sessionKey: CHAT }).execute("call-1", params);

function foldAccount() {
  const account = readStoredMemoryAccount("fold-cloud:1");
  if (!account) {
    throw new Error("the Fold account is kept in beforeEach");
  }
  return account;
}

function kept(space: string, over: Record<string, unknown> = {}) {
  return saveCopyRecord({
    id: "copy-0",
    space,
    account: "fold-cloud:1",
    state: "running",
    target: `${space}-old`,
    sent: 1,
    skipped: 0,
    received: 0,
    total: 2,
    refused: [],
    left: [],
    startedAt: 1,
    ...over,
  });
}

let scratch = "";

beforeEach(async () => {
  state.made = 0;
  state.written = [];
  state.there = new Map();
  state.reached = new Set();
  state.delivered = [];
  state.askForAccess.mockReset();
  state.askForAccess.mockResolvedValue({ ok: true, message: "Asked the operator.", requestId: "req-1" });
  installCopyReports(async (params) => {
    state.delivered.push(params as unknown as Record<string, unknown>);
  });
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memory-accounts-copy-tool-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  await saveStoredMemoryAccount({
    id: "fold-cloud:1",
    provider: "fold-cloud",
    name: "Fold",
    url: "https://query.fold.example",
    controlUrl: "https://control.fold.example",
    place: "when-picked",
    confirmed: true,
  });
});

afterEach(() => {
  installCopyReports(undefined);
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("planning a migration", () => {
  it("says what goes, its size, what stays behind and where it lands, sending nothing and asking nothing", async () => {
    const result: Record<string, unknown> = await run({
      action: "copy_plan",
      space: "launches",
      account: "fold-cloud:1",
    });
    expect(result).toMatchObject({
      status: "ok",
      plan: {
        space: "launches",
        to: "Fold",
        files: 2,
        left: [expect.objectContaining({ path: "memory/RECALL.md" })],
        target: { kind: "new", title: "Launches" },
      },
    });
    expect(state.made).toBe(0);
    expect(state.written).toEqual([]);
    expect(state.askForAccess).not.toHaveBeenCalled();
  });

  it("plans to pick up a copy that did not finish, or a new space when asked for one", async () => {
    await kept("launches", { state: "failed", error: "Fold answered unavailable (503)" });
    expect(await run({ action: "copy_plan", space: "launches", account: "fold-cloud:1" })).toMatchObject({
      plan: { target: { kind: "resume", space: "launches-old" } },
    });
    expect(await run({ action: "copy_plan", space: "launches", account: "fold-cloud:1", fresh: true })).toMatchObject({
      plan: { target: { kind: "new" } },
    });
  });
});

describe("starting a migration", () => {
  it("puts it to the operator on a card in this chat, picking up where an unfinished copy stopped", async () => {
    await kept("launches");
    const result: Record<string, unknown> = await run({
      action: "copy_start",
      space: "launches",
      account: "fold-cloud:1",
      everyProject: true,
    });
    expect(result).toMatchObject({
      status: "ok",
      pending: true,
      requestId: "req-1",
      target: { kind: "resume", space: "launches-old" },
    });
    expect(state.askForAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: CHAT,
        change: expect.objectContaining({ action: "copy", space: "launches", target: "launches-old", files: 2 }),
      }),
    );
    // Nothing leaves before Allow.
    expect(state.written).toEqual([]);
  });

  it("refuses a target another source reaches here before a card is raised", async () => {
    state.reached.add("docs-vgeipx2t");
    const named = await run({
      action: "copy_start",
      space: "launches",
      account: "fold-cloud:1",
      target: "docs-vgeipx2t",
      everyProject: true,
    });
    expect(named).toMatchObject({ status: "error", error: "copy_target_already_connected" });
    // The space an unfinished copy was filling is checked too.
    await kept("launches", { target: "docs-vgeipx2t" });
    expect(
      await run({ action: "copy_start", space: "launches", account: "fold-cloud:1", everyProject: true }),
    ).toMatchObject({ status: "error", error: "copy_target_already_connected" });
    expect(state.askForAccess).not.toHaveBeenCalled();
  });

  it("refuses while a copy of the space runs, with how far it has got", async () => {
    let release = () => {};
    await startCopy(
      { space: "busy", account: foldAccount(), projects: [], everyProject: true },
      (_input, progress) =>
        new Promise<void>((resolve) => {
          progress.total = 9;
          progress.sent = 4;
          release = resolve;
        }),
    );
    const result: Record<string, unknown> = await run({
      action: "copy_start",
      space: "busy",
      account: "fold-cloud:1",
      everyProject: true,
    });
    expect(result).toMatchObject({ status: "error", error: "copy_already_running" });
    expect(String(result.message)).toContain("4 of 9");
    expect(state.askForAccess).not.toHaveBeenCalled();
    release();
  });

  it("is no longer asked for by the old action name", async () => {
    expect(await run({ action: "copy_to_fold", space: "launches", account: "fold-cloud:1" })).toMatchObject({
      status: "error",
      error: "invalid_action",
    });
  });
});

describe("following a migration", () => {
  it("says how far it got, the files skipped as already there among them, and how to pick it up", async () => {
    await kept("notes", {
      sent: 3,
      skipped: 5,
      total: 9,
      refused: [{ path: "inbox/keys.md", why: "Fold found a key." }],
    });
    const result: Record<string, unknown> = await run({ action: "copy_status", space: "notes" });
    expect(result).toMatchObject({ status: "ok", state: "interrupted", sent: 3, skipped: 5, total: 9 });
    expect(String(result.note)).toContain("5 already there");
    expect(String(result.note)).toContain("copy_start");
    expect(await run({ action: "copy_status", space: "never" })).toMatchObject({ error: "copy_not_found" });
  });

  it("runs on the operator's Allow and reports its end back into the chat that asked", async () => {
    await run({ action: "copy_start", space: "launches", account: "fold-cloud:1", everyProject: true });
    const asked = state.askForAccess.mock.calls[0]?.[0] as
      | { change: Parameters<typeof applyMemoryRequest>[0] }
      | undefined;
    if (!asked) {
      throw new Error("copy_start raised no card");
    }
    const { change } = asked;
    // What the permission requests host does on Allow, with the card's chat.
    await applyMemoryRequest(change, { sessionKey: CHAT });
    await vi.waitFor(() => expect(state.delivered).toHaveLength(1));
    expect(readCopyRecord("launches")).toMatchObject({ state: "done", sent: 2, reportTo: CHAT });
    expect(state.written).toEqual(["inbox/venue.md", "reference/library/bakers.md"]);
    expect(state.delivered[0]).toMatchObject({
      sessionKey: CHAT,
      input: { type: "memory-copy", data: { state: "done", target: "launches-x1y2", received: 2, total: 2 } },
    });
  });
});
