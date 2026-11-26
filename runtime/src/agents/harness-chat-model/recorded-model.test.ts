import { describe, expect, it } from "vitest";
import { ANTIGRAVITY_HARNESS, CLAUDE_HARNESS, harnessOwnModelRef } from "../../canon/harnesses/index.js";
import { isCuratedModel } from "../../catalog/curated-models.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { recordedHarnessModelRef } from "./recorded-model.js";

/**
 * T-6c1d8e2f9a47: a harness chat's model is read from its ACP meta, where a start writes it, so a reader that cannot
 * ask the open handle (the sessions list) names the model the chat runs and never its agent's route default.
 */

// A model Google rolls out later: in neither the definition's list nor the catalogue.
const UNLISTED = "gemini-9-unlisted";

function meta(overrides: Partial<SessionAcpMeta>): SessionAcpMeta {
  return {
    backend: "arc",
    agent: ANTIGRAVITY_HARNESS.id,
    runtimeSessionName: "arc:v1:test",
    mode: "persistent",
    state: "running",
    lastActivityAt: 0,
    ...overrides,
  } as SessionAcpMeta;
}

describe("recordedHarnessModelRef", () => {
  it("reads the model a start set on an own-sign-in harness, though the catalogue has no row for it", () => {
    const ref = harnessOwnModelRef(ANTIGRAVITY_HARNESS, UNLISTED);
    expect(isCuratedModel(ANTIGRAVITY_HARNESS.id, UNLISTED)).toBe(false);
    expect(recordedHarnessModelRef(meta({ runtimeOptions: { model: ref } }))).toBe(ref);
  });

  it("prefers the model the harness says it runs, in its own words, over the one it was set to", () => {
    const [set, running] = ANTIGRAVITY_HARNESS.models.own.known;
    expect(
      recordedHarnessModelRef(
        meta({
          runtimeOptions: { model: harnessOwnModelRef(ANTIGRAVITY_HARNESS, set.value) },
          currentModel: running.value,
        }),
      ),
    ).toBe(harnessOwnModelRef(ANTIGRAVITY_HARNESS, running.value));
  });

  it("never reads another provider's ref as an own-sign-in harness's model", () => {
    expect(recordedHarnessModelRef(meta({ runtimeOptions: { model: "anthropic/claude-sonnet-5-5" } }))).toBeUndefined();
  });

  it("reads only the set ref of an endpoint harness, whose reported name is in its own namespace", () => {
    expect(
      recordedHarnessModelRef(
        meta({
          agent: CLAUDE_HARNESS.id,
          runtimeOptions: { model: "anthropic/claude-opus-5-5" },
          currentModel: "default",
        }),
      ),
    ).toBe("anthropic/claude-opus-5-5");
    expect(recordedHarnessModelRef(meta({ agent: CLAUDE_HARNESS.id, currentModel: "default" }))).toBeUndefined();
  });

  it("names nothing for a session on no harness or with no model recorded", () => {
    expect(recordedHarnessModelRef(undefined)).toBeUndefined();
    expect(recordedHarnessModelRef(meta({ agent: "not-a-harness", runtimeOptions: { model: "a/b" } }))).toBeUndefined();
    expect(recordedHarnessModelRef(meta({}))).toBeUndefined();
  });
});
