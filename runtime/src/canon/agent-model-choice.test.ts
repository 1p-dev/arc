import { describe, expect, it } from "vitest";
import { decideAgentModelChoice, instructionNamesModel, parseInstructionRef } from "./agent-model-choice.js";

// Frank's rule for an agent's choice of a model outside routing, and the two
// checks it rests on: which instruction is cited, and whether it names the model.

describe("an agent's choice of a model", () => {
  it("is free when the rule lets the model run by itself, whatever the switch", () => {
    for (const agentsMayAsk of [false, true]) {
      expect(decideAgentModelChoice({ routable: true, agentsMayAsk, told: false })).toBe("free");
    }
  });

  it("is refused outside routing while the switch is off, even when the operator named it", () => {
    expect(decideAgentModelChoice({ routable: false, agentsMayAsk: false, told: true })).toBe("refused");
    expect(decideAgentModelChoice({ routable: false, agentsMayAsk: false, told: false })).toBe("refused");
  });

  it("goes ahead when told and asks otherwise, while the switch is on", () => {
    expect(decideAgentModelChoice({ routable: false, agentsMayAsk: true, told: true })).toBe("told");
    expect(decideAgentModelChoice({ routable: false, agentsMayAsk: true, told: false })).toBe("ask");
  });

  it("honours an explicit operator pick while the switch is off only when opted in for non-chat one-off calls", () => {
    expect(
      decideAgentModelChoice({
        routable: false,
        agentsMayAsk: false,
        told: true,
        honourExplicitPickWhenSwitchOff: true,
      }),
    ).toBe("told");
    expect(
      decideAgentModelChoice({
        routable: false,
        agentsMayAsk: false,
        told: false,
        honourExplicitPickWhenSwitchOff: true,
      }),
    ).toBe("refused");
    // Chat default remains refused even when told while the switch is off.
    expect(decideAgentModelChoice({ routable: false, agentsMayAsk: false, told: true })).toBe("refused");
  });
});

describe("the instruction an agent cites", () => {
  it("names a source Player One reads itself, every recorded one when left out, and counts nothing else", () => {
    expect(parseInstructionRef(undefined)).toEqual({ kind: "recorded" });
    expect(parseInstructionRef(" ")).toEqual({ kind: "recorded" });
    expect(parseInstructionRef("message")).toEqual({ kind: "message" });
    expect(parseInstructionRef("pins")).toEqual({ kind: "pins" });
    for (const raw of ["job:abc-1", "pin:p1", "instructions:site", "docs/directive.md", "file:notes.md"]) {
      expect(parseInstructionRef(raw), raw).toEqual({ kind: "other", raw });
    }
  });
});

describe("whether an instruction names the model", () => {
  const sol = { provider: "openai", model: "gpt-6-sol", names: ["GPT-6 Sol"] };

  it("finds the model's id, its name, the provider's id, or the full reference", () => {
    expect(instructionNamesModel({ ...sol, text: "Please use gpt-6-sol for this." })).toBe(true);
    expect(instructionNamesModel({ ...sol, text: "Switch to GPT-6 Sol." })).toBe(true);
    expect(instructionNamesModel({ ...sol, text: "use OpenAI for the review" })).toBe(true);
    expect(instructionNamesModel({ ...sol, text: "pin openai/gpt-6-sol" })).toBe(true);
  });

  it("does not find a provider inside another's id or a path, or a model it does not name", () => {
    expect(instructionNamesModel({ ...sol, text: "use openai-codex" })).toBe(false);
    expect(instructionNamesModel({ ...sol, text: "see github.com/openai" })).toBe(false);
    expect(instructionNamesModel({ ...sol, text: "use gpt-6-sol-mini" })).toBe(false);
    expect(instructionNamesModel({ ...sol, text: "write the report" })).toBe(false);
    expect(instructionNamesModel({ ...sol, text: undefined })).toBe(false);
  });

  it("does not read a plain word as a model's id or one-word name", () => {
    const auto = { provider: "openrouter", model: "auto", names: ["Auto"] };
    expect(instructionNamesModel({ ...auto, text: "Run it in auto mode." })).toBe(false);
    expect(instructionNamesModel({ ...auto, text: "Use openrouter/auto." })).toBe(true);
  });
});
