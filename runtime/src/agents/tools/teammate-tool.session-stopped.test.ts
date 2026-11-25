import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";

/**
 * A-1125-49 (25 Nov 2026): the team-chat runtime said a send's target was stopped (`sessionStopped`, A-1125-42), but
 * the `teammate` tool's answer kept a fixed list of fields that left it out, so the Ops lead's send to a halted harness
 * read as plain "accepted". The tool's answer carries it now, with whether the message was kept.
 */

const hoisted = vi.hoisted(() => ({
  details: {} as Record<string, unknown>,
}));

vi.mock("../team-chat/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../team-chat/runtime.js")>()),
  createAgentChatRuntime: () => async () => ({
    content: [{ type: "text", text: JSON.stringify(hoisted.details) }],
    details: hoisted.details,
  }),
}));

const { createTeammateTool } = await import("./teammate-tool.js");

const config = { tools: { sessions: { visibility: "all" } } } as PlayerOneConfig;
const HALTED = "agent:gemini:acp:966ab76d-0000-4000-8000-000000000000";

async function send(): Promise<Record<string, unknown>> {
  const tool = createTeammateTool({ agentSessionKey: "agent:ops:main", config });
  const result = await tool.execute("call-1", { action: "send", sessionKey: HALTED, message: "status?" });
  return result.details as Record<string, unknown>;
}

describe("a teammate send's answer about a stopped session", () => {
  it("carries sessionStopped, its note and whether the message was kept through to the model", async () => {
    hoisted.details = {
      status: "accepted",
      sessionKey: HALTED,
      hopsRemaining: 99,
      sessionStopped: true,
      messageKept: true,
      sessionStoppedNote: "The session is stopped: your message is kept, and it wakes nothing.",
    };

    expect(await send()).toMatchObject({
      status: "accepted",
      sessionStopped: true,
      messageKept: true,
      sessionStoppedNote: "The session is stopped: your message is kept, and it wakes nothing.",
    });
  });

  it("says a message past the cap was not kept", async () => {
    hoisted.details = {
      status: "accepted",
      sessionKey: HALTED,
      hopsRemaining: 99,
      sessionStopped: true,
      messageKept: false,
      sessionStoppedNote: "The session is stopped, and your message was not kept.",
    };

    expect(await send()).toMatchObject({ sessionStopped: true, messageKept: false });
  });

  it("shows none of it for a session that is not stopped", async () => {
    hoisted.details = { status: "accepted", sessionKey: HALTED, hopsRemaining: 99 };

    const answer = await send();

    expect(answer).not.toHaveProperty("sessionStopped");
    expect(answer).not.toHaveProperty("sessionStoppedNote");
    expect(answer).not.toHaveProperty("messageKept");
  });
});
