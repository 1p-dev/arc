/**
 * The page's Copy to Fold over its RPC (memory-space-providers, section 07):
 * copy_plan says what would go and where, copy_start runs the copy the tool's
 * card runs but only on the operator's own call, and copy_status follows it,
 * reading a copy a restart cut off as interrupted. Real handlers and 1p.db;
 * the providers' read and write are stubbed.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "./types.js";

const state = vi.hoisted(() => ({ made: 0, written: [] as string[] }));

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
      present: async () => new Map(),
      write: async (_account: unknown, _space: string, file: { path: string }) => {
        state.written.push(file.path);
        return { written: true };
      },
    },
  };
});

vi.mock("../../agents/tool-result-mask/secrets.js", () => ({ maskableSecrets: async () => [] }));

vi.mock("../../memory-providers/accounts/memories.js", () => ({
  connectMigratedSpace: async () => "manual-fold:launches",
}));

const { setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { saveStoredMemoryAccount } = await import("../../memory-providers/accounts/store.js");
const { saveCopyRecord, readCopyRecord } = await import("../../memory-providers/copy-store.js");
const { memoryAccountsHandlers } = await import("./memory-accounts.js");

type Reply = [boolean, Record<string, unknown>?];

function client(id: string, scopes: string[] = ["operator.admin", "operator.write", "operator.read"]): GatewayClient {
  return {
    connect: { role: "operator", scopes, client: { id, version: "1", platform: "test", mode: "ui" } },
  } as GatewayClient;
}
const operatorUi = client("player-one-control-ui");
// An agent's tools reach the gateway over the loopback, as the runtime's own backend client.
const agentTool = client("gateway-client");

async function call(method: string, params: unknown, who: GatewayClient = operatorUi) {
  const respond = vi.fn();
  await memoryAccountsHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: who,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  } as never);
  return respond.mock.calls[0] as Reply;
}

let scratch = "";

beforeEach(async () => {
  state.made = 0;
  state.written = [];
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memory-accounts-copy-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  await saveStoredMemoryAccount({
    id: "fold-cloud:1",
    provider: "fold-cloud",
    name: "Fold",
    url: "https://query.fold.example",
    controlUrl: "https://control.fold.example",
    place: "automatic",
    confirmed: true,
  });
});

afterEach(() => {
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("memory_accounts.copy_plan", () => {
  it("says what would go, its size, what stays behind and that a new space is made, sending nothing", async () => {
    const [ok, payload] = await call("memory_accounts.copy_plan", { space: "launches", account: "fold-cloud:1" });
    expect(ok).toBe(true);
    expect(payload?.plan).toMatchObject({
      space: "launches",
      title: "Launches",
      account: "fold-cloud:1",
      to: "Fold",
      files: 2,
      bytes: Buffer.byteLength("Doors at seven.") + Buffer.byteLength("Rose Bakery."),
      left: [expect.objectContaining({ path: "memory/RECALL.md" })],
      target: { kind: "new", title: "Launches", purpose: "What the launches team learned." },
    });
    expect(state.made).toBe(0);
    expect(state.written).toEqual([]);
  });

  it("names the space an interrupted copy was filling as the one it picks up", async () => {
    await saveCopyRecord({
      id: "copy-0",
      space: "launches",
      account: "fold-cloud:1",
      state: "running",
      target: "launches-old",
      sent: 1,
      skipped: 0,
      received: 0,
      total: 2,
      refused: [],
      left: [],
      startedAt: 1,
    });
    const [, payload] = await call("memory_accounts.copy_plan", { space: "launches", account: "fold-cloud:1" });
    expect(payload?.plan).toMatchObject({ target: { kind: "resume", space: "launches-old" } });
    const [, named] = await call("memory_accounts.copy_plan", {
      space: "launches",
      account: "fold-cloud:1",
      target: "team-notes",
    });
    expect(named?.plan).toMatchObject({ target: { kind: "existing", space: "team-notes" } });
  });
});

describe("memory_accounts.copy_start and copy_status", () => {
  it("refuses an agent's call over the loopback, which copies on the card, and starts nothing", async () => {
    const [ok, payload] = await call(
      "memory_accounts.copy_start",
      { space: "launches", account: "fold-cloud:1", everyProject: true },
      agentTool,
    );
    expect(ok).toBe(false);
    expect(payload?.error).toBe("operator_only");
    expect(readCopyRecord("launches")).toBeNull();
  });

  it("starts the copy on the operator's call, and the status follows it to done", async () => {
    const [ok, payload] = await call("memory_accounts.copy_start", {
      space: "launches",
      account: "fold-cloud:1",
      everyProject: true,
    });
    expect(ok).toBe(true);
    expect(payload?.copy).toMatchObject({ space: "launches", account: "fold-cloud:1", state: "running" });
    await vi.waitFor(() => expect(readCopyRecord("launches")?.state).toBe("done"));
    const [statusOk, status] = await call("memory_accounts.copy_status", { space: "launches" });
    expect(statusOk).toBe(true);
    expect(status?.copy).toMatchObject({
      state: "done",
      target: "launches-x1y2",
      sent: 2,
      total: 2,
      sourceId: "manual-fold:launches",
    });
    expect(state.written).toEqual(["inbox/venue.md", "reference/library/bakers.md"]);
  });

  it("asks for the projects the new space is used in before anything goes", async () => {
    const [ok, payload] = await call("memory_accounts.copy_start", { space: "launches", account: "fold-cloud:1" });
    expect(ok).toBe(false);
    expect(payload?.error).toBe("projects_required");
    expect(readCopyRecord("launches")).toBeNull();
  });

  it("answers no copy for a space never copied, and interrupted for one a restart cut off", async () => {
    expect((await call("memory_accounts.copy_status", { space: "notes" }))[1]).toEqual({ copy: null });
    await saveCopyRecord({
      id: "copy-0",
      space: "notes",
      account: "fold-cloud:1",
      state: "running",
      target: "notes-a1",
      sent: 4,
      skipped: 0,
      received: 0,
      total: 9,
      refused: [],
      left: [],
      startedAt: 1,
    });
    expect((await call("memory_accounts.copy_status", { space: "notes" }))[1]?.copy).toMatchObject({
      state: "interrupted",
      target: "notes-a1",
      sent: 4,
      total: 9,
    });
  });
});
