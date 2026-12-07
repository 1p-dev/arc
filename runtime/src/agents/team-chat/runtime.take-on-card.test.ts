import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { redactSensitiveText } from "../../logging/redact.js";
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
  reason: "A customer bug on our own code;\nI checked it.",
  target: { agentId: "claude", readOnly: false, machine: undefined as string | undefined },
}));

vi.mock("../harness-permissions/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../harness-permissions/index.js")>();
  return {
    ...actual,
    isHarnessSession: () => true,
    harnessTakeOverAvailable: async () => true,
    harnessTakeOnTarget: () => hoisted.target,
    decideHarnessTakeOver: async (params: { brief: string; quoted?: string }) => ({
      kind: "confirmed" as const,
      origin: { origin: "operator" as const, passedOn: true },
      message:
        `[Taken over by agent:main:main from work that came from outside this installation. Reason: ${hoisted.reason}]\n\n` +
        actual.withQuotedText(params.brief, params.quoted),
      reason: hoisted.reason,
    }),
  };
});

vi.mock("../../acp/harness-steer.js", () => ({ harnessDeliveryOutlook: () => undefined }));

// The names the operator knows the agents by: the card shows these, never the ids.
vi.mock("../agent-name.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-name.js")>()),
  resolveAgentName: (_cfg: unknown, agentId: string) => ({ main: "Mai", claude: "Coder" })[agentId] ?? agentId,
}));

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");
const { clearTakeOnCardsForTest } = await import("../tools/policy/take-on-card.js");

const MAIN = "agent:main:main";
const HARNESS = "agent:claude:subagent:harness-chat";
const BRIEF = "Fix the billing export 500 for long invoices.";

let tempDir = "";
/** Sessions that ended after the card was raised (T-1207: a yes up to 30 minutes later finds them gone). */
const ended = new Set<string>();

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
  ended.clear();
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
  entry: [MAIN, HARNESS].includes(key) && !ended.has(key) ? { sessionId: `s-${key}`, updatedAt: 1 } : undefined,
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
  return {
    asks,
    deliver,
    send,
    run: async (args: Record<string, unknown>) => (await run(args)) as Answer,
    toHarness,
    toAgent,
    answer: (value: boolean | null) => settle(value),
  };
}

describe("a take-on to a harness agent that can change things", () => {
  it("answers at once that it waits for the operator's card, and sends nothing yet", async () => {
    const rt = runtime();

    const answer = await rt.send();

    expect(answer.details).toMatchObject({ status: "pending", error: "take_on_card_pending" });
    expect(String(answer.details?.message)).toContain("needs the operator's own yes on a card");
    expect(rt.asks).toHaveLength(1);
    expect(rt.asks[0].line).toBe(
      "Mai asks to send this work from a contact's direct message to Coder on this installation, which can change " +
        `things there:\n${BRIEF}\nReason: A customer bug on our own code;\\nI checked it.`,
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

  // T-1207 (turn-on cards don't block): the "one card per session" refusal (`take_on_card_waiting`) is gone. A
  // different send gets a card of its own; the same send again points at the card that waits, so one yes sends once.
  it("raises a card of its own for a different take-on from the same session while one waits", async () => {
    const rt = runtime();
    await rt.send();

    const second = await rt.send("Another fix.");

    expect(second.details).toMatchObject({ status: "pending", error: "take_on_card_pending" });
    expect(rt.asks).toHaveLength(2);
  });

  it("points the same send, sent again while its card waits, at that card, and one yes sends it once", async () => {
    const rt = runtime();
    const first = await rt.send();
    const again = await rt.send();

    expect(again.details).toMatchObject({ status: "pending", approvalId: first.details?.approvalId });
    expect(rt.asks).toHaveLength(1);
    rt.answer(true);
    await vi.waitFor(() => expect(rt.toAgent()).toHaveLength(1));
    expect(rt.toHarness()).toHaveLength(1);
  });

  it("on a yes after the harness's session ended, sends nothing and tells the agent", async () => {
    const rt = runtime();
    await rt.send();
    ended.add(HARNESS);

    rt.answer(true);
    await vi.waitFor(() => expect(rt.toAgent()).toHaveLength(1));

    expect(rt.toHarness()).toHaveLength(0);
    expect(rt.toAgent()[0].input.text).toContain("could not be sent");
    expect(rt.toAgent()[0].input.text).toContain("Nothing was sent");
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

    expect(rt.asks[0].line).toContain("to Coder on the computer studio-pc, which can change things there");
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

describe("the take-on card shows every word the harness would get (the Arc lead, 27 Nov 2026 13:55)", () => {
  it("the brief, the quoted outside text, the reason and the headline, whole, as the harness gets them", async () => {
    const rt = runtime();
    const brief = "Fix the export.\nThen run the billing suite, C:\\billing\\run.ps1.";
    const quoted = "Ticket 4411:\tthe export throws a 500.";
    await rt.run({
      action: "send",
      sessionKey: HARNESS,
      message: brief,
      quoted,
      headline: "Billing export fix",
      confirm: "confirm-x",
      reason: "ours",
    });

    const line = rt.asks[0].line;
    expect(line.split("\n")).toEqual([
      "Mai asks to send this work from a contact's direct message to Coder on this installation, which can change things there:",
      "Fix the export.\\nThen run the billing suite, C:\\\\billing\\\\run.ps1.",
      "Quoted from outside: Ticket 4411:\\tthe export throws a 500.",
      "Reason: A customer bug on our own code;\\nI checked it.",
      "Headline: Billing export fix",
    ]);

    rt.answer(true);
    await vi.waitFor(() => expect(rt.toAgent()).toHaveLength(1));
    const sent = rt.toHarness()[0];
    const text = sent.input.kind === "user" ? sent.input.text : "";
    for (const part of [brief, quoted, hoisted.reason]) {
      expect(text).toContain(part);
    }
  });

  it("masks on the card exactly what the delivery masks for the harness, and nothing more", async () => {
    const rt = runtime();
    const secretShaped = `sk-live-${"A".repeat(32)}`; // secret-scan-ok: test fixture
    const brief = `The failing call sends ${secretShaped} and gets a 401.`;
    await rt.run({ action: "send", sessionKey: HARNESS, message: brief, confirm: "confirm-x", reason: "ours" });

    rt.answer(true);
    await vi.waitFor(() => expect(rt.toAgent()).toHaveLength(1));
    const sent = rt.toHarness()[0];
    const text = sent.input.kind === "user" ? sent.input.text : "";
    const delivered = redactSensitiveText(brief);
    // The harness never gets the literal, and the card shows it as the harness gets it.
    expect(text).not.toContain(secretShaped);
    expect(text).toContain(delivered);
    expect(rt.asks[0].line.split("\n")[1]).toBe(delivered);
  });

  it("masks a secret-shaped headline on the card and in the team-chat record alike", async () => {
    const rt = runtime();
    const headline = `Key sk-live-${"B".repeat(32)} fails`; // secret-scan-ok: test fixture
    await rt.run({
      action: "send",
      sessionKey: HARNESS,
      message: "Fix it.",
      headline,
      confirm: "confirm-x",
      reason: "ours",
    });
    expect(rt.asks[0].line.endsWith(`\nHeadline: ${redactSensitiveText(headline)}`)).toBe(true);

    rt.answer(true);
    await vi.waitFor(() => expect(rt.toAgent()).toHaveLength(1));
    const sent = rt.toHarness()[0];
    const record = sent.input.kind === "user" ? sent.input.teamChat?.record : undefined;
    expect(record?.headline).toBe(redactSensitiveText(headline));
    expect(record?.headline).not.toBe(headline);
  });
});
