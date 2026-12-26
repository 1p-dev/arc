/**
 * The pending take-on card on the real exec card's answer (T-1207): the decision words the gateway gives map to yes,
 * no and no answer in time, and the card is raised as the blocking take-on card is (Always off, open, the same
 * window; Mai's simple cut, 21:33).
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

const { clearTakeOnCardsForTest, raiseTakeOnApprovalCard, raiseTakeOnCardPending } = await import("./take-on-card.js");
const { DEFAULT_APPROVAL_TIMEOUT_MS } = await import("../../bash-tools.exec-runtime.js");

afterEach(() => {
  clearTakeOnCardsForTest();
  gateway.requests = [];
});

const notes = {
  deliverNote: async () => undefined,
  recordNote: async () => undefined,
  askingOrigin: () => ({ origin: "operator" as const, passedOn: false }),
};

async function answerFor(decision: string | null, extra: { operatorOnly?: boolean } = {}): Promise<string> {
  gateway.decision = decision;
  let seen = "";
  void raiseTakeOnCardPending(
    { line: "Turn on X?", turn: { sessionKey: "agent:main:main", agentId: "main" }, agentId: "main", ...extra },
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

  it("raises it as the take-on card: Always off, open, for today's window", async () => {
    await answerFor("deny");
    expect(gateway.requests[0]).toMatchObject({
      alwaysAllowPersists: false,
      openCommand: true,
      timeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
      sessionKey: "agent:main:main",
    });
    expect(gateway.requests[0]).not.toHaveProperty("operatorOnly");
  });

  it("forwards operatorOnly when the caller marks a card as operator-only", async () => {
    await answerFor("deny", { operatorOnly: true });
    expect(gateway.requests[0]).toMatchObject({ openCommand: true, operatorOnly: true });

    gateway.requests = [];
    gateway.decision = "allow-once";
    const answer = await raiseTakeOnApprovalCard({
      line: "Turn on X?",
      turn: { sessionKey: "agent:main:main", agentId: "main" },
      agentId: "main",
      operatorOnly: true,
    });
    expect(answer).toBe("yes");
    expect(gateway.requests[0]).toMatchObject({ openCommand: true, operatorOnly: true });
  });
});
