import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { chatFastModeOfTurn, fastModeOfAttempt, resolveFastModeState } from "./fast-mode.js";

describe("resolveFastModeState", () => {
  it("prefers session overrides", () => {
    const state = resolveFastModeState({
      cfg: {} as PlayerOneConfig,
      provider: "openai",
      model: "gpt-4o",
      sessionEntry: { fastMode: true, fastModeCostShown: true },
    });

    expect(state.enabled).toBe(true);
    expect(state.source).toBe("session");
  });

  it("passes over a switch turned on before its cost was shown, and still reads the model's configuration", () => {
    const cfg = {
      agents: { defaults: { models: { "openai/gpt-4o": { params: { fastMode: true } } } } },
    } as PlayerOneConfig;
    const chat = { provider: "openai", model: "gpt-4o", sessionEntry: { fastMode: true } };

    expect(resolveFastModeState({ cfg: {} as PlayerOneConfig, ...chat })).toEqual({
      enabled: false,
      source: "default",
    });
    expect(resolveFastModeState({ cfg, ...chat })).toEqual({ enabled: true, source: "config" });
  });

  it("uses agent fastModeDefault when present", () => {
    const cfg = {
      agents: {
        list: [{ id: "alpha", fastModeDefault: true }],
      },
    } as PlayerOneConfig;

    const state = resolveFastModeState({
      cfg,
      provider: "openai",
      model: "gpt-4o",
      agentId: "alpha",
    });

    expect(state.enabled).toBe(true);
    expect(state.source).toBe("agent");
  });

  it("falls back to model config when agent default is absent", () => {
    const cfg = {
      agents: {
        defaults: {
          models: {
            "openai/gpt-4o": { params: { fastMode: true } },
          },
        },
      },
    } as PlayerOneConfig;

    const state = resolveFastModeState({
      cfg,
      provider: "openai",
      model: "gpt-4o",
    });

    expect(state.enabled).toBe(true);
    expect(state.source).toBe("config");
  });

  it("defaults to off when unset", () => {
    const state = resolveFastModeState({
      cfg: {} as PlayerOneConfig,
      provider: "openai",
      model: "gpt-4o",
    });

    expect(state.enabled).toBe(false);
    expect(state.source).toBe("default");
  });
});

describe("chatFastModeOfTurn", () => {
  const turn = { pinRan: false, onOtherModel: false };
  const on = { fastMode: true, fastModeCostShown: true as const };

  it("gives the switch to a turn on the chat's own model", () => {
    expect(chatFastModeOfTurn({ entry: on, ...turn })).toBe(true);
    expect(chatFastModeOfTurn({ entry: { ...on, modelOverride: "m" }, ...turn, pinRan: true })).toBe(true);
  });

  it("gives on to no other model, and off to every one", () => {
    expect(chatFastModeOfTurn({ entry: on, ...turn, onOtherModel: true })).toBeUndefined();
    expect(chatFastModeOfTurn({ entry: { ...on, modelOverride: "m" }, ...turn })).toBeUndefined();
    expect(
      chatFastModeOfTurn({
        entry: { ...on, modelOverride: "m", modelPromotedFrom: "p/first" },
        ...turn,
        pinRan: true,
      }),
    ).toBeUndefined();
    expect(chatFastModeOfTurn({ entry: { fastMode: false }, ...turn, onOtherModel: true })).toBe(false);
  });

  it("says nothing for a switch turned on before its cost was shown", () => {
    expect(chatFastModeOfTurn({ entry: { fastMode: true }, ...turn })).toBeUndefined();
  });

  it("says nothing for a chat whose switch was never set", () => {
    expect(chatFastModeOfTurn({ entry: {}, ...turn })).toBeUndefined();
    expect(chatFastModeOfTurn({ entry: undefined, ...turn })).toBeUndefined();
  });
});

describe("fastModeOfAttempt", () => {
  const own = { turn: { provider: "p", model: "m" }, provider: "p", model: "m", fallback: false };

  it("marks only the attempt on the chat's own model", () => {
    expect(fastModeOfAttempt({ chat: true, ...own })).toEqual({ chatFastMode: true });
    expect(fastModeOfAttempt({ chat: true, ...own, model: "other" })).toEqual({});
    expect(fastModeOfAttempt({ chat: true, ...own, provider: "other" })).toEqual({});
    expect(fastModeOfAttempt({ chat: true, ...own, fallback: true })).toEqual({});
  });

  it("turns fast off for every attempt when the chat has it off", () => {
    expect(fastModeOfAttempt({ chat: false, ...own, model: "other", fallback: true })).toEqual({ fastMode: false });
    expect(fastModeOfAttempt({ chat: undefined, ...own })).toEqual({});
  });
});
