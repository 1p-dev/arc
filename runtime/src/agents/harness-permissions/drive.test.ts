/**
 * A message to a coding harness meets the guards its start meets
 * (`harness-permissions/drive.ts`): a sandboxed sender, a turn from outside and a turn
 * that may not reach the operator's devices are refused before anything is
 * delivered, and a target that is no harness is left to the other checks.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { resetRunTurnOriginsForTest } from "../turn-origin.js";

const hosted = vi.hoisted(() => ({
  chats: new Set<string>(),
  acpRows: new Set<string>(),
  acpLogs: [] as string[],
}));

vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      if (subsystem !== "acp") {
        return logger;
      }
      return {
        ...logger,
        info: (message: string, ...rest: unknown[]) => {
          hosted.acpLogs.push(message);
          return (logger.info as (msg: string, ...args: unknown[]) => unknown)(message, ...rest);
        },
      };
    },
  };
});

// The rows the ACP session manager reads (`acp/control-plane/manager.core.ts`, `resolveSession`): a row with ACP meta is
// a harness to it, whatever its key looks like.
vi.mock("../../acp/runtime/session-meta.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../acp/runtime/session-meta.js")>()),
  readAcpSessionEntry: (params: { sessionKey: string }) =>
    hosted.acpRows.has(params.sessionKey)
      ? { sessionKey: params.sessionKey, acp: { backend: "acpx", agent: "claude", mode: "persistent" } }
      : null,
}));

vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string) => (hosted.chats.has(sessionKey) ? { sessionKey } : undefined),
}));

vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  noticeOriginForSession: () => "operator",
  readSessionNoticeOrigin: () => "operator",
}));

const { harnessDriverStamp, harnessTargetRefusal } = await import("./drive.js");
const { turnProvenanceStamp } = await import("../../sessions/message-origin.js");

const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const SENDER = "agent:main:main";
const cfg = {
  agents: { list: [{ id: "main" }, { id: "support", sandbox: { mode: "all" } }] },
} as unknown as PlayerOneConfig;
const operator = { origin: "operator" as const, passedOn: false };

afterEach(() => {
  hosted.chats.clear();
  hosted.acpRows.clear();
  hosted.acpLogs.length = 0;
  resetRunTurnOriginsForTest();
});

describe("a message to a coding harness", async () => {
  it("goes ahead from the operator's own turn", async () => {
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: HARNESS,
        sender: { sessionKey: SENDER, sandboxed: false, origin: operator },
      }),
    ).toBeUndefined();
  });

  it("is refused from a sandboxed session, as the sender states it or as its agent is", async () => {
    const stated = await harnessTargetRefusal({
      cfg,
      targetSessionKey: HARNESS,
      sender: { sessionKey: SENDER, sandboxed: true, origin: operator },
    });
    const byAgent = await harnessTargetRefusal({
      cfg,
      targetSessionKey: HARNESS,
      sender: { sessionKey: "agent:support:main", sandboxed: false, origin: operator },
    });
    for (const refusal of [stated, byAgent]) {
      expect(refusal).toContain("A sandboxed session cannot message a coding harness");
    }
  });

  it.each([
    ["a contact's turn", { origin: "contact" as const, passedOn: false }],
    ["another instance's turn", { origin: "remote" as const, passedOn: true }],
    ["an app's turn", { origin: "api" as const, passedOn: false }],
    ["a scheduled job's turn", { origin: "cron" as const, passedOn: true }],
    ["a turn nothing stamped", { passedOn: true }],
  ])("is refused from %s", async (_name, origin) => {
    const refusal = await harnessTargetRefusal({
      cfg,
      targetSessionKey: HARNESS,
      sender: { sessionKey: SENDER, sandboxed: false, origin },
    });
    expect(refusal).toContain("may not message a coding harness");
  });

  it("is refused from a chat someone outside started, even in the operator's own turn", async () => {
    const hostedChat = "agent:main:a2a:hosted-1";
    hosted.chats.add(hostedChat);
    const refusal = await harnessTargetRefusal({
      cfg,
      targetSessionKey: HARNESS,
      sender: { sessionKey: hostedChat, sandboxed: false, origin: operator },
    });
    expect(refusal).toContain("may not message a coding harness");
  });

  // The reviewer's nit on PR #186: the manager drives any row with ACP meta, so that is what makes a harness here too.
  it("is refused from a contact's turn to a session with ACP meta, though its key is not an ACP key", async () => {
    hosted.acpRows.add("agent:worker:task-1");
    const refusal = await harnessTargetRefusal({
      cfg,
      targetSessionKey: "agent:worker:task-1",
      sender: { sessionKey: SENDER, sandboxed: false, origin: { origin: "contact", passedOn: false } },
    });
    expect(refusal).toContain("may not message a coding harness");
  });

  it("is left to the other checks when the target is no harness", async () => {
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: "agent:worker:subagent:w-1",
        sender: { sessionKey: SENDER, sandboxed: true, origin: { passedOn: true } },
      }),
    ).toBeUndefined();
  });
});

// Case 3 of 23 Nov 2026: four sends to a Wren session answered "accepted" and none was delivered, because the door that
// delivers a harness's prompt refused them later. The send now asks the delivery's rules on the delivery's facts.
describe("a send the delivery would refuse is refused at the send, never accepted", () => {
  const scheduledDeps = (mayStart: boolean) => ({
    readJob: vi.fn(async () => undefined),
    makerIsOwnAgent: vi.fn(() => mayStart),
    isSessionSandboxed: vi.fn(async () => false),
  });
  const send = (
    origin: Parameters<typeof harnessTargetRefusal>[0]["sender"]["origin"],
    targetOrigin?: "cron",
    mayStart = true,
    targetJobs?: { scheduledJobs: string[] },
  ) =>
    harnessTargetRefusal(
      { cfg, targetSessionKey: HARNESS, sender: { sessionKey: SENDER, sandboxed: false, origin } },
      { readTarget: () => ({ origin: targetOrigin, jobs: targetJobs }), scheduled: scheduledDeps(mayStart) },
    );

  it("refuses an operator's send to a harness whose session a scheduled job's turn started", async () => {
    expect(await send(operator, "cron")).toContain("Nothing was sent.");
  });

  it("refuses a send carrying a scheduled job that is gone and carries no maker stamp", async () => {
    expect(await send({ ...operator, scheduledJobs: ["timer-gone"] })).toContain(
      "could not be found to say who made it",
    );
  });

  it("refuses a send carrying a job whose maker is not one of this installation's own trusted agents", async () => {
    const origin = {
      ...operator,
      scheduledJobs: ["timer-1"],
      scheduledJobMakers: { "timer-1": { makerSessionKey: "agent:helper:main", timer: true as const } },
    };
    expect(await send(origin, undefined, false)).toContain("is not one of this installation's own trusted agents");
  });

  // Review of PR #176, P3 (a): the delivery merges the jobs the harness session was started with; so does the send.
  it("refuses a send to a harness started with a scheduled job that is gone and carries no maker stamp", async () => {
    expect(await send(operator, undefined, true, { scheduledJobs: ["job-gone"] })).toContain(
      "could not be found to say who made it",
    );
  });

  // Review of PR #176, F1: the delivery reads a session whose row cannot be read as unstamped, outside.
  it("refuses a send to a harness whose session row cannot be read", async () => {
    const refusal = await harnessTargetRefusal(
      { cfg, targetSessionKey: HARNESS, sender: { sessionKey: SENDER, sandboxed: false, origin: operator } },
      { readTarget: () => ({ unreadable: true }), scheduled: scheduledDeps(true) },
    );
    expect(refusal).toContain("Nothing was sent.");
  });

  // A-1125-28: the turn a job's message woke is judged by the jobs it received, though it passes none on.
  it("judges a woken turn's send by the jobs it only received: an outside maker's is refused, an own agent's taken", async () => {
    const woken = {
      ...operator,
      scheduledJobs: ["timer-ops"],
      scheduledJobMakers: { "timer-ops": { makerSessionKey: "agent:ops-manager:subagent:lead", timer: true as const } },
      receivedScheduledJobs: ["timer-ops"],
    };
    expect(turnProvenanceStamp(woken).scheduledJobs).toBeUndefined();
    expect(await send(woken, undefined, false)).toContain("is not one of this installation's own trusted agents");
    // A lead's own timer reaching its worker: the job's maker is one of this installation's own agents.
    expect(await send(woken, undefined, true)).toBeUndefined();
  });

  // Cases 1 and 4: a timer set in the operator's turn, its callback's send, and a send one hop further on.
  it("takes a send from a fired timer's chain an own agent made, after the timer is gone", async () => {
    const callbackTurn = {
      ...operator,
      scheduledJobs: ["timer-1"],
      scheduledJobMakers: { "timer-1": { makerSessionKey: SENDER, timer: true as const } },
    };
    expect(await send(callbackTurn)).toBeUndefined();
    const stamp = turnProvenanceStamp(callbackTurn);
    const nextHop = {
      origin: stamp.origin,
      passedOn: true,
      scheduledJobs: stamp.scheduledJobs,
      scheduledJobMakers: stamp.scheduledJobMakers,
    };
    expect(await send(nextHop)).toBeUndefined();
  });
});

// A-1127-11: a send is never a person's own chat in the harness's, so it is refused at the send while the harness
// agent's account has its "Let my agents use it" switch off, as its delivery would be, and goes ahead while it is on.
describe("a message to a harness agent whose account's agent-use switch is off", () => {
  const facts = (allowed: boolean) => ({
    readFacts: vi.fn(async () => ({
      kind: "fixed" as const,
      accountWords: "Google Antigravity account",
      computer: "Studio",
      allowed,
    })),
  });
  const send = async (allowed: boolean) =>
    await harnessTargetRefusal(
      { cfg, targetSessionKey: HARNESS, sender: { sessionKey: SENDER, sandboxed: false, origin: operator } },
      { readTarget: () => ({}), agentUse: facts(allowed) },
    );

  it("is refused while off, with the switch's sentence", async () => {
    expect(await send(false)).toBe(
      "claude runs on the Google Antigravity account on Studio, whose \"Let my agents use it\" switch is off, so only a person's own chat with claude can give it work. Ask the operator: they can switch it on in Accounts, on that account's row. Nothing was sent.",
    );
  });

  it("goes ahead while on", async () => {
    expect(await send(true)).toBeUndefined();
  });
});

// T-4d8f2b6e1a93 (roll 42): every refused send in harnessTargetRefusal writes one structured log line naming the
// sender session, target harness, origin, passedOn/unverified flags, and refusal reason so operators can count and
// trace refusals directly in the app log.
describe("structured refusal logging on harnessTargetRefusal", () => {
  const sendRefusalLogs = () => hosted.acpLogs.filter((line) => line.startsWith("evt=harness-send-refused "));

  it("logs session, target, origin, passedOn and reason for passed-on, unverified, sandboxed, target-outside, scheduled and agent-use refusals", async () => {
    // 1. Passed-on stampless turn (exact roll-42 Arc lead -> coder refusal shape).
    const arcLead = "agent:arc-manager:subagent:a2a-c43eb3df-9336-42fe-a2a1-3f20d7cf560e";
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: HARNESS,
        sender: { sessionKey: arcLead, sandboxed: false, origin: { passedOn: true } },
      }),
    ).toContain("passed on from a turn that may not use them");
    expect(sendRefusalLogs().at(-1)).toBe(
      `evt=harness-send-refused reason=passed-on origin=none passedOn=true session=${arcLead} target=${HARNESS}`,
    );

    // 2. Unverified turn (scan cap exceeded) includes unverified=.
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: HARNESS,
        sender: {
          sessionKey: arcLead,
          sandboxed: false,
          origin: { passedOn: true, unverifiedReason: "turn-start-scan-cap" },
        },
      }),
    ).toContain("8 MiB transcript scan cap");
    expect(sendRefusalLogs().at(-1)).toBe(
      `evt=harness-send-refused reason=passed-on origin=none passedOn=true unverified=turn-start-scan-cap session=${arcLead} target=${HARNESS}`,
    );

    // 3. Sandboxed sender.
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: HARNESS,
        sender: { sessionKey: SENDER, sandboxed: true, origin: operator },
      }),
    ).toContain("A sandboxed session cannot message a coding harness");
    expect(sendRefusalLogs().at(-1)).toBe(
      `evt=harness-send-refused reason=sandboxed origin=operator passedOn=false session=${SENDER} target=${HARNESS}`,
    );

    // 4. Target session outside (e.g. unreadable target row).
    expect(
      await harnessTargetRefusal(
        { cfg, targetSessionKey: HARNESS, sender: { sessionKey: SENDER, sandboxed: false, origin: operator } },
        { readTarget: () => ({ unreadable: true }) },
      ),
    ).toContain("Nothing was sent.");
    expect(sendRefusalLogs().at(-1)).toBe(
      `evt=harness-send-refused reason=target-outside origin=operator passedOn=false session=${SENDER} target=${HARNESS}`,
    );

    // 5. Scheduled-job refusal.
    expect(
      await harnessTargetRefusal(
        {
          cfg,
          targetSessionKey: HARNESS,
          sender: { sessionKey: SENDER, sandboxed: false, origin: { ...operator, scheduledJobs: ["timer-gone"] } },
        },
        {
          readTarget: () => ({}),
          scheduled: {
            readJob: vi.fn(async () => undefined),
            makerIsOwnAgent: vi.fn(() => true),
            isSessionSandboxed: vi.fn(async () => false),
          },
        },
      ),
    ).toContain("could not be found to say who made it");
    expect(sendRefusalLogs().at(-1)).toBe(
      `evt=harness-send-refused reason=scheduled origin=operator passedOn=false session=${SENDER} target=${HARNESS}`,
    );

    // 6. Agent-use switch off.
    expect(
      await harnessTargetRefusal(
        { cfg, targetSessionKey: HARNESS, sender: { sessionKey: SENDER, sandboxed: false, origin: operator } },
        {
          readTarget: () => ({}),
          agentUse: {
            readFacts: vi.fn(async () => ({
              kind: "fixed" as const,
              accountWords: "Google Antigravity account",
              computer: "Studio",
              allowed: false,
            })),
          },
        },
      ),
    ).toContain("switch is off");
    expect(sendRefusalLogs().at(-1)).toBe(
      `evt=harness-send-refused reason=agent-use origin=operator passedOn=false session=${SENDER} target=${HARNESS}`,
    );
  });

  it("writes no refusal log line when the send is allowed", async () => {
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: HARNESS,
        sender: { sessionKey: SENDER, sandboxed: false, origin: operator },
      }),
    ).toBeUndefined();
    expect(sendRefusalLogs()).toEqual([]);
  });
});

describe("harnessDriverStamp", () => {
  it("stamps driverSessionKey for ACP keys and ordinary-form harness rows, and omits it for native chats", () => {
    const ordinaryHarness = "agent:main:chat:harness-1";
    const ordinaryNative = "agent:main:chat:native-1";
    hosted.acpRows.add(ordinaryHarness);

    expect(harnessDriverStamp(SENDER, HARNESS, cfg)).toEqual({ driverSessionKey: SENDER });
    expect(harnessDriverStamp(SENDER, ordinaryHarness, cfg)).toEqual({ driverSessionKey: SENDER });
    expect(harnessDriverStamp(SENDER, ordinaryNative, cfg)).toEqual({});
  });
});
