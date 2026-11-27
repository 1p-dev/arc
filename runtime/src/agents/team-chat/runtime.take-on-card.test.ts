import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import type { TakeOnCardAsk } from "../tools/policy/take-on-card.js";
import { __testing as resolutionTesting } from "../tools/sessions-resolution.js";

/**
 * A harness send taken on from a contact's direct message, to a harness agent that can change things (rule 2 of
 * D-1127; the Arc lead, 27 Nov 2026 13:22): it waits for the operator's yes on a card. The agent is answered at once
 * that it waits, its turn never blocked on the card; on a yes the message goes out as the take-over decided, on a no
 * or no answer nothing is sent, and the agent is told either way. To a read-only harness the agent's own confirm is
 * enough, as before. The take-over's own decision is `take-over.test.ts`'s; here it is stated.
 */

const hoisted = vi.hoisted(() => ({
  target: { agentId: "claude", readOnly: false, machine: undefined as string | undefined },
}));

vi.mock("../harness-permissions/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../harness-permissions/index.js")>();
  return {
    ...actual,
    isHarnessSession: () => true,
    harnessTakeOverOffered: () => true,
    harnessTakeOnTarget: () => hoisted.target,
    decideHarnessTakeOver: async (params: { brief: string }) => ({
      kind: "confirmed" as const,
      origin: { origin: "operator" as const, passedOn: true },
      message: `[Taken over by agent:main:main from work that came from outside this installation. Reason: ours]\n\n${params.brief}`,
    }),
  };
});

vi.mock("../../acp/harness-steer.js", () => ({ harnessDeliveryOutlook: () => undefined }));

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");
const { clearTakeOnCardsForTest } = await import("../tools/policy/take-on-card.js");

const MAIN = "agent:main:main";
const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const BRIEF = "Fix the billing export 500 for long invoices.";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-take-on-card-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
  hoisted.target = { agentId: "claude", readOnly: false, machine: undefined };
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  resolutionTesting.setDepsForTest();
  clearTakeOnCardsForTest();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const config = {
  agents: { list: [{ id: "main" }, { id: "claude" }] },
  tools: { sessions: { visibility: "all" } },
} as PlayerOneConfig;

const loadSessionEntry = (key: string) => ({
  cfg: {},
  storePath: "",
  store: {},
  entry: [MAIN, HARNESS].includes(key) ? { sessionId: `s-${key}`, updatedAt: 1 } : undefined,
  canonicalKey: key,
});

type Answer = { details?: Record<string, unknown> };

/** A runtime whose card the test answers: `answer` settles it with the operator's yes, no, or no answer (null). */
function runtime() {
  const asks: TakeOnCardAsk[] = [];
  let settle: (answer: boolean | null) => void = () => undefined;
  const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const run = createAgentChatRuntime(
    {
      agentSessionKey: MAIN,
      config,
      takeOverTool: "teammate",
      callGateway: vi.fn(async () => {
        throw new Error("no gateway in this test");
      }) as never,
      loadSessionEntry: loadSessionEntry as never,
    },
    {
      deliverSessionInput: deliver,
      arcTeams: { read: () => undefined, write: vi.fn(async () => true), findLead: vi.fn(() => null) },
      takeOnCard: {
        askOperator: (ask) => {
          asks.push(ask);
          return new Promise<boolean | null>((resolve) => {
            settle = resolve;
          });
        },
      },
    },
  );
  const send = async (message = BRIEF) =>
    (await run({ action: "send", sessionKey: HARNESS, message, confirm: "confirm-x", reason: "ours" })) as Answer;
  const toHarness = () => deliver.mock.calls.map(([call]) => call).filter((call) => call.input.kind === "user");
  const toAgent = () =>
    deliver.mock.calls.map(([call]) => call).filter((call) => call.input.kind === "system" && call.sessionKey === MAIN);
  return { asks, deliver, send, toHarness, toAgent, answer: (value: boolean | null) => settle(value) };
}

describe("a take-on to a harness agent that can change things", () => {
  it("answers at once that it waits for the operator's card, and sends nothing yet", async () => {
    const rt = runtime();

    const answer = await rt.send();

    expect(answer.details).toMatchObject({ status: "pending", error: "take_on_card_pending" });
    expect(String(answer.details?.message)).toContain("needs the operator's own yes on a card");
    expect(rt.asks).toHaveLength(1);
    expect(rt.asks[0].line).toBe(
      `main asks to send work from a contact's direct message to claude on this installation, which can change things there: ${BRIEF}`,
    );
    expect(rt.asks[0].turn.sessionKey).toBe(MAIN);
    expect(rt.toHarness()).toHaveLength(0);
  });

  it("on the operator's yes, sends the message as the take-over decided and tells the agent", async () => {
    const rt = runtime();
    await rt.send();

    rt.answer(true);
    await vi.waitFor(() => expect(rt.toAgent()).toHaveLength(1));

    expect(rt.toHarness()).toHaveLength(1);
    const sent = rt.toHarness()[0];
    expect(sent.sessionKey).toBe(HARNESS);
    expect(sent.input.kind === "user" && sent.input.text).toContain(BRIEF);
    expect(sent.input.kind === "user" && sent.input.inputProvenance?.origin).toBe("operator");
    const told = rt.toAgent()[0].input;
    expect(told).toMatchObject({ type: "exec-approval", data: { source: "take-on", event: "completed" } });
    expect(told.text).toContain("was sent as your own work");
  });

  it("on a no, or no answer in time, sends nothing and tells the agent", async () => {
    for (const [given, event, words] of [
      [false, "denied", "The operator said no"],
      [null, "expired", "Nobody answered the card in time"],
    ] as const) {
      const rt = runtime();
      await rt.send();

      rt.answer(given);
      await vi.waitFor(() => expect(rt.toAgent()).toHaveLength(1));

      expect(rt.toHarness()).toHaveLength(0);
      expect(rt.toAgent()[0].input).toMatchObject({ type: "exec-approval", data: { event } });
      expect(rt.toAgent()[0].input.text).toContain(words);
      expect(rt.toAgent()[0].input.text).toContain("Nothing was sent");
      clearTakeOnCardsForTest();
    }
  });

  it("refuses a second take-on from the same session while its card waits", async () => {
    const rt = runtime();
    await rt.send();

    const second = await rt.send("Another fix.");

    expect(second.details).toMatchObject({ status: "forbidden", error: "take_on_card_waiting" });
    expect(rt.asks).toHaveLength(1);
    rt.answer(false);
    await vi.waitFor(() => expect(rt.toAgent()).toHaveLength(1));
  });

  it("goes to the card for a harness whose reach the records do not show", async () => {
    hoisted.target = { agentId: undefined as unknown as string, readOnly: false, machine: undefined };
    const rt = runtime();

    expect((await rt.send()).details).toMatchObject({ status: "pending" });
    expect(rt.asks).toHaveLength(1);
  });

  it("names the computer a harness on a paired computer runs on", async () => {
    hoisted.target = { agentId: "claude", readOnly: false, machine: "studio-pc" };
    const rt = runtime();
    await rt.send();

    expect(rt.asks[0].line).toContain("to claude on the computer studio-pc, which can change things there");
  });
});

describe("a take-on to a read-only harness agent", () => {
  it("goes ahead on the agent's own confirm, with no card", async () => {
    hoisted.target = { agentId: "claude", readOnly: true, machine: undefined };
    const rt = runtime();

    const answer = await rt.send();

    expect(answer.details).toMatchObject({ status: "accepted" });
    expect(rt.asks).toHaveLength(0);
    expect(rt.toHarness()).toHaveLength(1);
  });
});
