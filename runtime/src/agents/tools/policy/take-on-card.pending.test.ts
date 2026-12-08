/**
 * The take-on card that does not hold the asking turn (T-1207, Frank 7 Dec 2026 15:26, "Yes, don't block"; Mai's
 * simple cut, 21:33): the tool gets the card's id at once, the work runs on the operator's answer, and the asking chat
 * is told with a turn that replies to no channel, under the asking turn's origin.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearTakeOnCardsForTest,
  raiseTakeOnCardPending,
  TAKE_ON_CARD_BUSY,
  takeOnCardNoteInput,
  type TakeOnCardAnswerNote,
  type TakeOnCardPendingDeps,
} from "./take-on-card.js";

/** The operator's own chat, asking from an operator turn. */
const turn = {
  sessionKey: "agent:main:main",
  agentId: "main",
  origin: { origin: "operator" as const, passedOn: false },
};

afterEach(() => {
  clearTakeOnCardsForTest();
});

/** A card the test answers by hand, and every note the chat got, woken or recorded. */
function rig() {
  const answers = new Map<string, (yes: boolean | null) => void>();
  const asked: string[] = [];
  const steps: string[] = [];
  const woken: Array<{ sessionKey: string; idempotencyKey: string; input: Record<string, unknown> }> = [];
  const recorded: Array<{ sessionKey: string; text: string; event: unknown }> = [];
  const deps: TakeOnCardPendingDeps = {
    askOperator: (ask) => {
      asked.push(ask.id);
      return new Promise<boolean | null>((resolve) => answers.set(ask.id, resolve));
    },
    deliverNote: async (params) => {
      steps.push("note");
      expect(params.steerMode).toBe("defer");
      expect(params.delivery).toEqual({ deliver: false });
      woken.push({
        sessionKey: params.sessionKey,
        idempotencyKey: params.idempotencyKey,
        input: params.input as unknown as Record<string, unknown>,
      });
    },
    recordNote: async (params) => {
      steps.push("note");
      recorded.push({ sessionKey: params.sessionKey, text: params.text, event: params.data?.event });
    },
  };
  const answer = async (id: string, yes: boolean | null) => {
    answers.get(id)?.(yes);
    await vi.waitFor(() => expect(woken.length + recorded.length).toBeGreaterThan(0));
  };
  return { deps, asked, steps, woken, recorded, answer, answers };
}

const said = (event: TakeOnCardAnswerNote["event"], text: string): TakeOnCardAnswerNote => ({ event, text });

describe("a take-on card that does not hold the turn", () => {
  it("answers at once with the card's id, and runs the work only on the operator's yes, then tells the chat", async () => {
    const r = rig();
    const onAnswer = vi.fn(async () => {
      r.steps.push("work");
      return said("completed", "The operator turned it on.");
    });
    const raised = await raiseTakeOnCardPending({ line: "Turn on X?", turn, agentId: "main" }, onAnswer, r.deps);
    expect(raised).toEqual({ ok: true, approvalId: expect.any(String) });
    if (!raised.ok) {
      return;
    }
    expect(onAnswer).not.toHaveBeenCalled();
    expect(r.woken).toEqual([]);

    await r.answer(raised.approvalId, true);
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith("yes");
    expect(r.steps).toEqual(["work", "note"]);
    expect(r.woken).toEqual([
      {
        sessionKey: "agent:main:main",
        idempotencyKey: `take-on-card:${raised.approvalId}`,
        input: expect.objectContaining({
          kind: "system",
          type: "exec-approval",
          text: "The operator turned it on.",
          rollupKey: `exec-approval:${raised.approvalId}`,
          data: expect.objectContaining({ source: "take-on", event: "completed", approvalId: raised.approvalId }),
        }),
      },
    ]);
  });

  it("passes a no, no answer in time, and a card that could not be raised to the work as no or expired", async () => {
    for (const [given, expected] of [
      [false, "no"],
      [null, "expired"],
    ] as const) {
      const r = rig();
      const onAnswer = vi.fn(async () => said(expected === "no" ? "denied" : "expired", "Nothing was changed."));
      const raised = await raiseTakeOnCardPending({ line: "Turn on X?", turn }, onAnswer, r.deps);
      if (!raised.ok) {
        throw new Error("not raised");
      }
      await r.answer(raised.approvalId, given);
      expect(onAnswer).toHaveBeenCalledWith(expected);
      clearTakeOnCardsForTest();
    }

    const r = rig();
    const onAnswer = vi.fn(async () => said("denied", "Nothing was changed."));
    const raised = await raiseTakeOnCardPending({ line: "Turn on X?", turn }, onAnswer, {
      ...r.deps,
      askOperator: async () => {
        throw new Error("gateway down");
      },
    });
    expect(raised.ok).toBe(true);
    await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledWith("no"));
  });

  it("keeps one card per chat: a second ask while one waits is refused, another chat is not held up", async () => {
    const r = rig();
    const first = await raiseTakeOnCardPending(
      { line: "Turn on X?", turn },
      async () => said("completed", "x"),
      r.deps,
    );
    const second = await raiseTakeOnCardPending(
      { line: "Turn on Y?", turn },
      async () => said("completed", "y"),
      r.deps,
    );
    expect(second).toEqual({ ok: false, error: "busy", message: TAKE_ON_CARD_BUSY });
    expect(r.asked).toHaveLength(1);

    const elsewhere = await raiseTakeOnCardPending(
      { line: "Elsewhere?", turn: { ...turn, sessionKey: "agent:main:other" } },
      async () => said("completed", ""),
      r.deps,
    );
    expect(elsewhere.ok).toBe(true);

    // Once answered, the chat may ask again.
    if (!first.ok) {
      throw new Error("not raised");
    }
    await r.answer(first.approvalId, false);
    const later = await raiseTakeOnCardPending(
      { line: "Turn on Y?", turn },
      async () => said("completed", "y"),
      r.deps,
    );
    expect(later.ok).toBe(true);
  });

  it("stamps the note with the asking turn's origin and jobs, caught at the ask, never the operator's from the yes", async () => {
    const r = rig();
    // A lead working a contact's ticket, in a turn a scheduled job started.
    const ticketTurn = {
      sessionKey: "agent:arc-manager:subagent:a2a-lead",
      agentId: "arc-manager",
      origin: { origin: "direct" as const, passedOn: true, scheduledJobs: ["job-1"] },
    };
    const askingOrigin = vi.fn(() => ({ origin: "operator" as const, passedOn: false }));
    const raised = await raiseTakeOnCardPending(
      { line: "Turn on X?", turn: ticketTurn },
      async () => said("completed", "Turned on."),
      { ...r.deps, askingOrigin },
    );
    if (!raised.ok) {
      throw new Error("not raised");
    }
    // The turn's own origin wins; nothing is read later, when the operator has answered.
    await r.answer(raised.approvalId, true);
    expect(askingOrigin).not.toHaveBeenCalled();
    expect(r.woken[0]?.input).toMatchObject({ kind: "system", origin: "direct", scheduledJobs: ["job-1"] });
  });

  it("reads the asking origin once, at the ask, when the turn does not carry it", async () => {
    const r = rig();
    let now: "direct" | "operator" = "direct";
    const askingOrigin = vi.fn(() => ({ origin: now, passedOn: true }));
    const raised = await raiseTakeOnCardPending(
      { line: "Turn on X?", turn: { sessionKey: "agent:main:main", agentId: "main", runId: "run-1" } },
      async () => said("completed", "x"),
      { ...r.deps, askingOrigin },
    );
    if (!raised.ok) {
      throw new Error("not raised");
    }
    // The operator writes in that chat before answering.
    now = "operator";
    await r.answer(raised.approvalId, true);
    expect(askingOrigin).toHaveBeenCalledTimes(1);
    expect(r.woken[0]?.input.origin).toBe("direct");
  });

  it("records the note, and wakes nothing, when the asking turn's origin could not be read", async () => {
    for (const unknown of [() => undefined, () => ({ passedOn: true })]) {
      const r = rig();
      const raised = await raiseTakeOnCardPending(
        { line: "Turn on X?", turn: { sessionKey: "agent:main:main", agentId: "main" } },
        async () => said("completed", "x"),
        { ...r.deps, askingOrigin: unknown },
      );
      if (!raised.ok) {
        throw new Error("not raised");
      }
      await r.answer(raised.approvalId, true);
      expect(r.woken).toEqual([]);
      expect(r.recorded).toEqual([{ sessionKey: "agent:main:main", text: "x", event: "completed" }]);
      clearTakeOnCardsForTest();
    }
  });

  it.each([
    ["unreadable", { unreadable: true as const }],
    ["door default", { doorDefault: true as const }],
    ["session refused", { sessionRefused: true as const }],
    ["unverified", { unverifiedReason: "turn-start-mismatch" as const }],
  ])(
    "never passes on an operator origin the inside rule refused (%s): the note is recorded, no turn is woken",
    async (_name, mark) => {
      const r = rig();
      const raised = await raiseTakeOnCardPending(
        { line: "Turn on X?", turn: { ...turn, origin: { origin: "operator", passedOn: false, ...mark } } },
        async () => said("completed", "x"),
        r.deps,
      );
      if (!raised.ok) {
        throw new Error("not raised");
      }
      await r.answer(raised.approvalId, true);
      expect(r.woken).toEqual([]);
      expect(r.recorded).toEqual([{ sessionKey: "agent:main:main", text: "x", event: "completed" }]);
      expect(
        takeOnCardNoteInput({
          approvalId: "a",
          line: "x",
          event: "completed",
          text: "x",
          origin: { origin: "operator", passedOn: false, ...mark },
        }).origin,
      ).toBeUndefined();
    },
  );

  it("still tells the chat when the work throws, without saying it was done", async () => {
    const r = rig();
    const raised = await raiseTakeOnCardPending(
      { line: "Turn on X?", turn },
      async () => {
        throw new Error("store locked");
      },
      r.deps,
    );
    if (!raised.ok) {
      throw new Error("not raised");
    }
    await r.answer(raised.approvalId, true);
    expect(r.woken[0]?.input.text).toMatch(/failed/);
    expect(r.woken[0]?.input.data).toMatchObject({ event: "denied" });
  });

  it("raises nothing for a turn with no session", async () => {
    const r = rig();
    const raised = await raiseTakeOnCardPending({ line: "x", turn: {} }, async () => said("completed", ""), r.deps);
    expect(raised).toEqual({ ok: false, error: "no_session", message: expect.any(String) });
    expect(r.asked).toEqual([]);
  });
});
