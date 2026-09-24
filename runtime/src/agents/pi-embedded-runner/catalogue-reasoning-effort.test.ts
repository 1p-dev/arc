import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { createCatalogueReasoningEffortWrapper } from "./catalogue-reasoning-effort.js";

useFixtureCatalogue();

// pi's own request, before the wrapper: the level it would have sent.
const PI_COMPLETIONS = { model: "m", reasoning_effort: "medium" };
const PI_RESPONSES = { model: "m", reasoning: { effort: "medium", summary: "auto" } };

function send(
  name: string,
  thinkingLevel: Parameters<typeof createCatalogueReasoningEffortWrapper>[1],
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const { row } = fixtureModel(name);
  const sent = structuredClone(payload);
  let wrapped = false;
  const underlying: StreamFn = (model, _context, options) => {
    wrapped = true;
    options?.onPayload?.(sent, model);
    return {} as ReturnType<StreamFn>;
  };
  void createCatalogueReasoningEffortWrapper(underlying, thinkingLevel)(
    { provider: fixtureModel(name).provider, id: row.id, api: row.api } as Model<"openai-completions">,
    { messages: [] } as Context,
    {},
  );
  expect(wrapped).toBe(true);
  return sent;
}

describe("catalogue reasoning effort on Chat Completions", () => {
  it("sends the row's own level, including max, which pi would clamp", () => {
    expect(send("effort-completions-ladder", "max", PI_COMPLETIONS).reasoning_effort).toBe("max");
    expect(send("effort-completions-ladder", "low", PI_COMPLETIONS).reasoning_effort).toBe("low");
  });

  it("clamps a level the row does not list to one it does", () => {
    // medium is not on the low/high/max ladder.
    expect(["low", "high"]).toContain(send("effort-completions-ladder", "medium", PI_COMPLETIONS).reasoning_effort);
    expect(send("effort-completions-max-only", "low", PI_COMPLETIONS).reasoning_effort).toBe("max");
  });

  it("uses the row's default when the chat names no level", () => {
    const { row } = fixtureModel("effort-completions-ladder");
    expect(send("effort-completions-ladder", undefined, PI_COMPLETIONS).reasoning_effort).toBe(row.effort?.default);
  });

  it("sends no effort for a row with no effort control, where pi would send medium", () => {
    expect(send("effort-completions-fixed", "high", PI_COMPLETIONS)).toEqual({ model: "m" });
    expect(send("effort-completions-fixed", undefined, PI_COMPLETIONS)).toEqual({ model: "m" });
  });
});

describe("catalogue reasoning effort on Responses", () => {
  it("writes the row's own level and keeps the rest of the reasoning block", () => {
    expect(send("effort-responses-ladder", "max", PI_RESPONSES).reasoning).toEqual({ effort: "max", summary: "auto" });
  });

  it('sends "none" for off where the row lists off', () => {
    expect(send("effort-responses-ladder", "off", { model: "m" }).reasoning).toEqual({ effort: "none" });
  });

  it("never sends none to a row that always thinks", () => {
    const effort = (send("effort-responses-always-on", "off", PI_RESPONSES).reasoning as { effort?: string }).effort;
    expect(effort).not.toBe("none");
    expect(fixtureModel("effort-responses-always-on").row.effort?.levels).toContain(effort);
  });
});

describe("catalogue reasoning effort leaves other traffic alone", () => {
  it("sends a Messages row unchanged", () => {
    expect(send("effort-messages", "high", { model: "m", thinking: { type: "enabled" } })).toEqual({
      model: "m",
      thinking: { type: "enabled" },
    });
  });

  it("sends a model with no catalogue row unchanged", () => {
    const sent = structuredClone(PI_COMPLETIONS);
    const underlying: StreamFn = (model, _context, options) => {
      options?.onPayload?.(sent, model);
      return {} as ReturnType<StreamFn>;
    };
    void createCatalogueReasoningEffortWrapper(underlying, "max")(
      { provider: "no-such-provider", id: "no-such-model", api: "openai-completions" } as Model<"openai-completions">,
      { messages: [] } as Context,
      {},
    );
    expect(sent).toEqual(PI_COMPLETIONS);
  });
});
