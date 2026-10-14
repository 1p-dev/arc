// A run on a paired computer has no pid here and no supervisor record, so the
// process tool's kill had nothing to act on and answered "no active supervisor
// run or process id" for a command that was very much still running. These pin
// the remote path: kill and remove use it, and what it actually did (Sidekick
// ends the whole shell session, not one process) reaches the model.

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  addSession,
  getFinishedSession,
  resetProcessRegistryForTests,
  type ProcessSession,
} from "./bash-process-registry.js";
import { createProcessTool } from "./bash-tools.process.js";

function addRemoteSession(remoteKill: ProcessSession["remoteKill"]): ProcessSession {
  const session: ProcessSession = {
    id: "sidekick-run-1",
    command: "Get-ChildItem",
    startedAt: Date.now(),
    maxOutputChars: 200_000,
    totalOutputChars: 0,
    pendingStdout: [],
    pendingStderr: [],
    pendingStdoutChars: 0,
    pendingStderrChars: 0,
    aggregated: "",
    tail: "",
    exited: false,
    truncated: false,
    backgrounded: true,
    remoteKill,
  };
  addSession(session);
  return session;
}

beforeEach(() => {
  resetProcessRegistryForTests();
});

describe("process kill on a run with no local process", () => {
  it("uses the remote kill and repeats what it did", async () => {
    const remoteKill = vi.fn(async () => ({ ok: true, message: "Closed the shell session on Frank's PC." }));
    addRemoteSession(remoteKill);
    const tool = createProcessTool();

    const result = await tool.execute("call-1", { action: "kill", sessionId: "sidekick-run-1" });

    expect(remoteKill).toHaveBeenCalledOnce();
    expect(result.content[0].type === "text" && result.content[0].text).toBe(
      "Killed session sidekick-run-1. Closed the shell session on Frank's PC.",
    );
    expect(getFinishedSession("sidekick-run-1")?.status).toBe("killed");
  });

  it("reports a remote kill that did not take, instead of claiming success", async () => {
    addRemoteSession(async () => ({ ok: false, message: "the computer is offline" }));
    const tool = createProcessTool();

    const result = await tool.execute("call-2", { action: "kill", sessionId: "sidekick-run-1" });

    expect(result.content[0].type === "text" && result.content[0].text).toContain("the computer is offline");
    expect(result.details).toMatchObject({ status: "failed" });
  });

  it("removes a remote run through the same path", async () => {
    const remoteKill = vi.fn(async () => ({ ok: true }));
    addRemoteSession(remoteKill);
    const tool = createProcessTool();

    const result = await tool.execute("call-3", { action: "remove", sessionId: "sidekick-run-1" });

    expect(remoteKill).toHaveBeenCalledOnce();
    expect(result.details).toMatchObject({ status: "completed" });
  });
});
