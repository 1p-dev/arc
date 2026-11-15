/**
 * Where a scheduled task's answers go is settled when it is created or its
 * destination edited, through the real preflight (`cron/delivery-preflight.ts`)
 * with only the dispatch resolver stubbed:
 *
 * - a task that named no destination is created, never refused: it delivers to
 *   its own conversation when that resolves, posts back into the person's web
 *   chat it was made in (delivery "chat", that chat's key recorded), and
 *   otherwise keeps its answers in its run history (delivery "none");
 * - a task that named a destination keeps it exactly, and is refused when it
 *   cannot resolve (#482).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const resolveDeliveryTargetMock = vi.fn();
const readChatMock = vi.fn();
const addMock = vi.fn();

vi.mock("../../cron/isolated-agent/delivery-target.js", () => ({
  resolveDeliveryTarget: (...args: unknown[]) => resolveDeliveryTargetMock(...args),
}));

vi.mock("../cron-chat-delivery.js", () => ({
  readCronDeliveryChat: (sessionKey: string) => readChatMock(sessionKey),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: vi.fn(() => ({ channels: {} })),
}));

vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveDefaultAgentId: vi.fn(() => "main"),
}));

const { cronHandlers } = await import("./cron.js");

type RespondError = { code?: string; message?: string };
type RespondCall = [boolean, unknown?, RespondError?];

const listMock = vi.fn();
const updateMock = vi.fn();

function addJob(params: Record<string, unknown>) {
  const respond = vi.fn();
  return {
    respond,
    run: async () =>
      await cronHandlers["cron.add"]({
        params,
        respond: respond as never,
        context: {
          cron: { add: addMock, list: listMock, update: updateMock },
          logGateway: { info: vi.fn() },
        } as never,
        client: null,
        req: { type: "req", id: "req-1", method: "cron.add" },
        isWebchatConnect: () => false,
      }),
  };
}

function updateJob(patch: Record<string, unknown>) {
  const respond = vi.fn();
  return {
    respond,
    run: async () =>
      await cronHandlers["cron.update"]({
        params: { jobId: "job-1", patch },
        respond: respond as never,
        context: {
          cron: { add: addMock, list: listMock, update: updateMock },
          logGateway: { info: vi.fn() },
        } as never,
        client: null,
        req: { type: "req", id: "req-2", method: "cron.update" },
        isWebchatConnect: () => false,
      }),
  };
}

/** An isolated task asked for in the dashboard's web chat, naming no destination. */
const WEB_CHAT_KEY = "agent:main:main";
const WEEKLY_SUMMARY = {
  name: "weekly summary",
  enabled: true,
  schedule: { kind: "cron", expr: "0 9 * * 1" },
  sessionTarget: "isolated",
  sessionKey: WEB_CHAT_KEY,
  payload: { kind: "agentTurn", message: "summarise the week" },
};

const STORED_JOB = {
  id: "job-1",
  name: "weekly summary",
  enabled: true,
  createdAtMs: 1,
  updatedAtMs: 1,
  schedule: { kind: "cron", expr: "0 9 * * 1" },
  sessionTarget: "isolated",
  payload: { kind: "agentTurn", message: "summarise the week" },
  delivery: { mode: "announce", channel: "telegram", to: "12345" },
  state: {},
};

/** A task created in a chat: bound there, and with no channel of its own. */
const CHAT_BOUND_JOB = {
  ...STORED_JOB,
  sessionTarget: "session:agent:main:webchat:abc",
  sessionKey: "agent:main:webchat:abc",
  delivery: undefined,
};

const RESOLVES = { ok: true, channel: "telegram", to: "12345", mode: "implicit" } as const;
const CHAT_CANNOT_RECEIVE = {
  ok: false,
  mode: "implicit",
  error: new Error(
    "This scheduled task named no delivery channel, and the conversation it belongs to cannot receive one.",
  ),
} as const;

function addedJob(): { delivery?: Record<string, unknown> } {
  return addMock.mock.calls[0]?.[0] as { delivery?: Record<string, unknown> };
}

/** The catalogue's answer for a person's own web chat, by its canonical key. */
function aPersonsWebChat(sessionKey: string) {
  return { state: "ok", sessionKey: sessionKey.toLowerCase() };
}

describe("cron.add delivery", () => {
  beforeEach(() => {
    resolveDeliveryTargetMock.mockReset().mockResolvedValue(RESOLVES);
    readChatMock.mockReset().mockImplementation(aPersonsWebChat);
    addMock.mockReset().mockImplementation(async (job: Record<string, unknown>) => ({ id: "job-1", ...job }));
    listMock.mockReset().mockResolvedValue([STORED_JOB]);
    updateMock.mockReset().mockResolvedValue({ ...STORED_JOB });
  });

  it("posts an unnamed isolated task's answers back into the web chat it was made in", async () => {
    // The 4.0.30 finding, then Frank's yes: an agent asked for a recurring job
    // in the web chat names no channel, the chat cannot receive a channel
    // delivery, and each answer comes back into that chat by its recorded key.
    resolveDeliveryTargetMock.mockResolvedValue(CHAT_CANNOT_RECEIVE);

    const { respond, run } = addJob(WEEKLY_SUMMARY);
    await run();

    const [ok, payload] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(true);
    expect((payload as { id?: string }).id).toBe("job-1");
    expect(addMock).toHaveBeenCalledTimes(1);
    expect(readChatMock).toHaveBeenCalledWith(WEB_CHAT_KEY);
    expect(addedJob().delivery).toEqual({ mode: "chat", sessionKey: WEB_CHAT_KEY });
  });

  it("keeps an unnamed task's answers in its run history when it was not made in a person's web chat", async () => {
    // A helper's chat, a scheduled run, a flow: no chat a person reads.
    resolveDeliveryTargetMock.mockResolvedValue(CHAT_CANNOT_RECEIVE);
    readChatMock.mockImplementation((sessionKey: string) => ({ state: "not-a-chat", sessionKey }));

    await addJob({ ...WEEKLY_SUMMARY, sessionKey: "agent:main:subagent:abc" }).run();

    expect(addedJob().delivery).toEqual({ mode: "none" });
  });

  it("keeps the answers of a task made with no chat (the CLI) in its run history", async () => {
    resolveDeliveryTargetMock.mockResolvedValue(CHAT_CANNOT_RECEIVE);
    const { sessionKey: _none, ...fromTheCli } = WEEKLY_SUMMARY;

    await addJob(fromTheCli).run();

    expect(readChatMock).not.toHaveBeenCalled();
    expect(addedJob().delivery).toEqual({ mode: "none" });
  });

  it("records a chat delivery asked for by name against the task's own chat", async () => {
    // The Scheduled Tasks form switching a task to "This chat" sends no key.
    await addJob({ ...WEEKLY_SUMMARY, delivery: { mode: "chat" } }).run();

    expect(resolveDeliveryTargetMock).not.toHaveBeenCalled();
    expect(addedJob().delivery).toEqual({ mode: "chat", sessionKey: WEB_CHAT_KEY });
  });

  it("refuses a chat delivery into any chat but the one the task was made in (#532)", async () => {
    const { respond, run } = addJob({
      ...WEEKLY_SUMMARY,
      delivery: { mode: "chat", sessionKey: "agent:main:aa:someone-elses-chat" },
    });
    await run();

    const [ok, , error] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(false);
    expect(error?.message).toContain("only into the chat it was made in");
    expect(addMock).not.toHaveBeenCalled();
  });

  it("delivers an unnamed task to its own conversation when that conversation can receive it", async () => {
    const { respond, run } = addJob({ ...WEEKLY_SUMMARY, sessionKey: "agent:main:telegram:direct:12345" });
    await run();

    const [ok] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(true);
    expect(addedJob().delivery).toEqual({ mode: "announce" });
    // Only the task's own conversation may answer for it, never the agent's
    // last conversation elsewhere (#532).
    expect(resolveDeliveryTargetMock).toHaveBeenCalledWith(
      expect.anything(),
      "main",
      expect.objectContaining({
        channel: "last",
        sessionKey: "agent:main:telegram:direct:12345",
        implicitTargetScope: "bound-session",
      }),
    );
  });

  it("keeps an explicit delivery exactly as it was asked for", async () => {
    const delivery = { mode: "announce", channel: "telegram", to: "12345", bestEffort: true };
    const { respond, run } = addJob({ ...WEEKLY_SUMMARY, delivery });
    await run();

    const [ok] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(true);
    expect(addedJob().delivery).toEqual(delivery);
  });

  it("refuses a named destination that cannot resolve, and creates nothing", async () => {
    // The person asking for the task is present at this moment and nowhere
    // later, so this is the one place a wrong channel can be corrected (#482).
    resolveDeliveryTargetMock.mockResolvedValue({
      ok: false,
      mode: "explicit",
      error: new Error("Unknown channel: telegarm"),
    });

    const { respond, run } = addJob({ ...WEEKLY_SUMMARY, delivery: { mode: "announce", channel: "telegarm" } });
    await run();

    const [ok, , error] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(false);
    expect(error?.message).toContain("nowhere to deliver");
    expect(addMock).not.toHaveBeenCalled();
  });

  it("asks nothing of a task that delivers by webhook or not at all", async () => {
    await addJob({ ...WEEKLY_SUMMARY, delivery: { mode: "none" } }).run();
    await addJob({ ...WEEKLY_SUMMARY, delivery: { mode: "webhook", to: "https://example.invalid/hook" } }).run();

    expect(resolveDeliveryTargetMock).not.toHaveBeenCalled();
    expect(addMock).toHaveBeenCalledTimes(2);
  });
});

describe("cron.update delivery", () => {
  beforeEach(() => {
    resolveDeliveryTargetMock.mockReset().mockResolvedValue(RESOLVES);
    readChatMock.mockReset().mockImplementation(aPersonsWebChat);
    addMock.mockReset();
    listMock.mockReset().mockResolvedValue([STORED_JOB]);
    updateMock.mockReset().mockResolvedValue({ ...STORED_JOB });
  });

  it("applies an edit to an unnamed destination the task's chat cannot receive, with nothing sent", async () => {
    // The same rule through the other door: an edit is never refused for
    // naming no destination, it keeps the answers in the run history.
    resolveDeliveryTargetMock.mockResolvedValue(CHAT_CANNOT_RECEIVE);
    listMock.mockResolvedValue([CHAT_BOUND_JOB]);

    const { respond, run } = updateJob({ delivery: { mode: "announce" } });
    await run();

    const [ok] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(true);
    expect(updateMock).toHaveBeenCalledWith("job-1", expect.objectContaining({ delivery: { mode: "none" } }));
  });

  it("keeps the edit's own settings and target spelling when its answers stay in the run history", async () => {
    // Only the mode changes: a channel the task carried stays replaced by the
    // one the edit gave, so a later announce does not revive the old target.
    resolveDeliveryTargetMock.mockResolvedValue(CHAT_CANNOT_RECEIVE);
    listMock.mockResolvedValue([{ ...STORED_JOB, delivery: { mode: "announce", channel: "telegram" } }]);

    await updateJob({ delivery: { channel: "last", bestEffort: true } }).run();

    expect(updateMock).toHaveBeenCalledWith(
      "job-1",
      expect.objectContaining({
        delivery: expect.objectContaining({ mode: "none", channel: "last", bestEffort: true }),
      }),
    );
  });

  it("checks the job as it would be after the patch, not as it is stored", async () => {
    listMock.mockResolvedValue([CHAT_BOUND_JOB]);

    await updateJob({ delivery: { mode: "announce" } }).run();

    // Stored: no delivery at all. Patched: announce with no channel named,
    // asked of the task's own conversation only.
    expect(resolveDeliveryTargetMock).toHaveBeenCalledWith(
      expect.anything(),
      "main",
      expect.objectContaining({
        channel: "last",
        sessionKey: "agent:main:webchat:abc",
        implicitTargetScope: "bound-session",
      }),
    );
  });

  it("switches a task made in a web chat to posting into it, and refuses when that chat is in the Trash", async () => {
    const madeInAChat = { ...STORED_JOB, delivery: { mode: "none" }, sessionKey: WEB_CHAT_KEY };
    listMock.mockResolvedValue([madeInAChat]);

    await updateJob({ delivery: { mode: "chat" } }).run();
    expect(updateMock).toHaveBeenCalledWith(
      "job-1",
      expect.objectContaining({ delivery: { mode: "chat", sessionKey: WEB_CHAT_KEY } }),
    );

    readChatMock.mockImplementation((sessionKey: string) => ({ state: "trashed", sessionKey }));
    const { respond, run } = updateJob({ delivery: { mode: "chat" } });
    await run();
    const [ok, , error] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(false);
    expect(error?.message).toContain("in the Trash");
  });

  it("refuses an edit to a named destination that cannot resolve", async () => {
    resolveDeliveryTargetMock.mockResolvedValue({
      ok: false,
      mode: "explicit",
      error: new Error("Unknown channel: telegarm"),
    });

    const { respond, run } = updateJob({ delivery: { channel: "telegarm" } });
    await run();

    const [ok, , error] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(false);
    expect(error?.message).toContain("nowhere to deliver");
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("leaves an edit that does not restate the destination alone", async () => {
    // Renaming a task saved before this check existed must not fail on a
    // destination it has carried all along.
    const { respond, run } = updateJob({ name: "weekly summary (renamed)" });
    await run();

    const [ok] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(true);
    expect(resolveDeliveryTargetMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledWith("job-1", expect.objectContaining({ name: "weekly summary (renamed)" }));
  });

  it("applies an edit whose named destination resolves, unchanged", async () => {
    const { respond, run } = updateJob({ delivery: { channel: "email", to: "ops@example.com" } });
    await run();

    const [ok] = respond.mock.calls[0] as RespondCall;
    expect(ok).toBe(true);
    expect(resolveDeliveryTargetMock).toHaveBeenCalledTimes(1);
    expect(updateMock).toHaveBeenCalledWith(
      "job-1",
      expect.objectContaining({ delivery: { channel: "email", to: "ops@example.com" } }),
    );
  });
});
