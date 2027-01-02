import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";

/**
 * T-7e2c9a14b5f3: both `teammate` and `teammate_send` forward queued-behind-running-turn fields (`queuedBehindTurn`,
 * `queuedReason`, `queuedNote`) for embedded targets, and `queuedReason` beside `harnessDelivery: "queued"` for
 * working coding harnesses.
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
const { createTeammateSendTool } = await import("./teammate-send-tool.js");

const config = { tools: { sessions: { visibility: "all" } } } as PlayerOneConfig;
const TARGET = "agent:daedalus:subagent:a2a-d49d3ed0";

describe("teammate and teammate_send queued-behind-turn forwarding", () => {
  it("forwards embedded queuedBehindTurn, queuedReason and queuedNote through both tools", async () => {
    hoisted.details = {
      status: "accepted",
      sessionKey: TARGET,
      hopsRemaining: 99,
      queuedBehindTurn: true,
      queuedReason: "origin_mismatch",
      queuedNote:
        "The target has a running turn with a different origin, so your message did not join it. It is queued for a turn of its own once the running turn ends.",
    };

    const teammate = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const teammateRes = await teammate.execute("call-1", { action: "send", sessionKey: TARGET, message: "Pool 33" });
    expect(teammateRes.details).toMatchObject({
      status: "accepted",
      queuedBehindTurn: true,
      queuedReason: "origin_mismatch",
      queuedNote:
        "The target has a running turn with a different origin, so your message did not join it. It is queued for a turn of its own once the running turn ends.",
    });

    const sendTool = createTeammateSendTool({ agentSessionKey: "agent:main:main", config });
    const sendRes = await sendTool.execute("call-2", { sessionKey: TARGET, message: "Pool 33" });
    expect(sendRes.details).toMatchObject({
      status: "accepted",
      queuedBehindTurn: true,
      queuedReason: "origin_mismatch",
      queuedNote:
        "The target has a running turn with a different origin, so your message did not join it. It is queued for a turn of its own once the running turn ends.",
    });
  });

  it("forwards queuedReason beside harnessDelivery: queued", async () => {
    hoisted.details = {
      status: "accepted",
      sessionKey: "agent:claude:acp:1",
      hopsRemaining: 99,
      harnessDelivery: "queued",
      queuedReason: "origin_mismatch",
      harnessDeliveryNote:
        "The harness is working on a turn with a different origin and cannot take your message into its running turn. It is queued, and the harness gets it as a turn of its own: after the running turn ends, or by cutting a turn that started before your message.",
    };

    const sendTool = createTeammateSendTool({ agentSessionKey: "agent:main:main", config });
    const sendRes = await sendTool.execute("call-3", { sessionKey: "agent:claude:acp:1", message: "status?" });
    expect(sendRes.details).toMatchObject({
      status: "accepted",
      harnessDelivery: "queued",
      queuedReason: "origin_mismatch",
    });
  });

  it("omits queued fields when absent from runtime details", async () => {
    hoisted.details = { status: "accepted", sessionKey: TARGET, hopsRemaining: 99 };

    const sendTool = createTeammateSendTool({ agentSessionKey: "agent:main:main", config });
    const sendRes = await sendTool.execute("call-4", { sessionKey: TARGET, message: "ok" });
    expect(sendRes.details).not.toHaveProperty("queuedBehindTurn");
    expect(sendRes.details).not.toHaveProperty("queuedReason");
    expect(sendRes.details).not.toHaveProperty("queuedNote");
    expect(sendRes.details).not.toHaveProperty("turnHeld");
    expect(sendRes.details).not.toHaveProperty("holdReason");
    expect(sendRes.details).not.toHaveProperty("holdNote");
    expect(sendRes.details).not.toHaveProperty("targetQueue");
    expect(sendRes.details).not.toHaveProperty("redacted");
    expect(sendRes.details).not.toHaveProperty("redactionNote");
  });

  it("forwards redacted and redactionNote through both teammate and teammate_send on accepted, posted, and not_placed", async () => {
    const redactionNote =
      "Some words in this message looked like a secret and were hidden before delivery. If they weren't one, say it in other words.";
    const teammate = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const sendTool = createTeammateSendTool({ agentSessionKey: "agent:main:main", config });

    for (const status of ["accepted", "posted", "not_placed"] as const) {
      hoisted.details = {
        status,
        sessionKey: TARGET,
        hopsRemaining: 99,
        redacted: true,
        redactionNote,
      };
      const teammateRes = await teammate.execute(`call-redacted-${status}`, {
        action: "send",
        sessionKey: TARGET,
        message: "hello",
      });
      expect(teammateRes.details).toMatchObject({ status, redacted: true, redactionNote });
    }

    hoisted.details = {
      status: "accepted",
      sessionKey: TARGET,
      hopsRemaining: 99,
      redacted: true,
      redactionNote,
    };
    const sendRes = await sendTool.execute("call-redacted-send", { sessionKey: TARGET, message: "hello" });
    expect(sendRes.details).toMatchObject({ status: "accepted", redacted: true, redactionNote });
  });

  it("forwards turnHeld, holdReason and holdNote through both teammate and teammate_send", async () => {
    hoisted.details = {
      status: "accepted",
      sessionKey: TARGET,
      hopsRemaining: 99,
      turnHeld: true,
      holdReason: "disk-critical",
      holdNote:
        "Background turns are paused: the disk is nearly full. Your message is queued and runs once space is freed.",
    };

    const teammate = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const teammateRes = await teammate.execute("call-5", { action: "send", sessionKey: TARGET, message: "Roll 45" });
    expect(teammateRes.details).toMatchObject({
      status: "accepted",
      turnHeld: true,
      holdReason: "disk-critical",
      holdNote:
        "Background turns are paused: the disk is nearly full. Your message is queued and runs once space is freed.",
    });

    const sendTool = createTeammateSendTool({ agentSessionKey: "agent:main:main", config });
    const sendRes = await sendTool.execute("call-6", { sessionKey: TARGET, message: "Roll 45" });
    expect(sendRes.details).toMatchObject({
      status: "accepted",
      turnHeld: true,
      holdReason: "disk-critical",
      holdNote:
        "Background turns are paused: the disk is nearly full. Your message is queued and runs once space is freed.",
    });
  });

  it("forwards targetQueue summary (count, oldest age, origins) through both teammate and teammate_send", async () => {
    const targetQueue = {
      count: 3,
      waitingCount: 2,
      oldestAgeMs: 9_000_000,
      oldestAge: "2 h 30 min",
      oldestSentAt: "2026-12-02T10:34:11.520Z",
      origins: { none: 2, operator: 1 },
    };
    hoisted.details = {
      status: "accepted",
      sessionKey: TARGET,
      hopsRemaining: 99,
      queuedBehindTurn: true,
      queuedReason: "origin_mismatch",
      targetQueue,
    };

    const teammate = createTeammateTool({ agentSessionKey: "agent:main:main", config });
    const teammateRes = await teammate.execute("call-7", { action: "send", sessionKey: TARGET, message: "Pool 34" });
    expect(teammateRes.details).toMatchObject({ status: "accepted", targetQueue });

    const sendTool = createTeammateSendTool({ agentSessionKey: "agent:main:main", config });
    const sendRes = await sendTool.execute("call-8", { sessionKey: TARGET, message: "Pool 34" });
    expect(sendRes.details).toMatchObject({ status: "accepted", targetQueue });
  });
});
