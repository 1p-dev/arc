import { describe, expect, it } from "vitest";
import { curatedProviderIds, curatedRowsForProvider, makerModelId } from "../../catalog/curated-models.js";
import { ignoredRuleModelLine } from "./ignored-rule-model.js";

/** The line a harness chat gets for a routing rule's model it did not start on, in the names a person reads. */

const [own, ruled, third] = curatedRowsForProvider("anthropic");
const ref = (row: { id: string }) => `anthropic/${row.id}`;

describe("the line about a routing rule's model that isn't used", () => {
  it("names the harness, the agent's own model that answers, and the rule's model", () => {
    expect(ignoredRuleModelLine({ harness: "claude", model: ref(ruled), agentModel: ref(own) }, ref(own))).toBe(
      `Claude Code is answering with ${own.name}, this agent's own model. ` +
        `A routing rule names ${ruled.name}, but it isn't used because the agent already runs on Claude Code. ` +
        "To use it, set it as the agent's model.",
    );
  });

  it("says its default model for an agent with no model of its own", () => {
    expect(ignoredRuleModelLine({ harness: "claude", model: ref(ruled) }, ref(own))).toContain(
      `is answering with ${own.name}, its default model.`,
    );
  });

  it("is not written when the rule names the model that answers, also through another provider", () => {
    expect(
      ignoredRuleModelLine({ harness: "claude", model: ref(own), agentModel: ref(own) }, ref(own)),
    ).toBeUndefined();
    expect(ignoredRuleModelLine({ harness: "claude", model: ref(own) }, `some-router/${own.id}`)).toBeUndefined();
  });

  it("reads another id of a model as that model", () => {
    const spelled = curatedProviderIds()
      .flatMap((provider) => curatedRowsForProvider(provider).map((row) => ({ provider, row })))
      .flatMap(({ provider, row }) => (row.otherIds ?? []).map((other) => ({ provider, row, other })))
      .find(({ row, other }) => makerModelId(other) !== makerModelId(row.id));
    if (!spelled) {
      throw new Error("the catalogue has no model with another id to test with");
    }
    const { provider, row, other } = spelled;
    const answering = `${provider}/${row.id}`;
    expect(ignoredRuleModelLine({ harness: "claude", model: `${provider}/${other}` }, answering)).toBeUndefined();
    expect(
      ignoredRuleModelLine({ harness: "claude", model: ref(ruled), agentModel: `${provider}/${other}` }, answering),
    ).toContain(`is answering with ${row.name}, this agent's own model.`);
  });

  it("reads a model named with an account as that model, and never shows the account", () => {
    const withAccount = `${ref(own)}@anthropic:work`;
    const line = `is answering with ${own.name}, this agent's own model.`;
    const ignored = { harness: "claude" as const, model: ref(ruled), agentModel: withAccount };
    expect(ignoredRuleModelLine(ignored, ref(own))).toContain(line);
    expect(ignoredRuleModelLine(ignored, withAccount)).toContain(line);
    expect(ignoredRuleModelLine(ignored, withAccount)).not.toContain("anthropic:work");
    expect(ignoredRuleModelLine({ ...ignored, model: ref(own) }, withAccount)).toBeUndefined();
  });

  it("is not written when the agent has a model of its own and another one answers", () => {
    expect(
      ignoredRuleModelLine({ harness: "claude", model: ref(ruled), agentModel: ref(own) }, ref(third)),
    ).toBeUndefined();
  });
});
