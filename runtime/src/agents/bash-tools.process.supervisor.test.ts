import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addSession, getFinishedSession, getSession, resetProcessRegistryForTests } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { createProcessTool, type ProcessToolDeps } from "./bash-tools.process.js";

const { supervisorMock } = vi.hoisted(() => ({
  supervisorMock: {
    spawn: vi.fn(),
    cancel: vi.fn(),
    cancelScope: vi.fn(),
    cancelAll: vi.fn(),
    reconcileOrphans: vi.fn(),
    getRecord: vi.fn(),
    listRecords: vi.fn((): unknown[] => []),
  },
}));

// A fake process table behind both halves of the pid fallback: the kill takes a
// pid out, and the liveness check reads it. The check used to probe the real
// host, so the fallback test failed whenever an unrelated process on the runner
// held the fixture's pid, after the tool waited out its 5 s exit confirmation.
const livePids = new Set<number>();
const { killProcessTreeMock, isProcessAliveMock } = vi.hoisted(() => ({
  killProcessTreeMock: vi.fn(),
  isProcessAliveMock: vi.fn(),
}));

function createBackgroundSession(id: string, pid?: number) {
  return createProcessSessionFixture({
    id,
    command: "sleep 999",
    backgrounded: true,
    ...(pid === undefined ? {} : { pid }),
  });
}

function createTestProcessTool() {
  return createProcessTool(undefined, {
    supervisor: supervisorMock as unknown as ProcessToolDeps["supervisor"],
    killProcessTree: killProcessTreeMock as ProcessToolDeps["killProcessTree"],
    isProcessAlive: isProcessAliveMock as ProcessToolDeps["isProcessAlive"],
  });
}

describe("process tool supervisor cancellation", () => {
  beforeEach(() => {
    supervisorMock.spawn.mockReset();
    supervisorMock.cancel.mockReset();
    supervisorMock.cancelScope.mockReset();
    supervisorMock.cancelAll.mockReset();
    supervisorMock.reconcileOrphans.mockReset();
    supervisorMock.getRecord.mockReset();
    supervisorMock.listRecords.mockReset().mockReturnValue([]);
    livePids.clear();
    killProcessTreeMock.mockReset().mockImplementation((pid: number) => {
      livePids.delete(pid);
    });
    isProcessAliveMock.mockReset().mockImplementation((pid: number) => livePids.has(pid));
  });

  afterEach(() => {
    resetProcessRegistryForTests();
  });

  it("advertises every supported process action", () => {
    const processTool = createTestProcessTool();
    const actionSchema = processTool.parameters.properties.action as {
      enum: string[];
    };

    expect(actionSchema.enum).toEqual([
      "list",
      "poll",
      "log",
      "write",
      "send-keys",
      "submit",
      "paste",
      "kill",
      "clear",
      "remove",
    ]);
    expect(processTool.description).toContain("clear");
    expect(processTool.description).toContain("remove");
  });

  it("routes kill through supervisor when run is managed", async () => {
    let state = "running";
    supervisorMock.getRecord.mockImplementation(() => ({ runId: "sess", state }));
    supervisorMock.cancel.mockImplementation(() => {
      state = "exited";
    });
    addSession(createBackgroundSession("sess"));
    const processTool = createTestProcessTool();

    const result = await processTool.execute("toolcall", {
      action: "kill",
      sessionId: "sess",
    });

    expect(supervisorMock.cancel).toHaveBeenCalledWith("sess", "manual-cancel");
    expect(getSession("sess")).toBeDefined();
    expect(getSession("sess")?.exited).toBe(false);
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: "Killed session sess.",
    });
    expect(result.details).toMatchObject({ status: "completed" });
  });

  it("preserves the session when supervisor cancellation does not settle", async () => {
    vi.useFakeTimers();
    try {
      supervisorMock.getRecord.mockReturnValue({ runId: "sess", state: "running" });
      addSession(createBackgroundSession("sess"));
      const processTool = createTestProcessTool();

      const resultPromise = processTool.execute("toolcall", {
        action: "kill",
        sessionId: "sess",
      });
      await vi.advanceTimersByTimeAsync(5000);
      const result = await resultPromise;

      expect(supervisorMock.cancel).toHaveBeenCalledWith("sess", "manual-cancel");
      expect(getSession("sess")).toBeDefined();
      expect(result.details).toMatchObject({ status: "failed" });
    } finally {
      vi.useRealTimers();
    }
  });

  // A run already exiting has been signalled. Its pid may since have been
  // reaped and reused, so a second kill waits on it and never signals again
  // (re-check 2 of the background-command halt, which shares this path).
  it("waits on a run already exiting without signalling it again", async () => {
    let state = "exiting";
    supervisorMock.getRecord.mockImplementation(() => ({ runId: "sess", state }));
    addSession(createBackgroundSession("sess"));
    const processTool = createTestProcessTool();

    const resultPromise = processTool.execute("toolcall", { action: "kill", sessionId: "sess" });
    state = "exited";
    const result = await resultPromise;

    expect(supervisorMock.cancel).not.toHaveBeenCalled();
    expect(result.content[0]).toMatchObject({ type: "text", text: "Killed session sess." });
  });

  it("lists active supervisor records whose friendly handle was lost", async () => {
    supervisorMock.listRecords.mockReturnValue([
      {
        runId: "recovered-run",
        state: "exiting",
        startedAtMs: Date.now() - 1000,
        commandLabel: "sleep 999",
      },
    ]);
    const processTool = createTestProcessTool();

    const result = await processTool.execute("toolcall", { action: "list" });

    expect(result.details).toMatchObject({
      status: "completed",
      sessions: [
        expect.objectContaining({
          sessionId: "recovered-run",
          recovered: true,
          status: "exiting",
        }),
      ],
    });
  });

  it("remove drops a running session only after cancellation is confirmed", async () => {
    let state = "running";
    supervisorMock.getRecord.mockImplementation(() => ({ runId: "sess", state }));
    supervisorMock.cancel.mockImplementation(() => {
      state = "exited";
    });
    addSession(createBackgroundSession("sess"));
    const processTool = createTestProcessTool();

    const result = await processTool.execute("toolcall", {
      action: "remove",
      sessionId: "sess",
    });

    expect(supervisorMock.cancel).toHaveBeenCalledWith("sess", "manual-cancel");
    expect(getSession("sess")).toBeUndefined();
    expect(getFinishedSession("sess")).toBeUndefined();
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: "Removed session sess.",
    });
    expect(result.details).toMatchObject({ status: "completed" });
  });

  it("falls back to process-tree kill when supervisor record is missing", async () => {
    supervisorMock.getRecord.mockReturnValue(undefined);
    livePids.add(4242);
    addSession(createBackgroundSession("sess-fallback", 4242));
    const processTool = createTestProcessTool();

    const result = await processTool.execute("toolcall", {
      action: "kill",
      sessionId: "sess-fallback",
    });

    expect(killProcessTreeMock).toHaveBeenCalledWith(4242, { graceMs: 0 });
    expect(isProcessAliveMock).toHaveBeenCalledWith(4242);
    expect(getSession("sess-fallback")).toBeUndefined();
    expect(getFinishedSession("sess-fallback")).toBeDefined();
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: "Killed session sess-fallback.",
    });
  });

  it("keeps the session when its pid outlives the process-tree kill", async () => {
    vi.useFakeTimers();
    try {
      supervisorMock.getRecord.mockReturnValue(undefined);
      killProcessTreeMock.mockImplementation(() => {});
      livePids.add(4242);
      addSession(createBackgroundSession("sess-survivor", 4242));
      const processTool = createTestProcessTool();

      const resultPromise = processTool.execute("toolcall", {
        action: "kill",
        sessionId: "sess-survivor",
      });
      await vi.advanceTimersByTimeAsync(5000);
      const result = await resultPromise;

      expect(killProcessTreeMock).toHaveBeenCalledWith(4242, { graceMs: 0 });
      expect(getSession("sess-survivor")?.exited).toBe(false);
      expect(result.details).toMatchObject({ status: "failed" });
      expect(result.content[0]).toMatchObject({
        type: "text",
        text: "Termination did not complete for session sess-survivor; the process remains registered.",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails remove when no supervisor record and no pid is available", async () => {
    supervisorMock.getRecord.mockReturnValue(undefined);
    addSession(createBackgroundSession("sess-no-pid"));
    const processTool = createTestProcessTool();

    const result = await processTool.execute("toolcall", {
      action: "remove",
      sessionId: "sess-no-pid",
    });

    expect(killProcessTreeMock).not.toHaveBeenCalled();
    expect(getSession("sess-no-pid")).toBeDefined();
    expect(result.details).toMatchObject({ status: "failed" });
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: "Unable to remove session sess-no-pid: no active supervisor run or process id.",
    });
  });
});
