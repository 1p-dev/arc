import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions.js";
import type { HookRunner } from "../plugins/hooks.js";

// The plugin `before_reset` hook used to fire from the typed `/new` and `/reset`
// commands. Those are gone (operator ruling, 2026-09-24), so the one reset left,
// `sessions.reset`, is where a plugin learns a chat is about to lose its history.
const hookRunnerMocks = vi.hoisted(() => ({
  hasHooks: vi.fn<HookRunner["hasHooks"]>(),
  runBeforeReset: vi.fn<HookRunner["runBeforeReset"]>(),
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () =>
    ({
      hasHooks: hookRunnerMocks.hasHooks,
      runBeforeReset: hookRunnerMocks.runBeforeReset,
    }) as unknown as HookRunner,
}));

const { fireBeforeResetHook } = await import("./session-reset-service.js");

describe("sessions.reset fires the before_reset plugin hook", () => {
  let dir: string;
  let storePath: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "before-reset-"));
    storePath = path.join(dir, "sessions.json");
    hookRunnerMocks.hasHooks.mockReset();
    hookRunnerMocks.runBeforeReset.mockReset();
    hookRunnerMocks.runBeforeReset.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("hands a listening plugin the chat's messages, read from the transcript before the reset", async () => {
    hookRunnerMocks.hasHooks.mockImplementation((hookName) => hookName === "before_reset");
    const transcript = [
      JSON.stringify({ type: "session", id: "prev-session" }),
      JSON.stringify({ type: "message", message: { role: "user", content: "hello" } }),
      "not json",
      JSON.stringify({ type: "message", message: { role: "assistant", content: "hi there" } }),
      "",
    ].join("\n");
    await fs.writeFile(path.join(dir, "prev-session.jsonl"), transcript, "utf-8");

    await fireBeforeResetHook({
      entry: { sessionId: "prev-session", updatedAt: 1 } as SessionEntry,
      sessionKey: "agent:navi:main",
      agentId: "navi",
      storePath,
      reason: "reset",
    });

    await vi.waitFor(() => expect(hookRunnerMocks.runBeforeReset).toHaveBeenCalledTimes(1));
    const [event, ctx] = hookRunnerMocks.runBeforeReset.mock.calls[0] ?? [];
    expect(event).toEqual({
      sessionFile: path.join(dir, "prev-session.jsonl"),
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi there" },
      ],
      reason: "reset",
    });
    expect(ctx).toEqual({ agentId: "navi", sessionKey: "agent:navi:main", sessionId: "prev-session" });
  });

  it("still fires, with no messages, when the chat has no readable transcript", async () => {
    hookRunnerMocks.hasHooks.mockImplementation((hookName) => hookName === "before_reset");

    await fireBeforeResetHook({
      entry: { sessionId: "missing-session", updatedAt: 1 } as SessionEntry,
      sessionKey: "agent:main:main",
      agentId: "main",
      storePath,
      reason: "new",
    });

    await vi.waitFor(() => expect(hookRunnerMocks.runBeforeReset).toHaveBeenCalledTimes(1));
    const [event] = hookRunnerMocks.runBeforeReset.mock.calls[0] ?? [];
    expect(event).toMatchObject({ messages: [], reason: "new" });
  });

  it("reads nothing and fires nothing when no plugin listens", async () => {
    hookRunnerMocks.hasHooks.mockReturnValue(false);
    const readFile = vi.spyOn(fs, "readFile");

    await fireBeforeResetHook({
      entry: { sessionId: "prev-session", updatedAt: 1 } as SessionEntry,
      sessionKey: "agent:main:main",
      agentId: "main",
      storePath,
      reason: "reset",
    });

    expect(hookRunnerMocks.runBeforeReset).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    readFile.mockRestore();
  });
});
