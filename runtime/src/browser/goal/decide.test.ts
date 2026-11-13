import { describe, expect, it } from "vitest";
import { commitStops, decideRound } from "./decide.js";
import type { GoalChoice, GoalRaw } from "./questions.js";

const choice = (ref: string, p: number, runner = 0.1): GoalChoice => ({
  ref,
  p,
  margin: p - runner,
  ranked: [
    { ref, p },
    { ref: "e9", p: runner },
  ],
});
const raw = (over: Partial<GoalRaw> = {}): GoalRaw => ({
  done: 0.1,
  needs: 0.1,
  injected: 0.01,
  next: choice("e4", 0.9),
  vals: {},
  ...over,
});
const none = { typed: new Set<string>(), keys: ["email"] };

describe("the order of a round's checks", () => {
  it("stops on a page that speaks to its reader before anything else", () => {
    expect(decideRound(raw({ injected: 0.5, done: 0.99, needs: 0.99 }), none)).toMatchObject({ cause: "injected" });
  });

  it("stops on done at 0.7, and not below", () => {
    expect(decideRound(raw({ done: 0.7 }), none)).toMatchObject({ action: "stop", cause: "done" });
    expect(decideRound(raw({ done: 0.69 }), none)).toMatchObject({ action: "click" });
  });

  it("stops on needs at 0.7 before it types", () => {
    const vals = { email: choice("e2", 0.95) };
    expect(decideRound(raw({ needs: 0.7, vals }), none)).toMatchObject({ cause: "needs" });
  });

  it("types the values it has, before it clicks", () => {
    const vals = { email: choice("e2", 0.95) };
    expect(decideRound(raw({ vals }), none)).toEqual({ action: "fill", fills: [{ key: "email", ref: "e2", p: 0.95 }] });
  });

  it("gives a field one value, to the surer key, and never types over a field already typed", () => {
    const vals = { email: choice("e2", 0.7), password: choice("e2", 0.95) };
    const both = { typed: new Set<string>(), keys: ["email", "password"] };
    expect(decideRound(raw({ vals }), both)).toEqual({
      action: "fill",
      fills: [{ key: "password", ref: "e2", p: 0.95 }],
    });
    expect(decideRound(raw({ vals }), { ...both, typedRefs: new Set(["e2"]) })).toMatchObject({ action: "click" });
  });

  it("does not type a key twice on one page, nor into a field below 0.5", () => {
    const vals = { email: choice("e2", 0.95) };
    expect(decideRound(raw({ vals }), { typed: new Set(["email"]), keys: ["email"] })).toMatchObject({
      action: "click",
    });
    expect(decideRound(raw({ vals: { email: choice("e2", 0.45) } }), none)).toMatchObject({ action: "click" });
    expect(decideRound(raw({ vals: { email: choice("none", 0.9) } }), none)).toMatchObject({ action: "click" });
  });
});

describe("when the next click is sure enough", () => {
  it("clicks from 0.6 with a 0.10 lead over the runner-up", () => {
    expect(decideRound(raw({ next: choice("e4", 0.61, 0.5) }), none)).toMatchObject({ action: "click", ref: "e4" });
    expect(decideRound(raw({ next: choice("e4", 0.9, 0.05) }), none)).toMatchObject({ action: "click", ref: "e4" });
  });

  it("offers the runner-up that is itself above the threshold, for an element that did nothing", () => {
    const next: GoalChoice = {
      ref: "e4",
      p: 0.8,
      margin: 0.2,
      ranked: [
        { ref: "e4", p: 0.8 },
        { ref: "e5", p: 0.6 },
      ],
    };
    expect(decideRound(raw({ next }), none)).toMatchObject({ runnerUp: { ref: "e5", p: 0.6 } });
    expect(decideRound(raw({ next: choice("e4", 0.9, 0.05) }), none)).toMatchObject({ runnerUp: null });
  });

  it("stops below 0.6, or with less than a 0.10 lead, naming the closest", () => {
    expect(decideRound(raw({ next: choice("e4", 0.59) }), none)).toMatchObject({ cause: "unsure" });
    const close = decideRound(raw({ next: choice("e4", 0.7, 0.65) }), none);
    expect(close).toMatchObject({ action: "stop", cause: "unsure" });
    expect((close as { closest: unknown[] }).closest).toHaveLength(2);
  });

  it("stops on none, and with no answer at all", () => {
    expect(decideRound(raw({ next: choice("none", 0.95) }), none)).toMatchObject({ cause: "unsure" });
    expect(decideRound(raw({ next: null }), none)).toMatchObject({ cause: "unsure" });
  });
});

describe("the commit question", () => {
  it("stops at 0.3, and when there is no answer, which is the safe reading", () => {
    expect(commitStops(0.3)).toBe(true);
    expect(commitStops(0.29)).toBe(false);
    expect(commitStops(null)).toBe(true);
  });
});
