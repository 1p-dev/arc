import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listMessages: vi.fn(),
  markMessagesRead: vi.fn(),
}));

vi.mock("../../easyclaw/src/jobs/store/mailbox.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/jobs/store/mailbox.js")>()),
  listMessages: mocks.listMessages,
  markMessagesRead: mocks.markMessagesRead,
}));

const { createTeammateInboxTool } = await import(
  "../../easyclaw/src/agents/team-chat/tools/teammate-inbox.js"
);

/**
 * CHUNK 13 PIN -- the teammate inbox, which arrived with no coverage at all.
 *
 * It is the legacy audit view, but it still decides three things that are
 * wrong in ways nobody would notice for a while: which rows count as MINE
 * (addressed to me, or addressed to nobody), that my own posts never come back
 * to me as unread, and that reading marks read BY DEFAULT -- `markRead` is
 * opt-out, not opt-in, so a caller that omits it mutates state.
 */

function message(over: Record<string, unknown> = {}) {
  return {
    id: "m1",
    fromAgentId: "other",
    toAgentId: "me",
    readBy: [] as string[],
    sentAt: "2026-01-01T00:00:00Z",
    ...over,
  };
}

async function run(tool: ReturnType<typeof createTeammateInboxTool>, params: object) {
  const result = await tool.execute("call-1", params as Record<string, unknown>);
  return JSON.parse((result.content[0] as { text: string }).text) as Array<{ id: string }>;
}

beforeEach(() => {
  mocks.listMessages.mockReset().mockResolvedValue([]);
  mocks.markMessagesRead.mockReset().mockResolvedValue(undefined);
});

describe("the teammate inbox tool", () => {
  it("returns rows addressed to me and rows addressed to nobody", async () => {
    mocks.listMessages.mockResolvedValue([
      message({ id: "mine", toAgentId: "me" }),
      message({ id: "broadcast", toAgentId: undefined }),
      message({ id: "someone-else", toAgentId: "you" }),
    ]);
    expect((await run(createTeammateInboxTool("me"), { jobId: "j1" })).map((m) => m.id)).toEqual([
      "mine",
      "broadcast",
    ]);
  });

  it("never returns my own posts to me", async () => {
    mocks.listMessages.mockResolvedValue([
      message({ id: "from-me", fromAgentId: "me", toAgentId: undefined }),
    ]);
    expect(await run(createTeammateInboxTool("me"), { jobId: "j1" })).toEqual([]);
  });

  it("drops rows I have already read", async () => {
    mocks.listMessages.mockResolvedValue([
      message({ id: "read", readBy: ["me"] }),
      message({ id: "unread", readBy: ["someone"] }),
    ]);
    expect((await run(createTeammateInboxTool("me"), { jobId: "j1" })).map((m) => m.id)).toEqual([
      "unread",
    ]);
  });

  it("returns oldest first", async () => {
    mocks.listMessages.mockResolvedValue([
      message({ id: "later", sentAt: "2026-06-01T00:00:00Z" }),
      message({ id: "earlier", sentAt: "2026-01-01T00:00:00Z" }),
    ]);
    expect((await run(createTeammateInboxTool("me"), { jobId: "j1" })).map((m) => m.id)).toEqual([
      "earlier",
      "later",
    ]);
  });

  it("marks read by DEFAULT, on omission as well as on true", async () => {
    mocks.listMessages.mockResolvedValue([message({ id: "m1" })]);
    for (const params of [{ jobId: "j1" }, { jobId: "j1", markRead: true }]) {
      mocks.markMessagesRead.mockClear();
      await run(createTeammateInboxTool("me"), params);
      expect(mocks.markMessagesRead).toHaveBeenCalledWith("j1", ["m1"], "me");
    }
  });

  it("marks nothing when markRead is explicitly false", async () => {
    mocks.listMessages.mockResolvedValue([message({ id: "m1" })]);
    await run(createTeammateInboxTool("me"), { jobId: "j1", markRead: false });
    expect(mocks.markMessagesRead).not.toHaveBeenCalled();
  });

  it("does not touch the store when there is nothing unread", async () => {
    mocks.listMessages.mockResolvedValue([message({ readBy: ["me"] })]);
    await run(createTeammateInboxTool("me"), { jobId: "j1" });
    expect(mocks.markMessagesRead).not.toHaveBeenCalled();
  });

  it("reads as 'unknown' when the tool was built without an agent id", async () => {
    // A caller with no agent id must not silently claim someone else's rows:
    // "unknown" matches only broadcasts, and marks them read as "unknown".
    mocks.listMessages.mockResolvedValue([
      message({ id: "broadcast", toAgentId: undefined }),
      message({ id: "addressed", toAgentId: "me" }),
    ]);
    expect((await run(createTeammateInboxTool(), { jobId: "j1" })).map((m) => m.id)).toEqual([
      "broadcast",
    ]);
    expect(mocks.markMessagesRead).toHaveBeenCalledWith("j1", ["broadcast"], "unknown");
  });
});
