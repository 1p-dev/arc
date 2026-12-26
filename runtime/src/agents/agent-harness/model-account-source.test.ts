import { describe, expect, it } from "vitest";
import { personNamedModelAccount } from "./model-account-source.js";

const model = "anthropic/claude-opus-5-5@anthropic:kept";
const none = { entry: undefined, row: undefined };

describe("who named the account in a harness session's model", () => {
  it("is who set the agent's default, for a session on it", () => {
    expect(personNamedModelAccount({ ...none, model, row: { model, modelSetBy: "operator" } })).toBe(true);
    expect(personNamedModelAccount({ ...none, model, row: { model, modelSetBy: "agent" } })).toBe(false);
    expect(personNamedModelAccount({ ...none, model, row: { model, modelSetBy: null } })).toBe(false);
  });

  it("is who chose the chat's own model, over the agent's default", () => {
    const row = { model, modelSetBy: "operator" as const };
    const modelOverride = "claude-opus-5-5@anthropic:kept";
    expect(personNamedModelAccount({ model, row, entry: { modelOverride, modelInitiatedBy: "agent" } })).toBe(false);
    expect(personNamedModelAccount({ model, row: undefined, entry: { modelOverride } })).toBe(true);
  });

  it("is who picked it at a start, whose chat has no model of its own yet", () => {
    expect(personNamedModelAccount({ ...none, model, startPick: "person" })).toBe(true);
    expect(personNamedModelAccount({ ...none, model, startPick: "other" })).toBe(false);
  });

  it("is nobody for a model with no account", () => {
    expect(personNamedModelAccount({ ...none, model: "anthropic/claude-opus-5-5", startPick: "person" })).toBe(false);
  });
});
