import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TrashItemInput } from "../../../trash/types.js";

/**
 * The trash tool: the Trash page for an agent. It lists what the page lists (the hidden runs only when asked),
 * restores through the agents' existing restore, and asks the operator on a card to empty it, deleting nothing
 * itself. A sandboxed agent, and a turn somebody other than the operator drives, reach none of it.
 */

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  askForAccess: vi.fn(),
  restore: vi.fn(),
  denial: undefined as string | undefined,
  local: true,
}));

vi.mock("../../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (use: (client: { request: typeof mocks.request }) => unknown) =>
    use({ request: mocks.request }),
}));
vi.mock("../permission-request-tool.js", () => ({ askForAccess: mocks.askForAccess }));
vi.mock("../policy/operator-devices.js", () => ({
  resolveOperatorDeviceDenial: () => mocks.denial,
  describeOperatorDeviceDenial: (denial: string) => `this turn is a ${denial}`,
}));
vi.mock("../../policy/local-resource-principal.js", () => ({
  agentHasLocalResourcePrincipal: () => mocks.local,
}));
vi.mock("./trash-ops.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./trash-ops.js")>()),
  runRestoreFromTrashOp: (...args: unknown[]) => mocks.restore(...args),
}));

const { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } = await import("../../../chat-catalog/store.js");
const { createProject } = await import("../../../projects/store.js");
const { trashChatSubtreeKeys } = await import("../../../trash/chat-trash.js");
const { deleteTrashItems, getTrashItem, importTrashItems } = await import("../../../trash/store.js");
const { CHAT_TRASH_TYPE } = await import("../../../trash/types.js");
const actualOps = await vi.importActual<typeof import("./trash-ops.js")>("./trash-ops.js");
const { createTrashTool } = await import("./trash-tool.js");

let directory = "";
let projectId = "";

function chat(entityKey: string, project: string, parentKey: string | null = null, at = "10"): TrashItemInput {
  return {
    entityType: CHAT_TRASH_TYPE,
    entityKey,
    parentKey,
    parentRelation: parentKey ? "parentSessionKey" : null,
    projectId: project,
    title: `Title ${entityKey}`,
    deletedAt: `2026-11-18T${at}:00:00.000Z`,
    snapshot: {
      version: 1,
      capturedAt: `2026-11-18T${at}:00:00.000Z`,
      sessionKey: entityKey,
      agentId: "main",
      currentSessionId: `${entityKey}-generation`,
      parent: parentKey ? { key: parentKey, relation: "parentSessionKey" } : null,
      generationIds: [`${entityKey}-generation`],
      generations: [],
      lineageStatus: "complete",
      missing: [],
      probeErrors: [],
      issues: [],
    },
  };
}

const ROOT = "agent:main:root";
const CHILD = "agent:main:child";
const LOOSE = "agent:main:loose";
const CRON = "agent:main:cron:nightly:run:1";
const OTHER = "agent:helper:other";

const run = (params: Record<string, unknown>) =>
  createTrashTool({ agentId: "main", sessionKey: "agent:main:main" }).execute("call-1", params) as Promise<
    Record<string, unknown>
  >;

const inTrash = (key: string) => getTrashItem(CHAT_TRASH_TYPE, key) !== null;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-trash-tool-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
  projectId = createProject({ name: "Scratch" }).id;
  importTrashItems([
    chat(ROOT, projectId, null, "13"),
    chat(CHILD, projectId, ROOT, "12"),
    chat(LOOSE, projectId, null, "11"),
    chat(CRON, projectId, null, "10"),
    chat(OTHER, "project-other", null, "09"),
  ]);
  vi.clearAllMocks();
  mocks.denial = undefined;
  mocks.local = true;
  mocks.askForAccess.mockResolvedValue({
    ok: true,
    requestId: "req-1",
    question: "main asks to permanently delete",
    message: "Asked.",
  });
  // A restore takes the chat's Trash subtree back, as the real one does.
  mocks.restore.mockImplementation(async (_client: unknown, key: string) => {
    if (!getTrashItem(CHAT_TRASH_TYPE, key)) {
      return { canonicalKey: key, restoredSessionKeys: [] };
    }
    const keys = trashChatSubtreeKeys(key);
    deleteTrashItems(CHAT_TRASH_TYPE, keys);
    return { canonicalKey: key, restoredSessionKeys: keys };
  });
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("trash action=list", () => {
  it("lists every project's Trash newest first, as the page does, and counts the runs it leaves out", async () => {
    const result = await run({});

    expect(result).toMatchObject({ status: "ok", scope: "every project", total: 4, offset: 0 });
    expect((result.chats as Array<{ key: string }>).map((row) => row.key)).toEqual([ROOT, CHILD, LOOSE, OTHER]);
    expect((result.chats as Array<Record<string, unknown>>)[1]).toMatchObject({
      key: CHILD,
      parentKey: ROOT,
      project: "Scratch",
    });
    expect(result.projects).toEqual(expect.arrayContaining([{ projectId, project: "Scratch", count: 3 }]));
    expect(String(result.note)).toContain("1 more is a run the Trash page leaves out");
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("includes the hidden runs only when asked, and pages one project by name", async () => {
    const hidden = await run({ includeHidden: true, projectId: "Scratch" });
    expect((hidden.chats as Array<{ key: string }>).map((row) => row.key)).toEqual([ROOT, CHILD, LOOSE, CRON]);

    const first = await run({ projectId: "Scratch", limit: 2 });
    expect(first).toMatchObject({ total: 3, next: 2 });
    const second = await run({ projectId: "Scratch", limit: 2, offset: 2 });
    expect((second.chats as Array<{ key: string }>).map((row) => row.key)).toEqual([LOOSE]);
    expect(second.next).toBeUndefined();
  });
});

describe("trash action=restore", () => {
  it("restores each chat with its linked children, and says a chosen child came back with its parent", async () => {
    const result = await run({ action: "restore", keys: [ROOT, CHILD, LOOSE] });

    expect(result).toMatchObject({ status: "ok", restored: 3, failed: 0 });
    expect(result.results).toEqual([
      { key: ROOT, restored: true, chats: 2 },
      { key: CHILD, restored: true, with: ROOT },
      { key: LOOSE, restored: true, chats: 1 },
    ]);
    expect(mocks.restore).toHaveBeenCalledTimes(2);
  });

  it("refuses a key that is not in the Trash, touching nothing, through the agents' own restore", async () => {
    mocks.restore.mockImplementation(actualOps.runRestoreFromTrashOp);

    const result = await run({ action: "restore", keys: ["agent:main:a-live-chat"] });

    expect(result).toMatchObject({ status: "error", error: "not_found", restored: 0 });
    // The restore found no Trash record, so not one gateway method ran: nothing live was moved or repointed.
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("needs exact keys", async () => {
    expect(await run({ action: "restore" })).toMatchObject({ status: "error", error: "invalid_params" });
  });
});

describe("trash action=purge", () => {
  it("asks on a card naming the scope and the exact count, linked children included, and deletes nothing", async () => {
    const result = await run({ action: "purge", scope: "project", projectId: "Scratch", reason: "only two old tests" });

    expect(mocks.askForAccess).toHaveBeenCalledTimes(1);
    const asked = mocks.askForAccess.mock.calls[0][0] as { change: Record<string, unknown>; reason: string };
    // The card is the runtime's words alone: nothing the agent wrote sits beside the count.
    expect(asked.reason).toBe("");
    expect(asked.change).toMatchObject({
      kind: "trash-purge",
      scope: "project",
      projectId,
      projectName: "Scratch",
      count: 3,
    });
    expect(asked.change.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(result).toMatchObject({ status: "ok", asked: true, pending: true, count: 3 });
    expect([ROOT, CHILD, LOOSE, CRON, OTHER].every(inTrash)).toBe(true);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("never defaults to everything, and asks nothing for an empty scope", async () => {
    expect(await run({ action: "purge" })).toMatchObject({ status: "error", error: "invalid_params" });
    expect(await run({ action: "purge", scope: "project", projectId: "project-nobody-has" })).toMatchObject({
      status: "error",
      error: "not_found",
    });
    expect(mocks.askForAccess).not.toHaveBeenCalled();
  });

  it("refuses a chosen key that is not in the Trash, and asks nothing", async () => {
    const result = await run({ action: "purge", scope: "selection", keys: [LOOSE, "agent:main:a-live-chat"] });

    expect(result).toMatchObject({ status: "error", error: "not_found" });
    expect(String(result.message)).toContain("agent:main:a-live-chat");
    expect(mocks.askForAccess).not.toHaveBeenCalled();
  });

  it("passes a refusal to ask on, as the operator's own", async () => {
    mocks.askForAccess.mockResolvedValue({ ok: false, denial: "hosted-chat", message: "Refused: not your chat." });
    expect(await run({ action: "purge", scope: "all" })).toMatchObject({ status: "error", error: "operator_only" });
  });
});

describe("who reaches the Trash", () => {
  it("refuses a sandboxed agent every action, reading and asking nothing", async () => {
    mocks.local = false;
    for (const params of [{}, { action: "restore", keys: [ROOT] }, { action: "purge", scope: "all" }]) {
      expect(await run(params)).toMatchObject({ status: "error", error: "sandboxed_agent" });
    }
    expect(mocks.restore).not.toHaveBeenCalled();
    expect(mocks.askForAccess).not.toHaveBeenCalled();
  });

  it("refuses a turn somebody other than the operator drives, so another person's chat never reads or empties it", async () => {
    mocks.denial = "hosted-chat";
    for (const params of [{}, { action: "restore", keys: [ROOT] }, { action: "purge", scope: "all" }]) {
      const result = await run(params);
      expect(result).toMatchObject({ status: "error", error: "operator_only" });
      expect(String(result.message)).toContain("this turn is a hosted-chat");
    }
    expect(mocks.restore).not.toHaveBeenCalled();
    expect(mocks.askForAccess).not.toHaveBeenCalled();
    expect(inTrash(ROOT)).toBe(true);
  });

  it("declares itself owner-only, and needs a caller and a chat", async () => {
    expect(createTrashTool({ agentId: "main" }).ownerOnly).toBe(true);
    expect(await createTrashTool({}).execute("call-1", {})).toMatchObject({ error: "caller_identity_required" });
    expect(await createTrashTool({ agentId: "main" }).execute("call-1", {})).toMatchObject({ error: "operator_only" });
  });
});
