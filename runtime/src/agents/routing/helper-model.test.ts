/**
 * The helper model's choice, in the operator's order (2026-09-25): a rule for
 * the job's scope, the connected judgement model, the fast pick, the turn's own
 * model. Search ranking was its first job (#841); browser locate is the second.
 * Pure; no mocks.
 */
import { describe, expect, it } from "vitest";
import { chooseHelperModel, helperEntryName, judgementPin } from "./helper-model.js";

describe("which model answers a helper job", () => {
  const JEV = { provider: "typesafe", model: "jev-1.13.0" };
  const none = {
    ruleModel: () => null,
    isJudgementModel: () => false,
    judgementTarget: () => null,
    fastPick: () => null,
    sessionModel: () => null,
  };

  it("is first the operator's rule for the job's scope: a chat model runs the chat route", () => {
    expect(
      chooseHelperModel({
        ...none,
        ruleModel: () => ({ provider: "openai", model: "gpt-quick", ruleId: "ranker" }),
        judgementTarget: () => JEV,
      }),
    ).toEqual({ kind: "chat", provider: "openai", model: "gpt-quick", step: "rule", ruleId: "ranker" });
  });

  it("and a judgement model in that rule runs the judgement route with it", () => {
    expect(
      chooseHelperModel({
        ...none,
        ruleModel: () => ({ provider: "typesafe", model: "jev-1.12.0", ruleId: "ranker" }),
        isJudgementModel: (provider, model) => provider === "typesafe" && model.startsWith("jev"),
      }),
    ).toEqual({ kind: "judgement", provider: "typesafe", model: "jev-1.12.0", step: "rule", ruleId: "ranker" });
  });

  it("is otherwise the connected judgement model", () => {
    expect(
      chooseHelperModel({ ...none, judgementTarget: () => JEV, fastPick: () => ({ provider: "a", model: "b" }) }),
    ).toEqual({
      kind: "judgement",
      ...JEV,
      step: "judgement",
    });
  });

  it("is otherwise the fast pick", () => {
    expect(
      chooseHelperModel({
        ...none,
        fastPick: () => ({ provider: "anthropic", model: "claude-fast" }),
        sessionModel: () => ({ provider: "anthropic", model: "claude-big" }),
      }),
    ).toEqual({ kind: "chat", provider: "anthropic", model: "claude-fast", step: "fast" });
  });

  it("is otherwise the model this turn runs on", () => {
    expect(
      chooseHelperModel({ ...none, sessionModel: () => ({ provider: "anthropic", model: "claude-big" }) }),
    ).toEqual({
      kind: "chat",
      provider: "anthropic",
      model: "claude-big",
      step: "session",
    });
  });

  it("is nothing when there is nothing to run on", () => {
    expect(chooseHelperModel(none)).toBeNull();
  });

  it("carries the rest of the routed chain, with each entry's level, for the chat route to fall through (#841)", () => {
    const next = [
      { provider: "ollama", model: "deepseek-v4.1-flash", level: "low" },
      { provider: "ollama", model: "glm-5.3", level: "low" },
    ];
    expect(
      chooseHelperModel({ ...none, fastPick: () => ({ provider: "ollama", model: "minimax-m3", level: "off", next }) }),
    ).toEqual({
      kind: "chat",
      provider: "ollama",
      model: "minimax-m3",
      level: "off",
      step: "fast",
      next,
    });
    // A judgement model in a rule runs the judgement route alone.
    expect(
      chooseHelperModel({
        ...none,
        ruleModel: () => ({ provider: "typesafe", model: "jev-1.12.0", ruleId: "ranker", next }),
        isJudgementModel: () => true,
      }),
    ).not.toHaveProperty("next");
  });

  it("preserves profileId and allowedProfileIds on routed chat helper picks and fallbacks", () => {
    const next = [
      {
        provider: "openai",
        model: "gpt-5-mini",
        profileId: "openai:via:openrouter:work",
        allowedProfileIds: ["openai:via:openrouter:work"],
      },
    ];
    expect(
      chooseHelperModel({
        ...none,
        fastPick: () => ({
          provider: "anthropic",
          model: "claude-haiku",
          profileId: "anthropic:via:openrouter:work",
          allowedProfileIds: ["anthropic:via:openrouter:work"],
          next,
        }),
      }),
    ).toEqual({
      kind: "chat",
      provider: "anthropic",
      model: "claude-haiku",
      profileId: "anthropic:via:openrouter:work",
      allowedProfileIds: ["anthropic:via:openrouter:work"],
      step: "fast",
      next,
    });
  });
});

describe("a chain entry's name in a log line", () => {
  it("is provider/model, with the level when it has one", () => {
    expect(helperEntryName({ provider: "ollama", model: "glm-5.3", level: "low" })).toBe("ollama/glm-5.3[low]");
    expect(helperEntryName({ provider: "typesafe", model: "jev-1.13.0" })).toBe("typesafe/jev-1.13.0");
  });
});

describe("a helper's decision-model pin", () => {
  it("is the list's own pick when the Decision Models list chose it, and the operator's when a rule named it", () => {
    // The judge chooses a list pick's account as an automatic call's: a key kept out of decisions never serves it.
    expect(judgementPin({ provider: "typesafe", model: "jev-1.13.0", step: "judgement" })).toEqual({
      model: "typesafe/jev-1.13.0",
      automatic: true,
    });
    expect(judgementPin({ provider: "typesafe", model: "jev-1.13.0", step: "rule" })).toEqual({
      model: "typesafe/jev-1.13.0",
      automatic: false,
    });
  });
});
