import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { MsgContext } from "../templating.js";
import { handleAbortTrigger, handleStopCommand } from "./commands-session-abort.js";
import { buildCommandTestParams } from "./commands.test-harness.js";

// T-9d01c3c8537d: /stop and the abort words cancel a coding harness's running turn, so on a harness's session they meet
// #207's gate (`commands-acp/gate.ts`), as every /acp session action does. Any other session keeps its old rule.

const mocks = vi.hoisted(() => ({
  abortEmbeddedPiRun: vi.fn((_sessionId: string) => true),
  clearCommandLane: vi.fn((_lane: string) => 0),
}));

vi.mock("../../agents/pi-embedded.js", () => ({
  abortEmbeddedPiRun: mocks.abortEmbeddedPiRun,
  resolveEmbeddedSessionLane: (key: string) => `session:${key.trim() || "main"}`,
}));
vi.mock("../../process/command-queue.js", () => ({ clearCommandLane: mocks.clearCommandLane }));
vi.mock("../../agents/subagent-registry.js", () => ({
  listSubagentRunsForController: () => [],
  markSubagentRunTerminated: () => 0,
}));
// Nothing recorded of where a harness's session started, so the target half reads the stopping turn's own origin.
vi.mock("../../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sessions/session-origin.js")>();
  return { ...actual, readSessionOrigin: () => undefined, readSessionScheduledJobs: () => ({}) };
});

const cfg = { commands: { text: true } } as PlayerOneConfig;
const HARNESS_KEY = "agent:claude:acp:stop-gate";
const ORDINARY_KEY = "agent:main:telegram:direct:123";

type Sender = { channel: string; scopes?: string[] };
const TELEGRAM_CONTACT: Sender = { channel: "telegram" };
const WRITE_ONLY_DASHBOARD: Sender = { channel: INTERNAL_MESSAGE_CHANNEL, scopes: ["operator.write"] };
const OPERATOR_DASHBOARD: Sender = { channel: INTERNAL_MESSAGE_CHANNEL, scopes: ["operator.admin"] };

function stopParams(body: string, sessionKey: string, sender: Sender) {
  const overrides: Partial<MsgContext> = {
    Provider: sender.channel,
    Surface: sender.channel,
    OriginatingChannel: sender.channel,
    ...(sender.scopes ? { GatewayClientScopes: sender.scopes } : {}),
  };
  const params = buildCommandTestParams(body, cfg, overrides);
  const entry: SessionEntry = { sessionId: `session-of-${sessionKey}`, updatedAt: Date.now() };
  params.sessionKey = sessionKey;
  params.sessionEntry = entry;
  params.sessionStore = { [sessionKey]: entry };
  return { params, entry };
}

afterEach(() => {
  mocks.abortEmbeddedPiRun.mockClear();
  mocks.clearCommandLane.mockClear();
});

describe.each([
  ["/stop", handleStopCommand],
  ["stop", handleAbortTrigger],
] as const)("%s on a coding harness's turn", (body, handler) => {
  it.each([
    ["an allowlisted Telegram contact", TELEGRAM_CONTACT],
    ["a write-only dashboard client", WRITE_ONLY_DASHBOARD],
  ] as const)("is refused from %s, and the harness keeps running", async (_label, sender) => {
    const { params, entry } = stopParams(body, HARNESS_KEY, sender);
    expect(params.command.isAuthorizedSender).toBe(true);

    const result = await handler(params, true);

    expect(result?.shouldContinue).toBe(false);
    expect(result?.reply?.text).toMatch(/^To stop a coding harness's turn, open its chat on the dashboard/);
    expect(result?.reply?.text).toContain("operator.admin");
    expect(mocks.abortEmbeddedPiRun).not.toHaveBeenCalled();
    expect(mocks.clearCommandLane).not.toHaveBeenCalled();
    expect(entry.abortedLastRun).toBeUndefined();
  });

  it("stops it for the operator on the dashboard", async () => {
    const { params, entry } = stopParams(body, HARNESS_KEY, OPERATOR_DASHBOARD);

    const result = await handler(params, true);

    expect(result?.reply?.text).not.toMatch(/coding harness/);
    expect(mocks.abortEmbeddedPiRun).toHaveBeenCalledWith(entry.sessionId);
    expect(entry.abortedLastRun).toBe(true);
  });

  it("still stops an ordinary agent's turn for an allowed Telegram sender", async () => {
    const { params, entry } = stopParams(body, ORDINARY_KEY, TELEGRAM_CONTACT);

    const result = await handler(params, true);

    expect(result?.reply?.text).not.toMatch(/coding harness/);
    expect(mocks.abortEmbeddedPiRun).toHaveBeenCalledWith(entry.sessionId);
    expect(entry.abortedLastRun).toBe(true);
  });
});
