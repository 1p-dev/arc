/**
 * The take-on card that does not hold the asking turn (T-1207, Frank 7 Dec 2026 15:26, "Yes, don't block"): the tool
 * gets the card's id at once, the work runs on the operator's answer, and the asking chat is told. Shape settled in
 * arc-arc `plans/turn-on-cards-dont-block/02-shape.md`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { PERMISSION_APPROVAL_WINDOW_MS } from "../../../canon/exec-permission-modes.js";
import {
  clearTakeOnCardsForTest,
  raiseTakeOnCardPending,
  TAKE_ON_CARD_PENDING_LIMIT,
  TAKE_ON_CARD_WINDOW_MS,
  type TakeOnCardAnswerNote,
  type TakeOnCardPendingDeps,
} from "./take-on-card.js";

const turn = { sessionKey: "agent:main:main", agentId: "main" };

afterEach(() => {
  clearTakeOnCardsForTest();
});

/** A card the test answers by hand, and every note the chat got, woken or recorded. */
function rig(options: { outside?: boolean } = {}) {
  const answers = new Map<string, (yes: boolean | null) => void>();
  const asked: string[] = [];
  const woken: Array<{ sessionKey: string; idempotencyKey: string; text: string; event: unknown; rollupKey: unknown }> =
    [];
  const recorded: Array<{ sessionKey: string; text: string; event: unknown }> = [];
  const deps: TakeOnCardPendingDeps = {
    askOperator: (ask) => {
      asked.push(ask.id);
      return new Promise<boolean | null>((resolve) => answers.set(ask.id, resolve));
    },
    chatIsOutside: () => options.outside === true,
    deliverNote: async (params) => {
      woken.push({
        sessionKey: params.sessionKey,
        idempotencyKey: params.idempotencyKey,
        text: params.input.text,
        event: params.input.data?.event,
        rollupKey: params.input.rollupKey,
      });
      expect(params.steerMode).toBe("defer");
      expect(params.delivery).toEqual({ deliver: false });
    },
    recordNote: async (params) => {
      recorded.push({ sessionKey: params.sessionKey, text: params.text, event: params.data?.event });
    },
  };
  const answer = async (id: string, yes: boolean | null) => {
    answers.get(id)?.(yes);
    await vi.waitFor(() => expect(woken.length + recorded.length).toBeGreaterThan(0));
  };
  return { deps, asked, woken, recorded, answer };
}

const said = (event: "completed" | "denied" | "expired", text: string): TakeOnCardAnswerNote => ({ event, text });

describe("a take-on card that does not hold the turn", () => {
  it("answers at once with the card's id, and runs the work only on the operator's yes", async () => {
    const r = rig();
    const onAnswer = vi.fn(async () => said("completed", "The operator turned it on."));
    const raised = raiseTakeOnCardPending({ line: "Turn on X?", turn, agentId: "main" }, onAnswer, r.deps);
    expect(raised).toEqual({ ok: true, approvalId: expect.any(String), alreadyAsked: false });
    if (!raised.ok) {
      return;
    }
    expect(onAnswer).not.toHaveBeenCalled();

    await r.answer(raised.approvalId, true);
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith("yes");
    expect(r.woken).toEqual([
      {
        sessionKey: "agent:main:main",
        idempotencyKey: `take-on-card:${raised.approvalId}`,
        text: "The operator turned it on.",
        event: "completed",
        rollupKey: `exec-approval:${raised.approvalId}`,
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
      const raised = raiseTakeOnCardPending({ line: "Turn on X?", turn }, onAnswer, r.deps);
      if (!raised.ok) {
        throw new Error("not raised");
      }
      await r.answer(raised.approvalId, given);
      expect(onAnswer).toHaveBeenCalledWith(expected);
      clearTakeOnCardsForTest();
    }

    const r = rig();
    const onAnswer = vi.fn(async () => said("denied", "Nothing was changed."));
    const raised = raiseTakeOnCardPending({ line: "Turn on X?", turn }, onAnswer, {
      ...r.deps,
      askOperator: async () => {
        throw new Error("gateway down");
      },
    });
    expect(raised.ok).toBe(true);
    await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledWith("no"));
  });

  it("raises several cards from one chat at once, with no busy refusal", () => {
    const r = rig();
    const first = raiseTakeOnCardPending({ line: "Turn on X?", turn }, async () => said("completed", "x"), r.deps);
    const second = raiseTakeOnCardPending({ line: "Turn on Y?", turn }, async () => said("completed", "y"), r.deps);
    expect(first.ok && second.ok).toBe(true);
    expect(r.asked).toHaveLength(2);
    expect(new Set(r.asked).size).toBe(2);
  });

  it("gives an identical ask that is still waiting the same card, and raises no second one", () => {
    const r = rig();
    const ask = { line: "Turn on X?", turn, dedupeKey: "account-use:p1:arc" };
    const first = raiseTakeOnCardPending(ask, async () => said("completed", "x"), r.deps);
    const again = raiseTakeOnCardPending(ask, async () => said("completed", "x"), r.deps);
    expect(first.ok && again.ok).toBe(true);
    if (first.ok && again.ok) {
      expect(again).toEqual({ ok: true, approvalId: first.approvalId, alreadyAsked: true });
    }
    expect(r.asked).toHaveLength(1);
  });

  it(`refuses a card past ${TAKE_ON_CARD_PENDING_LIMIT} waiting from one chat, and raises nothing`, () => {
    const r = rig();
    for (let i = 0; i < TAKE_ON_CARD_PENDING_LIMIT; i += 1) {
      expect(raiseTakeOnCardPending({ line: `Ask ${i}?`, turn }, async () => said("completed", ""), r.deps).ok).toBe(
        true,
      );
    }
    const over = raiseTakeOnCardPending({ line: "One more?", turn }, async () => said("completed", ""), r.deps);
    expect(over).toEqual({ ok: false, error: "too_many_waiting", message: expect.any(String) });
    expect(r.asked).toHaveLength(TAKE_ON_CARD_PENDING_LIMIT);
    // Another chat is not held up.
    expect(
      raiseTakeOnCardPending(
        { line: "Elsewhere?", turn: { sessionKey: "agent:main:other" } },
        async () => said("completed", ""),
        r.deps,
      ).ok,
    ).toBe(true);
  });

  it("runs the work once however often the answer arrives", async () => {
    const r = rig();
    const onAnswer = vi.fn(async () => said("completed", "done"));
    const raised = raiseTakeOnCardPending({ line: "Turn on X?", turn }, onAnswer, r.deps);
    if (!raised.ok) {
      throw new Error("not raised");
    }
    await r.answer(raised.approvalId, true);
    await r.answer(raised.approvalId, true);
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(r.woken).toHaveLength(1);
  });

  it("records the note without waking a turn in a chat whose last turn came from outside", async () => {
    const r = rig({ outside: true });
    const raised = raiseTakeOnCardPending(
      { line: "Change the browser?", turn },
      async () => said("completed", "Send the same call again."),
      r.deps,
    );
    if (!raised.ok) {
      throw new Error("not raised");
    }
    await r.answer(raised.approvalId, true);
    expect(r.woken).toEqual([]);
    expect(r.recorded).toEqual([
      { sessionKey: "agent:main:main", text: "Send the same call again.", event: "completed" },
    ]);
  });

  it("raises nothing for a turn with no session", () => {
    const r = rig();
    const raised = raiseTakeOnCardPending({ line: "x", turn: {} }, async () => said("completed", ""), r.deps);
    expect(raised).toEqual({ ok: false, error: "no_session", message: expect.any(String) });
    expect(r.asked).toEqual([]);
  });

  it("keeps the card open as long as a permission request, since nothing waits on it", () => {
    expect(TAKE_ON_CARD_WINDOW_MS).toBe(PERMISSION_APPROVAL_WINDOW_MS);
  });
});
