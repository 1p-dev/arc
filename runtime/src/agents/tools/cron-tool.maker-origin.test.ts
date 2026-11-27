/**
 * A scheduled job records the origin of the turn that made it, and nothing else makes it inside (round 2 of PR #208,
 * item 15; T-inside-rule).
 *
 * - `cron_tool` add stamps the job with the setting turn's origin, whatever the job names, and the operator's only
 *   from a turn positively inside (`turnIsInside`): a door-only or unreadable operator turn records none.
 * - A job that records no maker and no creator is outside when it runs: the origin a chat gives the work it created
 *   (`creatorOriginOfSessionRow`) is only what its row recorded, never its owner authority alone, so an older job
 *   named on Frank's chat with nothing recorded runs as `cron`.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { cronJobOrigin } from "../../cron/origin-migration.js";
import type { CronJob } from "../../cron/types.js";
import { type TurnOrigin, turnIsInside } from "../../sessions/message-origin.js";
import { creatorOriginOfSessionRow } from "../../sessions/session-origin.js";

const { callGatewayMock } = vi.hoisted(() => ({ callGatewayMock: vi.fn() }));
vi.mock("../../gateway/call.js", () => ({ callGateway: (opts: unknown) => callGatewayMock(opts) }));
vi.mock("../agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-scope.js")>()),
  resolveSessionAgentId: () => "agent-123",
}));

const { createCronTool: createRealCronTool } = await import("./cron-tool.js");

function createCronTool(options?: Parameters<typeof createRealCronTool>[0]) {
  return createRealCronTool(options, {
    callGatewayTool: async (method, gatewayOptions, params) =>
      await callGatewayMock({ method, ...gatewayOptions, params }),
  });
}

const timerJob = () => ({
  name: "lane-starter",
  schedule: { at: new Date(123).toISOString() },
  sessionTarget: "session:agent:main:main",
  payload: {
    kind: "sessionInput",
    systemMessage: "start the lanes",
    uiMessage: "Starting",
    maxRuns: 1,
    origin: "operator",
  },
});

async function stampedOrigin(origin: TurnOrigin): Promise<unknown> {
  callGatewayMock.mockClear();
  const tool = createCronTool({
    agentSessionKey: "agent:main:main",
    operatorDeviceTurn: { sessionKey: "agent:main:main", origin },
  });
  await tool.execute("call-add", { action: "add", job: timerJob() });
  const call = callGatewayMock.mock.calls[0]?.[0] as { params?: { payload?: { origin?: unknown } } } | undefined;
  return call?.params?.payload?.origin;
}

beforeEach(() => {
  callGatewayMock.mockReset();
  callGatewayMock.mockResolvedValue({ ok: true });
});

describe("cron_tool records the making turn's origin on the job", () => {
  it("the operator's own turn, and an inside agent's: operator", async () => {
    expect(await stampedOrigin({ origin: "operator", passedOn: false })).toBe("operator");
    expect(await stampedOrigin({ origin: "operator", passedOn: true })).toBe("operator");
  });

  it("an outside turn: its own origin, never what the job names", async () => {
    expect(await stampedOrigin({ origin: "contact", passedOn: true })).toBe("contact");
    expect(await stampedOrigin({ origin: "api", passedOn: false })).toBe("api");
  });

  it("a door-only or unreadable operator turn, and one with no origin: none", async () => {
    expect(await stampedOrigin({ origin: "operator", passedOn: false, doorDefault: true })).toBeUndefined();
    expect(await stampedOrigin({ origin: "operator", passedOn: false, unreadable: true })).toBeUndefined();
    expect(await stampedOrigin({ passedOn: true })).toBeUndefined();
  });
});

describe("a job that records no maker is outside when it runs", () => {
  const olderJob = {
    sessionTarget: "session:agent:main:main",
    payload: { kind: "sessionInput" },
  } as unknown as CronJob;
  // The run's origin when the job and its creator show none (`cron/isolated-agent/run.ts`, `?? "cron"`).
  const runOrigin = (answer: ReturnType<typeof cronJobOrigin>) =>
    (answer.decided ? answer.origin : undefined) ?? "cron";

  it("a chat with owner authority and nothing recorded gives it no origin", () => {
    const answer = cronJobOrigin(olderJob, {
      sourceOrigin: (key) => creatorOriginOfSessionRow(key, { sessionId: "s", ownerAuthority: true }),
    });
    expect(answer).toEqual({ decided: true });
    expect(turnIsInside({ origin: runOrigin(answer), passedOn: false })).toBe(false);
  });

  // Item 33: a job's maker is only what was recorded. A row's earlier turn, even the operator's, is not.
  it("an older job on a chat whose row records only an earlier operator turn is outside", () => {
    const answer = cronJobOrigin(olderJob, {
      sourceOrigin: (key) =>
        creatorOriginOfSessionRow(key, {
          sessionId: "s",
          lastTurn: { sessionId: "s", turn: { inputProvenance: { kind: "external_user", origin: "operator" } } },
        }),
    });
    expect(turnIsInside({ origin: runOrigin(answer), passedOn: false })).toBe(false);
  });

  it("control: a chat whose row records the operator's origin gives it the operator's", () => {
    const answer = cronJobOrigin(olderJob, {
      sourceOrigin: (key) => creatorOriginOfSessionRow(key, { sessionId: "s", messageOrigin: "operator" }),
    });
    expect(turnIsInside({ origin: runOrigin(answer), passedOn: false })).toBe(true);
  });
});
