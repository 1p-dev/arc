import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";

/**
 * The `teammate` tool hands its caller what the team-chat runtime said of a send to a working coding harness
 * (`team-chat/harness-delivery.ts`): `harnessDelivery` and `harnessDeliveryNote` reach the model's answer, and a send that carries
 * neither shows neither.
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
const HARNESS = "agent:claude:subagent:harness-chat";

async function send(): Promise<Record<string, unknown>> {
  const tool = createTeammateTool({ agentSessionKey: "agent:main:main", config });
  const result = await tool.execute("call-1", { action: "send", sessionKey: HARNESS, message: "the build is green" });
  return result.details as Record<string, unknown>;
}

describe("a teammate send's answer about a working harness", () => {
  it("carries harnessDelivery and harnessDeliveryNote through to the model", async () => {
    hoisted.details = {
      status: "accepted",
      sessionKey: HARNESS,
      hopsRemaining: 99,
      harnessDelivery: "joins_running_turn",
      harnessDeliveryNote: "The harness is working: your message joins its running turn without cutting it.",
    };

    expect(await send()).toMatchObject({
      status: "accepted",
      harnessDelivery: "joins_running_turn",
      harnessDeliveryNote: "The harness is working: your message joins its running turn without cutting it.",
    });
  });

  it("carries the lead's advice to use a fresh coder (the memory nudge's R3)", async () => {
    hoisted.details = {
      status: "accepted",
      sessionKey: HARNESS,
      hopsRemaining: 99,
      harnessReuseAdvice: "This coder carries 612k. A new piece of work does better on a fresh coder.",
    };

    expect(await send()).toMatchObject({
      harnessReuseAdvice: "This coder carries 612k. A new piece of work does better on a fresh coder.",
    });
  });

  it("shows neither for a send that carries no harnessDelivery", async () => {
    hoisted.details = { status: "accepted", sessionKey: HARNESS, hopsRemaining: 99 };

    const answer = await send();

    expect(answer).not.toHaveProperty("harnessDelivery");
    expect(answer).not.toHaveProperty("harnessDeliveryNote");
    expect(answer).not.toHaveProperty("harnessReuseAdvice");
  });
});
