/**
 * The take-on card that does not hold the asking turn (T-1207, Frank 7 Dec 2026 15:26, "Yes, don't block"): the tool
 * gets the card's id at once, the work runs on the operator's answer, and the asking chat is told. Shape settled in
 * arc-arc `plans/turn-on-cards-dont-block/02-shape.md`, with the paired review's gaps (uia-card-pending-review).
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

/** A card the test answers by hand, every note the chat got (woken or recorded), and the restart file's steps. */
function rig(options: { outside?: () => boolean; keepFails?: boolean } = {}) {
  const answers = new Map<string, (yes: boolean | null) => void>();
  const asked: string[] = [];
  const steps: string[] = [];
  const woken: Array<{ sessionKey: string; idempotencyKey: string; text: string; event: unknown; rollupKey: unknown }> =
    [];
  const recorded: Array<{ sessionKey: string; text: string; event: unknown }> = [];
  const deps: TakeOnCardPendingDeps = {
    askOperator: (ask) => {
      asked.push(ask.id);
      return new Promise<boolean | null>((resolve) => answers.set(ask.id, resolve));
    },
    chatIsOutside: () => options.outside?.() === true,
    deliverNote: async (params) => {
      steps.push("note");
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
      steps.push("note");
      recorded.push({ sessionKey: params.sessionKey, text: params.text, event: params.data?.event });
    },
    waiting: {
      keep: async (card) => {
        if (options.keepFails) {
          throw new Error("disk full");
        }
        steps.push(`keep:${card.id}`);
      },
      markAnswered: async (id) => void steps.push(`answered:${id}`),
      forget: async (id) => void steps.push(`forget:${id}`),
    },
  };
  const answer = async (id: string, yes: boolean | null) => {
    answers.get(id)?.(yes);
    await vi.waitFor(() => expect(woken.length + recorded.length).toBeGreaterThan(0));
  };
  return { deps, asked, steps, woken, recorded, answer, answers };
}

const said = (event: "completed" | "denied" | "expired", text: string): TakeOnCardAnswerNote => ({ event, text });

describe("a take-on card that does not hold the turn", () => {
  it("answers at once with the card's id, and runs the work only on the operator's yes", async () => {
    const r = rig();
    const onAnswer = vi.fn(async () => said("completed", "The operator turned it on."));
    const raised = await raiseTakeOnCardPending({ line: "Turn on X?", turn, agentId: "main" }, onAnswer, r.deps);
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

  it("keeps the card for a restart before raising it, marks it answered before the work, forgets it after the note", async () => {
    const r = rig();
    const raised = await raiseTakeOnCardPending(
      { line: "Turn on X?", turn },
      async () => {
        r.steps.push("work");
        return said("completed", "done");
      },
      r.deps,
    );
    if (!raised.ok) {
      throw new Error("not raised");
    }
    expect(r.steps).toEqual([`keep:${raised.approvalId}`]);
    await r.answer(raised.approvalId, true);
    await vi.waitFor(() => expect(r.steps).toContain(`forget:${raised.approvalId}`));
    expect(r.steps).toEqual([
      `keep:${raised.approvalId}`,
      `answered:${raised.approvalId}`,
      "work",
      "note",
      `forget:${raised.approvalId}`,
    ]);
  });

  it("refuses the card, and raises nothing, when it cannot be kept for a restart", async () => {
    const r = rig({ keepFails: true });
    const raised = await raiseTakeOnCardPending({ line: "Turn on X?", turn }, async () => said("completed", ""), r.deps);
    expect(raised).toEqual({ ok: false, error: "not_kept", message: expect.stringMatching(/nothing was asked/i) });
    expect(r.asked).toEqual([]);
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

  it("raises several cards from one chat at once, with no busy refusal", async () => {
    const r = rig();
    const first = await raiseTakeOnCardPending({ line: "Turn on X?", turn }, async () => said("completed", "x"), r.deps);
    const second = await raiseTakeOnCardPending({ line: "Turn on Y?", turn }, async () => said("completed", "y"), r.deps);
    expect(first.ok && second.ok).toBe(true);
    expect(r.asked).toHaveLength(2);
    expect(new Set(r.asked).size).toBe(2);
  });

  it("gives an identical ask that is still waiting the same card; one yes runs the work once", async () => {
    const r = rig();
    const onAnswer = vi.fn(async () => said("completed", "x"));
    const ask = { line: "Turn on X?", turn, dedupeKey: "account-use:p1:arc" };
    const first = await raiseTakeOnCardPending(ask, onAnswer, r.deps);
    const again = await raiseTakeOnCardPending(ask, onAnswer, r.deps);
    if (!first.ok || !again.ok) {
      throw new Error("not raised");
    }
    expect(again).toEqual({ ok: true, approvalId: first.approvalId, alreadyAsked: true });
    expect(r.asked).toHaveLength(1);
    await r.answer(first.approvalId, true);
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(r.woken).toHaveLength(1);
    // Answered: the same ask now raises a new card.
    const later = await raiseTakeOnCardPending(ask, onAnswer, r.deps);
    expect(later).toMatchObject({ ok: true, alreadyAsked: false });
  });

  it(`refuses a card past ${TAKE_ON_CARD_PENDING_LIMIT} waiting from one chat, and raises nothing`, async () => {
    const r = rig();
    for (let i = 0; i < TAKE_ON_CARD_PENDING_LIMIT; i += 1) {
      expect((await raiseTakeOnCardPending({ line: `Ask ${i}?`, turn }, async () => said("completed", ""), r.deps)).ok)
        .toBe(true);
    }
    const over = await raiseTakeOnCardPending({ line: "One more?", turn }, async () => said("completed", ""), r.deps);
    expect(over).toEqual({ ok: false, error: "too_many_waiting", message: expect.any(String) });
    expect(r.asked).toHaveLength(TAKE_ON_CARD_PENDING_LIMIT);
    // Another chat is not held up.
    const elsewhere = await raiseTakeOnCardPending(
      { line: "Elsewhere?", turn: { sessionKey: "agent:main:other" } },
      async () => said("completed", ""),
      r.deps,
    );
    expect(elsewhere.ok).toBe(true);
  });

  it("records the note without waking a turn in a chat whose last turn came from outside", async () => {
    const r = rig({ outside: () => true });
    const raised = await raiseTakeOnCardPending(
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

  it("decides inside or outside when the answer comes, not when the card was raised", async () => {
    let outside = false;
    const r = rig({ outside: () => outside });
    const raised = await raiseTakeOnCardPending({ line: "Turn on X?", turn }, async () => said("completed", "x"), r.deps);
    if (!raised.ok) {
      throw new Error("not raised");
    }
    // A contact wrote in that chat while the card waited.
    outside = true;
    await r.answer(raised.approvalId, true);
    expect(r.woken).toEqual([]);
    expect(r.recorded).toHaveLength(1);
  });

  it("stamps the note with the asking turn's origin and jobs, caught at the ask, never the operator's from the yes", async () => {
    const inputs: Array<Record<string, unknown>> = [];
    const r = rig();
    const deps: TakeOnCardPendingDeps = {
      ...r.deps,
      deliverNote: async (params) => {
        inputs.push(params.input as unknown as Record<string, unknown>);
      },
    };
    // A lead working a contact's ticket, in a turn a scheduled job started.
    const ticketTurn = {
      sessionKey: "agent:arc-manager:subagent:a2a-lead",
      agentId: "arc-manager",
      origin: { origin: "direct" as const, passedOn: true, scheduledJobs: ["job-1"] },
    };
    const raised = await raiseTakeOnCardPending(
      { line: "Change the browser?", turn: ticketTurn },
      async () => said("completed", "Send the same call again."),
      deps,
    );
    if (!raised.ok) {
      throw new Error("not raised");
    }
    // The operator answers; another turn may have landed in that chat meanwhile.
    r.answers.get(raised.approvalId)?.(true);
    await vi.waitFor(() => expect(inputs).toHaveLength(1));
    expect(inputs[0]).toMatchObject({ kind: "system", origin: "direct", scheduledJobs: ["job-1"] });
    expect(inputs[0]?.origin).not.toBe("operator");
  });

  it("records the note, and wakes nothing, when the asking turn's origin could not be read", async () => {
    const r = rig();
    const raised = await raiseTakeOnCardPending(
      { line: "Turn on X?", turn: { ...turn, origin: undefined } },
      async () => said("completed", "x"),
      { ...r.deps, askingOrigin: () => undefined },
    );
    if (!raised.ok) {
      throw new Error("not raised");
    }
    await r.answer(raised.approvalId, true);
    expect(r.woken).toEqual([]);
    expect(r.recorded).toHaveLength(1);
  });

  it("raises nothing for a turn with no session", async () => {
    const r = rig();
    const raised = await raiseTakeOnCardPending({ line: "x", turn: {} }, async () => said("completed", ""), r.deps);
    expect(raised).toEqual({ ok: false, error: "no_session", message: expect.any(String) });
    expect(r.asked).toEqual([]);
  });

  it("keeps the card open as long as a permission request, since nothing waits on it", () => {
    expect(TAKE_ON_CARD_WINDOW_MS).toBe(PERMISSION_APPROVAL_WINDOW_MS);
  });
});
