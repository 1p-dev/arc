import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

// providers agent_use on ("Let my agents use it") without holding the turn (T-1207,
// `plans/turn-on-cards-dont-block/02-shape.md`): asked on a card at once, written on the operator's yes as the card
// showed it, and the chat told. Turning it off keeps its own confirm step, unchanged.

vi.mock("../../logging/subsystem.js", () => {
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(), trace: vi.fn(), fatal: vi.fn() };
  return { createSubsystemLogger: () => ({ ...logger, child: () => logger }) };
});

const { clearTakeOnCardsForTest } = await import("./policy/take-on-card.js");
const { executeAgentUse } = await import("./providers-agent-use.js");

const OFF_ROW = { allowed: false, by: "operator", at: "2026-12-01T09:00:00.000Z" };
const STORE: AuthProfileStore = {
  version: 1,
  profiles: {
    "google-antigravity:node-1": {
      type: "machine",
      provider: "google-antigravity",
      nodeId: "node-1",
      status: "signed-in",
      statusAt: 1,
    },
  },
  agentUse: { "google-antigravity:node-1": OFF_ROW },
};
const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };
const ON = { action: "agent_use", profileId: "google-antigravity:node-1", allowed: true };

function rig(written: { ok: true } | { ok: false; error: string; what?: string } = { ok: true }) {
  const answers = new Map<string, (yes: boolean | null) => void>();
  const asks: Array<{ id: string; operatorOnly?: boolean }> = [];
  const notes: Array<{ text: string; event: unknown }> = [];
  const write = vi.fn(async (params: { profileId: string; allowed: boolean; by: string }) =>
    written.ok
      ? { ok: true as const, setting: { allowed: params.allowed, by: params.by, at: "2026-12-07T15:20:00.000Z" } }
      : written,
  );
  const card = {
    askOperator: (ask: { id: string; operatorOnly?: boolean }) => {
      asks.push(ask);
      return new Promise<boolean | null>((resolve) => answers.set(ask.id, resolve));
    },
    deliverNote: async (params: { input: { text: string; data?: Record<string, unknown> } }) => {
      notes.push({ text: params.input.text, event: params.input.data?.event });
    },
    recordNote: async () => undefined,
    askingOrigin: () => ({ origin: "operator" as const, passedOn: false }),
  };
  const deps = { read: () => STORE, write, turnOrigin: () => ({ origin: "operator" as const, passedOn: false }) };
  const answer = async (id: string, yes: boolean | null) => {
    answers.get(id)?.(yes);
    await vi.waitFor(() => expect(notes.length).toBeGreaterThan(0));
  };
  return { deps, card, write, asks, notes, answer };
}

type Pending = { status: string; pending?: boolean; approvalId?: string };

describe("providers agent_use on, without holding the turn", () => {
  beforeEach(() => clearTakeOnCardsForTest());

  it("answers at once that it asked on a card, writes on the yes as asked, and tells the chat", async () => {
    const r = rig();
    const answer = (await executeAgentUse(ON, CTX, r.deps as never, r.card as never)) as Pending;
    expect(answer).toMatchObject({ status: "ok", pending: true, approvalId: expect.any(String) });
    expect(r.asks[0]?.operatorOnly).toBe(true);
    expect(r.write).not.toHaveBeenCalled();
    await r.answer(answer.approvalId!, true);
    expect(r.write).toHaveBeenCalledWith({
      profileId: "google-antigravity:node-1",
      allowed: true,
      by: "agent:main:main: approved by the operator on the card",
      asAsked: { allowed: false, row: OFF_ROW },
    });
    expect(r.notes).toEqual([{ text: expect.stringMatching(/turned on/i), event: "completed" }]);
  });

  it.each([false, null] as const)("on %s writes nothing", async (yes) => {
    const r = rig();
    const answer = (await executeAgentUse(ON, CTX, r.deps as never, r.card as never)) as Pending;
    await r.answer(answer.approvalId!, yes);
    expect(r.write).not.toHaveBeenCalled();
    expect(r.notes[0]?.text).toMatch(/nothing was changed/i);
  });

  it("a yes on a switch that changed since the ask writes nothing, records failed, and says so", async () => {
    const r = rig({ ok: false, error: "changed", what: "switch" });
    const answer = (await executeAgentUse(ON, CTX, r.deps as never, r.card as never)) as Pending;
    await r.answer(answer.approvalId!, true);
    expect(r.notes).toEqual([{ text: expect.stringMatching(/changed since/i), event: "failed" }]);
  });
});
