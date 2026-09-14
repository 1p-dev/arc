import { afterEach, describe, expect, it } from "vitest";
import {
  clearModelAccountRefusals,
  isModelRefusedByAccount,
  MODEL_ACCOUNT_REFUSAL_TTL_MS,
  noteModelRefusedByAccount,
} from "./model-account-refusal.js";

const PROVIDER = "openai-codex";
const MODEL = "gpt-6-astra";
const NOW = 1_789_000_000_000;

afterEach(() => {
  clearModelAccountRefusals();
});

describe("the per-account, per-model refusal memo (#732)", () => {
  it("remembers the one account that refused, for the one model it refused", () => {
    noteModelRefusedByAccount({ provider: PROVIDER, modelId: MODEL, profileId: "codex:work", now: NOW });

    expect(isModelRefusedByAccount({ provider: PROVIDER, modelId: MODEL, profileId: "codex:work", now: NOW })).toBe(
      true,
    );
    // Nothing else is benched: not the account's other models, not the model on
    // the tenant's other accounts. Support is plan-gated per account, so a
    // refusal by one says nothing about the next.
    expect(
      isModelRefusedByAccount({ provider: PROVIDER, modelId: "gpt-5.6-terra", profileId: "codex:work", now: NOW }),
    ).toBe(false);
    expect(isModelRefusedByAccount({ provider: PROVIDER, modelId: MODEL, profileId: "codex:home", now: NOW })).toBe(
      false,
    );
    expect(isModelRefusedByAccount({ provider: "openai", modelId: MODEL, profileId: "codex:work", now: NOW })).toBe(
      false,
    );
  });

  it("holds the memo for 24 hours and then lets the walk knock again", () => {
    expect(MODEL_ACCOUNT_REFUSAL_TTL_MS).toBe(24 * 60 * 60 * 1000);
    noteModelRefusedByAccount({ provider: PROVIDER, modelId: MODEL, profileId: "codex:work", now: NOW });

    const params = { provider: PROVIDER, modelId: MODEL, profileId: "codex:work" };
    expect(isModelRefusedByAccount({ ...params, now: NOW + MODEL_ACCOUNT_REFUSAL_TTL_MS - 1 })).toBe(true);
    expect(isModelRefusedByAccount({ ...params, now: NOW + MODEL_ACCOUNT_REFUSAL_TTL_MS })).toBe(false);
    // Expired is forgotten, not merely hidden: a later read at an earlier clock
    // cannot resurrect it.
    expect(isModelRefusedByAccount({ ...params, now: NOW })).toBe(false);
  });

  it("re-notes a refusal from the fresh clock, so a second knock restarts the window", () => {
    noteModelRefusedByAccount({ provider: PROVIDER, modelId: MODEL, profileId: "codex:work", now: NOW });
    noteModelRefusedByAccount({
      provider: PROVIDER,
      modelId: MODEL,
      profileId: "codex:work",
      now: NOW + 12 * 60 * 60 * 1000,
    });

    expect(
      isModelRefusedByAccount({
        provider: PROVIDER,
        modelId: MODEL,
        profileId: "codex:work",
        now: NOW + MODEL_ACCOUNT_REFUSAL_TTL_MS + 1,
      }),
    ).toBe(true);
  });

  it("reads provider and model case-insensitively, as the ids reach it from three surfaces", () => {
    noteModelRefusedByAccount({ provider: "OpenAI-Codex", modelId: "GPT-6-Astra", profileId: "codex:work", now: NOW });
    expect(isModelRefusedByAccount({ provider: PROVIDER, modelId: MODEL, profileId: "codex:work", now: NOW })).toBe(
      true,
    );
  });

  it("clears, which is the control proving these assertions can fail", () => {
    noteModelRefusedByAccount({ provider: PROVIDER, modelId: MODEL, profileId: "codex:work", now: NOW });
    clearModelAccountRefusals();
    expect(isModelRefusedByAccount({ provider: PROVIDER, modelId: MODEL, profileId: "codex:work", now: NOW })).toBe(
      false,
    );
  });
});
