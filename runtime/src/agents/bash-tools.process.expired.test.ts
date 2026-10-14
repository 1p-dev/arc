// `process log` on a swept id used to answer "No session found", which reads as
// "you invented that id" and invites the agent to re-run a command that already
// succeeded on the user's own computer. An expired id is a real id whose output
// is gone, and it now says so, with how long output is kept.

import { beforeEach, describe, expect, it } from "vitest";
import {
  addSession,
  appendOutput,
  markExited,
  pruneFinishedSessionsForTests,
  resetProcessRegistryForTests,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { createProcessTool } from "./bash-tools.process.js";

const MINUTE = 60_000;

function expireRun(id: string, options: { scopeKey?: string } = {}) {
  const session = createProcessSessionFixture({
    id,
    command: "Get-ChildItem -Recurse",
    maxOutputChars: 1_000,
    backgrounded: true,
    retainHead: true,
    retainMs: 2 * MINUTE,
  });
  session.scopeKey = options.scopeKey;
  addSession(session);
  appendOutput(session, "stdout", "a very long listing");
  markExited(session, 0, null, "completed");
  pruneFinishedSessionsForTests(Date.now() + 3 * MINUTE);
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

beforeEach(() => {
  resetProcessRegistryForTests();
});

describe("process log on an expired session", () => {
  it("says the output expired rather than that the session never existed", async () => {
    expireRun("sidekick-run-1");
    const tool = createProcessTool();

    const result = await tool.execute("call-1", { action: "log", sessionId: "sidekick-run-1" });

    const text = textOf(result);
    expect(text).toContain("Session sidekick-run-1 finished");
    expect(text).toContain("its output is no longer retained");
    expect(text).toContain("Output is kept for 2m after a run finishes");
    expect(text).not.toContain("No session found");
    expect(result.details).toMatchObject({ status: "failed" });
  });

  it("answers poll the same way, so a wait does not look like a lost id", async () => {
    expireRun("sidekick-run-2");
    const tool = createProcessTool();

    const result = await tool.execute("call-2", { action: "poll", sessionId: "sidekick-run-2" });

    expect(textOf(result)).toContain("its output is no longer retained");
  });

  it("still says nothing was found for an id that never existed", async () => {
    const tool = createProcessTool();

    const result = await tool.execute("call-3", { action: "log", sessionId: "never-ran" });

    expect(textOf(result)).toBe("No session found for never-ran");
  });

  it("does not leak another scope's expired run", async () => {
    expireRun("sidekick-run-3", { scopeKey: "agent-a" });
    const tool = createProcessTool({ scopeKey: "agent-b" });

    const result = await tool.execute("call-4", { action: "log", sessionId: "sidekick-run-3" });

    expect(textOf(result)).toBe("No session found for sidekick-run-3");
  });
});
