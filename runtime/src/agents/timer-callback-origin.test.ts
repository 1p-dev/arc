import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { MessageOrigin, TurnOrigin } from "../sessions/message-origin.js";

// A timer's callback is the runtime's own entry, but an earlier turn scheduled
// it: it carries that turn's origin (`tools/timer-tool.ts` stamps it, the
// queue starts the callback's turn with it, `agents/turn-origin.ts` reads it),
// so a turn that may not pin, compact or reach the devices cannot do so
// through a callback. Any other runtime entry with no stamp continues the
// session's last turn.

vi.mock("../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-origin.js")>()),
  readSessionOrigin: () => undefined,
  readSessionLastTurnOrigin: () => undefined,
}));
vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  // No job here records the scheduled jobs of the turn that created it.
  readJobScheduledJobsForSession: () => undefined,
}));
vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveA2aHostedTurn: () => null,
}));
vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));

const { createTimerTool } = await import("./tools/timer-tool.js");
const { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } = await import("./turn-origin.js");
const { turnOriginIsOperator } = await import("./pins/turn-origin-is-operator.js");
const { resolveOperatorDeviceDenial } = await import("./tools/policy/operator-devices.js");
const { recordSessionLastTurn, resetSessionLastTurnsForTests } =
  await import("./pi-embedded-runner/run/session-last-turn.js");

const CONFIG = { agents: { list: [{ id: "main", default: true }] } } as PlayerOneConfig;
const CHAT = "agent:main:main";
const NOW = Date.parse("2026-11-13T12:00:00.000Z");

let runs = 0;

/** A turn holding `origin` sets a timer; the payload the timer records. */
async function setTimerFrom(origin: TurnOrigin): Promise<{ origin?: MessageOrigin }> {
  const settingRun = `run-setting-${(runs += 1)}`;
  holdRunTurnOrigin(settingRun, origin);
  const callGatewayTool = vi.fn(async (method: string) =>
    method === "cron.add" ? { id: "timer-1", state: { nextRunAtMs: NOW + 60_000 } } : {},
  );
  const tool = createTimerTool(
    { agentSessionKey: CHAT, config: CONFIG, operatorDeviceTurn: { sessionKey: CHAT, runId: settingRun } },
    { callGatewayTool: callGatewayTool as never, nowMs: () => NOW },
  );
  await tool.execute("timer-call", {
    system_message: "Check the leads.",
    ui_message: "Checking the leads",
    delay_seconds: 60,
  });
  const add = callGatewayTool.mock.calls.find(([method]) => method === "cron.add") as unknown[] | undefined;
  const params = add?.[2] as { payload?: { origin?: MessageOrigin } } | undefined;
  if (!params?.payload) {
    throw new Error("the timer added no job");
  }
  return params.payload;
}

/**
 * The callback's turn as the queue starts it (`session-input/gateway.ts`):
 * the system entry, with the stamp on the provenance the runtime's own entries
 * have, in a chat whose turns carry the owner's authority.
 */
function callbackRun(stamp: MessageOrigin | undefined): string {
  const runId = `run-callback-${(runs += 1)}`;
  holdRunTurnOrigin(
    runId,
    readTurnOrigin({
      sessionKey: CHAT,
      inputSystemEntry: { type: "timer-callback", text: "Check the leads.", idempotencyKey: "timer:t-1:1" },
      ...(stamp ? { inputProvenance: { kind: "internal_system", sourceTool: "timer-callback", origin: stamp } } : {}),
      senderIsOwner: true,
      ownerAuthoritySource: "session-stamp",
    }),
  );
  return runId;
}

beforeEach(() => {
  resetSessionLastTurnsForTests();
});

afterEach(() => {
  resetRunTurnOriginsForTest();
});

describe("a timer's callback", () => {
  it("set by a hook's turn is refused pins and compaction, and the operator's devices (one predicate, #208)", async () => {
    const payload = await setTimerFrom({ origin: "hook", passedOn: false });
    expect(payload.origin).toBe("hook");

    const callback = callbackRun(payload.origin);
    expect(turnOriginIsOperator(callback)).toBe(false);
    expect(resolveOperatorDeviceDenial({ sessionKey: CHAT, runId: callback })).toBe("outside-entry");
  });

  it("set by a coding harness's turn is refused the operator's devices", async () => {
    const payload = await setTimerFrom({ origin: "remote", passedOn: false });
    expect(payload.origin).toBe("remote");

    const callback = callbackRun(payload.origin);
    expect(resolveOperatorDeviceDenial({ sessionKey: CHAT, runId: callback })).toBe("hosted-chat");
    expect(turnOriginIsOperator(callback)).toBe(false);
  });

  it("set by the operator's turn stays inside", async () => {
    const payload = await setTimerFrom({ origin: "operator", passedOn: false });

    const callback = callbackRun(payload.origin);
    expect(turnOriginIsOperator(callback)).toBe(true);
    expect(resolveOperatorDeviceDenial({ sessionKey: CHAT, runId: callback })).toBeUndefined();
  });

  it("set by a turn with no origin, or carrying none, is outside", async () => {
    const payload = await setTimerFrom({ passedOn: true });
    expect(payload).not.toHaveProperty("origin");

    const callback = callbackRun(payload.origin);
    expect(turnOriginIsOperator(callback)).toBe(false);
    expect(resolveOperatorDeviceDenial({ sessionKey: CHAT, runId: callback })).toBe("passed-on");
  });

  it("does not take the session's last turn in place of its own stamp", () => {
    recordSessionLastTurn({ sessionKey: CHAT, sessionId: "s-1", messageOrigin: "operator" } as never);

    expect(readTurnOrigin({ sessionKey: CHAT, inputSystemEntry: { type: "timer-callback" } })).toEqual({
      passedOn: true,
    });
  });
});

describe("another runtime entry with no stamp", () => {
  it("continues the session's last turn", () => {
    recordSessionLastTurn({ sessionKey: CHAT, sessionId: "s-1", messageOrigin: "contact" } as never);

    expect(
      readTurnOrigin({
        sessionKey: CHAT,
        inputSystemEntry: { type: "tool-call-recovery" },
        senderIsOwner: true,
        ownerAuthoritySource: "session-stamp",
      }),
    ).toMatchObject({ origin: "contact", passedOn: false, messageOrigin: "contact" });
  });

  it("reads the stamp the last turn's message carried", () => {
    recordSessionLastTurn({
      sessionKey: CHAT,
      sessionId: "s-1",
      inputProvenance: { kind: "inter_session", origin: "api" },
    } as never);

    expect(readTurnOrigin({ sessionKey: CHAT, inputSystemEntry: { type: "tool-call-recovery" } }).origin).toBe("api");
  });

  it("is the session's own, by its door, when no turn of it is recorded", () => {
    expect(
      readTurnOrigin({
        sessionKey: CHAT,
        inputSystemEntry: { type: "tool-call-recovery" },
        senderIsOwner: true,
        ownerAuthoritySource: "session-stamp",
      }).origin,
    ).toBe("operator");
    expect(
      readTurnOrigin({
        sessionKey: "agent:main:telegram:direct:42",
        inputSystemEntry: { type: "tool-call-recovery" },
        senderIsOwner: false,
        messageChannel: "telegram",
      }).origin,
    ).toBe("contact");
  });
});
