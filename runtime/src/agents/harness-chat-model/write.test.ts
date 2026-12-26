import { describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { HarnessChatModels } from "./chat-models.js";
import type { HarnessPinGate } from "./pin-gate.js";
import { chooseHarnessChatSettings, writeHarnessChatModel } from "./write.js";

/**
 * The one write of a harness chat's effort, beside its model: where the ACP control plane reads it, checked against the
 * levels the chat's model takes, and moved with the model the way an Arc chat's effort is (operator ruling O3,
 * 2026-09-04: a new model takes the default unless a level is named with it).
 */

const KEY = "agent:robin:acp:4f1c";
const A = "anthropic/model-a";
const B = "anthropic/model-b";
const C = "anthropic/model-c";

const MODELS: HarnessChatModels = {
  agentId: "robin",
  harness: "claude",
  models: [A, B, C],
  source: "arc",
  running: A,
  agentDefault: A,
  efforts: { [A]: ["low", "medium", "high", "max"], [B]: ["low", "high"], [C]: ["low"] },
  effortLevels: ["low", "medium", "high", "max"],
  agentDefaultEffort: "high",
};

function chat(effort?: string): SessionEntry {
  return {
    sessionId: "s",
    updatedAt: 1,
    acp: {
      backend: "arc",
      agent: "claude",
      runtimeSessionName: KEY,
      mode: "persistent",
      state: "idle",
      lastActivityAt: 1,
      runtimeOptions: {
        model: A,
        cwd: "/home/robin",
        ...(effort ? { backendExtras: { thought_level: effort } } : {}),
      },
    },
  } as SessionEntry;
}

const effortOf = (entry: SessionEntry) => entry.acp?.runtimeOptions?.backendExtras?.thought_level;

describe("a harness chat's effort", () => {
  it("is written where the control plane reads it, and Arc's own thinking level is left alone", () => {
    const next = chat();
    expect(writeHarnessChatModel({ next, models: MODELS, effort: "max" })).toEqual({
      kind: "applied",
      effort: "max",
      modelChanged: false,
      effortChanged: true,
    });
    expect(next.acp?.runtimeOptions).toEqual({
      model: A,
      cwd: "/home/robin",
      backendExtras: { thought_level: "max" },
    });
    expect(next.thinkingLevel).toBeUndefined();
  });

  // Hostile: a level the model does not take is refused, and nothing is written.
  it("is refused for a level its model does not take, and the row keeps what it had", () => {
    const next = chat("low");
    const outcome = writeHarnessChatModel({ next, models: MODELS, effort: "ultra" });
    expect(outcome).toMatchObject({ kind: "refused" });
    expect(outcome.kind === "refused" && outcome.message).toContain("low, medium, high, max");
    expect(effortOf(next)).toBe("low");
  });

  // The security review of lane I, L-1: a bare level was checked against the model the session still ran, not the
  // one the chat was set to and its next turn sends.
  it("is checked against the model the chat is set to, not the one its session still runs", () => {
    const setToB = chat("low");
    setToB.acp = { ...setToB.acp!, runtimeOptions: { model: B } };
    const outcome = writeHarnessChatModel({
      next: setToB,
      models: { ...MODELS, running: A },
      effort: "max",
    });
    expect(outcome).toMatchObject({ kind: "refused" });
    expect(outcome.kind === "refused" && outcome.message).toContain(`levels ${B} on Claude Code takes (low, high)`);
    expect(writeHarnessChatModel({ next: setToB, models: { ...MODELS, running: A }, effort: "high" })).toMatchObject({
      kind: "applied",
    });
  });

  it("is checked against the new model when a change names both", () => {
    expect(writeHarnessChatModel({ next: chat(), models: MODELS, model: B, effort: "max" })).toMatchObject({
      kind: "refused",
    });
    const next = chat();
    expect(writeHarnessChatModel({ next, models: MODELS, model: B, effort: "low" })).toMatchObject({
      kind: "applied",
      ref: B,
    });
    expect(next.acp?.runtimeOptions).toMatchObject({
      model: B,
      backendExtras: { thought_level: "low" },
    });
  });

  it("moves to the agent's default with a new model that names none, where the new model takes it", () => {
    const toB = chat("low");
    writeHarnessChatModel({ next: toB, models: MODELS, model: B });
    expect(effortOf(toB)).toBe("high");
    expect(toB.acp?.effortFromAgentDefault).toBe(true);
    // The agent's default is not one of C's levels, so the chat has none of its own and the harness keeps its own.
    const toC = chat("low");
    writeHarnessChatModel({ next: toC, models: MODELS, model: C });
    expect(effortOf(toC)).toBeUndefined();
    expect(toC.acp?.effortFromAgentDefault).toBeUndefined();
    expect(toC.acp?.runtimeOptions).toEqual({ model: C, cwd: "/home/robin" });
  });

  it("stays when the change names the model the chat already runs", () => {
    const next = chat("low");
    expect(writeHarnessChatModel({ next, models: MODELS, model: A })).toMatchObject({
      modelChanged: true,
      effortChanged: false,
    });
    expect(next.acp?.modelPinned).toBe(true);
    expect(effortOf(next)).toBe("low");
    // Re-picking the same already-pinned model leaves modelChanged false.
    expect(writeHarnessChatModel({ next, models: MODELS, model: A })).toMatchObject({
      modelChanged: false,
      effortChanged: false,
    });
  });

  it("goes back to the agent's default when it is cleared, and clears the default flag on an explicit pick", () => {
    const next = chat("low");
    writeHarnessChatModel({ next, models: MODELS, effort: null });
    expect(effortOf(next)).toBe("high");
    expect(next.acp?.effortFromAgentDefault).toBe(true);

    // Explicitly picking the same level promotes it from seeded agent default to user pick.
    expect(writeHarnessChatModel({ next, models: MODELS, effort: "high" })).toMatchObject({
      kind: "applied",
      effort: "high",
      effortChanged: true,
    });
    expect(next.acp?.effortFromAgentDefault).toBeUndefined();
  });

  it("is untouched by a model change on a harness that takes no effort", () => {
    const next = chat("low");
    const none = {
      ...MODELS,
      efforts: undefined,
      effortLevels: undefined,
      agentDefaultEffort: undefined,
    };
    writeHarnessChatModel({ next, models: none, model: B });
    expect(effortOf(next)).toBe("low");
    expect(next.acp?.modelPinned).toBe(true);
    // Resetting back to agent default clears modelPinned.
    writeHarnessChatModel({ next, models: none, model: null });
    expect(next.acp?.modelPinned).toBeUndefined();
  });
});

describe("the check before a harness chat's first session", () => {
  it("starts a new chat on the picked model and level, else the agent's default where the model takes it", () => {
    expect(chooseHarnessChatSettings({ models: MODELS, model: B, effort: "low" })).toEqual({
      kind: "chosen",
      ref: B,
      effort: "low",
    });
    expect(chooseHarnessChatSettings({ models: MODELS, model: B, effort: null })).toEqual({
      kind: "chosen",
      ref: B,
      effort: "high",
      effortFromAgentDefault: true,
    });
    expect(chooseHarnessChatSettings({ models: MODELS, effort: null })).toEqual({
      kind: "chosen",
      effort: "high",
      effortFromAgentDefault: true,
    });
  });

  // An agent's start of a model the operator keeps out of automatic use spends their one yes, once.
  it("spends the operator's one yes for an agent's model, and refuses a second start that has none left", () => {
    let grants = 1;
    const gate: HarnessPinGate = {
      refusal: vi.fn(() => null),
      spend: vi.fn(() => (grants > 0 ? (grants -= 1) >= 0 : false)),
    };
    expect(chooseHarnessChatSettings({ models: MODELS, model: B, initiatedBy: "agent", gate })).toMatchObject({
      kind: "chosen",
      ref: B,
    });
    expect(chooseHarnessChatSettings({ models: MODELS, model: B, initiatedBy: "agent", gate })).toMatchObject({
      kind: "pin-refused",
    });
    expect(gate.spend).toHaveBeenCalledTimes(2);
  });

  it("asks nothing of the gate for a level alone, or for the operator's own pick", () => {
    const gate: HarnessPinGate = { refusal: vi.fn(() => null), spend: vi.fn(() => true) };
    chooseHarnessChatSettings({ models: MODELS, effort: "low", initiatedBy: "agent", gate });
    chooseHarnessChatSettings({ models: MODELS, model: B, gate });
    expect(gate.spend).not.toHaveBeenCalled();
  });

  it("reports the bare model name when a spent grant refuses a ref carrying a trailing account suffix", () => {
    const pinnedB = `${B}@anthropic:kept`;
    const gate: HarnessPinGate = {
      refusal: vi.fn(() => null),
      spend: vi.fn(() => false),
    };
    const outcome = chooseHarnessChatSettings({
      models: { ...MODELS, models: [A, pinnedB] },
      model: pinnedB,
      initiatedBy: "agent",
      gate,
    });
    expect(outcome.kind).toBe("pin-refused");
    if (outcome.kind === "pin-refused") {
      expect(outcome.refusal.candidate).toBe(B);
      expect(outcome.refusal.message).toContain(B);
      expect(outcome.refusal.message).not.toContain("@anthropic:kept");
    }
  });
});
