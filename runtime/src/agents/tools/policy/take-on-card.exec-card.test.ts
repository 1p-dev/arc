/**
 * The pending take-on card on the real exec card's answer (T-1207): the decision words the gateway gives map to yes,
 * no and no answer in time, and the card is raised as a take-on card (owner-only, Always off, open, 30 minutes).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const gateway = vi.hoisted(() => ({
  requests: [] as Array<Record<string, unknown>>,
  decision: null as string | null,
}));
vi.mock("../../bash-tools.exec-approval-request.js", () => ({
  requestExecApprovalDecision: async (params: Record<string, unknown>) => {
    gateway.requests.push(params);
    return gateway.decision;
  },
}));

const { clearTakeOnCardsForTest, raiseTakeOnCardPending, TAKE_ON_CARD_WINDOW_MS } = await import("./take-on-card.js");

afterEach(() => {
  clearTakeOnCardsForTest();
  gateway.requests = [];
});

const notes = {
  deliverNote: async () => undefined,
  recordNote: async () => undefined,
  chatIsOutside: () => false,
  waiting: { keep: async () => undefined, markAnswered: async () => undefined, forget: async () => undefined },
};

async function answerFor(decision: string | null): Promise<string> {
  gateway.decision = decision;
  let seen = "";
  void raiseTakeOnCardPending(
    { line: "Turn on X?", turn: { sessionKey: "agent:main:main", agentId: "main" }, agentId: "main" },
    async (answer) => {
      seen = answer;
      return { event: "completed", text: "" };
    },
    notes as never,
  );
  await vi.waitFor(() => expect(seen).not.toBe(""));
  return seen;
}

describe("a pending take-on card on the exec card", () => {
  it.each([
    ["allow-once", "yes"],
    ["deny", "no"],
    [null, "expired"],
  ] as const)("reads %s as %s", async (decision, answer) => {
    expect(await answerFor(decision)).toBe(answer);
  });

  it("raises it as a take-on card: Always off, open, owner-only, for the card's window", async () => {
    await answerFor("deny");
    expect(gateway.requests[0]).toMatchObject({
      alwaysAllowPersists: false,
      openCommand: true,
      takeOn: true,
      timeoutMs: TAKE_ON_CARD_WINDOW_MS,
      sessionKey: "agent:main:main",
    });
  });
});
