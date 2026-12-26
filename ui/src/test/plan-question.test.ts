import { describe, expect, it, vi } from "vitest";
import { clearedWithPlanAnswer } from "@/components/settings/used-for/usedForWords";
import { confirmUsedFor, parseUsedFor } from "@/gateway/accountUsedFor";
import { correctionStarts, movePlan, moveUse, UNTOUCHED_DRAFT, usesOn } from "@/lib/planDraft";
import { parsePlanAnswer, parsePlanQuestion, planAnswerValue, planUnanswered, planWordsFor, savedPlanOf } from "@/lib/planQuestion";
import { parseAccountNotes } from "@/lib/providerConnectCards";
import type { RoutingKind } from "@/lib/provider-kinds";

const WORDS = {
  label: "This account has a fixture plan",
  on: "The plan pays first.",
  off: "Each use is charged.",
  fact: "Fixture plan",
  answeredOn: "on a fixture plan",
  answeredOff: "no fixture plan",
};
const QUESTION = {
  on: "in_your_plan",
  off: "pay_per_use",
  onKinds: ["chat", "pdf-reading"],
  offKinds: ["pdf-reading"],
  coveredBy: { chat: ["anthropic:max"] },
};
const ROW = { kind: "chat", place: "not_routable", routable: false, phrase: "in_your_plan", canBill: false };

describe("reading the plan question", () => {
  it("keeps how each answer bills, what starts on with it and who covers a use", () => {
    expect(parsePlanQuestion({ ...QUESTION, words: { ...WORDS, asks: "has a fixture plan" } })).toEqual({ ...QUESTION, words: WORDS });
  });

  it("reads nothing when a phrase or a kind is not one this build knows", () => {
    expect(parsePlanQuestion({ ...QUESTION, off: "by_the_moon" })).toBeUndefined();
    expect(parsePlanQuestion({ ...QUESTION, offKinds: ["pdf-reading", "smelling"] })).toBeUndefined();
  });

  it("takes a provider's own words whole or not at all", () => {
    const { answeredOff: _gone, ...some } = WORDS;
    expect(parsePlanQuestion({ ...QUESTION, words: some })).not.toHaveProperty("words");
    expect(planWordsFor(undefined, "Synthetic").label).toBe("This account is on a plan");
    expect(planWordsFor(undefined, "Synthetic").fact).toBe("On a plan");
  });

  it("reads the connect screen's words from the catalogue's account block, only where the question is asked", () => {
    expect(parseAccountNotes({ plan: "always", planUnlessDeclined: true, planWords: WORDS })?.planWords).toEqual(WORDS);
    expect(parseAccountNotes({ billingNote: "Per use.", planWords: WORDS })).toEqual({ billingNote: "Per use." });
  });

  it("is no Used for answer when its question cannot be read, since its rows would show the uses as in the plan", () => {
    const answer = { profileId: "cloud-ollama:default", stepOpen: true, rows: [ROW] };
    expect(parseUsedFor({ ...answer, planQuestion: QUESTION })?.planQuestion).toEqual(QUESTION);
    expect(parseUsedFor({ ...answer, planQuestion: { ...QUESTION, on: 1 } })).toBeUndefined();
    expect(parseUsedFor(answer)).toEqual(answer);
  });
});

describe("the saved answer", () => {
  it("reads as Yes, No, or as not answered where nobody was asked", () => {
    const saved = (over: Record<string, unknown>) =>
      planAnswerValue(parsePlanAnswer({ onPlan: true, answered: true, on: "in_your_plan", off: "pay_per_use", ...over })!);
    expect(saved({})).toBe("Yes");
    expect(saved({ onPlan: false })).toBe("No");
    expect(saved({ answered: false })).toBe("Not answered, Arc assumes Yes");
    expect(saved({ onPlan: false, answered: false })).toBe("Not answered, Arc assumes No");
  });

  it("is taken from the account's status only where that says somebody answered", () => {
    const unlessDeclined = { planUnlessDeclined: true };
    expect(savedPlanOf({ accountPlan: true, catalogueAccount: unlessDeclined })).toBeUndefined();
    expect(savedPlanOf({ accountPlanDeclined: true, catalogueAccount: unlessDeclined })).toBe(false);
    expect(savedPlanOf({ accountPlan: true, catalogueAccount: {} })).toBe(true);
    expect(savedPlanOf({ catalogueAccount: {} })).toBeUndefined();
  });

  it("counts as still asked before the uses are read, only with the last step open where the provider asks", () => {
    const waiting = { placeStepOpen: true, catalogueAccount: { planUnlessDeclined: true } };
    expect(planUnanswered(waiting, undefined)).toBe(true);
    expect(planUnanswered(waiting, null)).toBe(true);
    expect(planUnanswered(waiting, {})).toBe(false);
    expect(planUnanswered({ ...waiting, placeStepOpen: false }, undefined)).toBe(false);
    expect(planUnanswered({ ...waiting, catalogueAccount: {} }, undefined)).toBe(false);
  });
});

describe("the uses while the plan switch moves", () => {
  const kinds: RoutingKind[] = ["chat", "image-description", "pdf-reading"];

  it("go back to where each answer starts them, but one switched off by hand stays off", () => {
    const offByHand = moveUse(UNTOUCHED_DRAFT, "pdf-reading", false);
    const thereAndBack = movePlan(movePlan(offByHand, false), true);
    expect(usesOn(kinds, kinds, thereAndBack)).toEqual(["chat", "image-description"]);
    expect(usesOn(kinds, kinds, moveUse(thereAndBack, "pdf-reading", true))).toEqual(kinds);
  });

  it("forget one switched on by hand", () => {
    const onByHand = moveUse({ onPlan: false, byHand: {} }, "chat", true);
    expect(usesOn(kinds, ["pdf-reading"], onByHand)).toEqual(["chat", "pdf-reading"]);
    expect(usesOn(kinds, ["pdf-reading"], movePlan(movePlan(onByHand, true), false))).toEqual(["pdf-reading"]);
  });

  it("are never switched on by a correction", () => {
    const coveredBy = { chat: ["anthropic:max"], "pdf-reading": ["anthropic:max"] };
    expect(correctionStarts({ onPlan: true, coveredBy }, ["chat", "image-description"], false)).toEqual(["image-description"]);
    expect(correctionStarts({ onPlan: true, coveredBy }, ["chat"], true)).toEqual(["chat"]);
    expect(correctionStarts({ onPlan: false, coveredBy }, ["image-description"], true)).toEqual(["image-description"]);
    expect(correctionStarts({ onPlan: false, coveredBy }, ["chat"], false)).toEqual(["chat"]);
  });
});

describe("saving the answer", () => {
  const places = [{ kind: "chat" as const, place: "not_routable" as const }];

  it("sends it with the places, and says which allowed models went off with it", async () => {
    const model = "cloud-ollama/deepseek-v4-pro";
    const request = vi.fn(async () => ({ ok: true, payload: { clearedAllowed: [model] } }));
    const { clearedAllowed } = await confirmUsedFor({ request }, "cloud-ollama:default", places, { accountPlan: false, accountPlanWas: true });
    expect(request).toHaveBeenCalledWith("providers.confirmPlaces", {
      profileId: "cloud-ollama:default",
      places,
      accountPlan: false,
      accountPlanWas: true,
    });
    expect(clearedWithPlanAnswer(clearedAllowed, "Ollama Cloud")).toBe("For the uses that are off now, Arc no longer uses the model you allowed on its own on Ollama Cloud by itself.");
    // Allowed for two uses, it is named twice and is still one model.
    expect(clearedWithPlanAnswer([model, model, "cloud-ollama/glm-5"], "Ollama Cloud")).toBe(
      "For the uses that are off now, Arc no longer uses the 2 models you allowed one by one on Ollama Cloud by itself.",
    );
    expect(clearedWithPlanAnswer([], "Ollama Cloud")).toBeUndefined();
  });

  it("sends no answer with the last step of an account that is not asked", async () => {
    const request = vi.fn(async () => ({ ok: true, payload: {} }));
    await confirmUsedFor({ request }, "openai:default", places);
    expect(request).toHaveBeenCalledWith("providers.confirmPlaces", { profileId: "openai:default", places });
  });
});
