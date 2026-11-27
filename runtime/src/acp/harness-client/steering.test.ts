import { describe, expect, it } from "vitest";
import { ANTIGRAVITY_HARNESS, CLAUDE_HARNESS } from "../../canon/harnesses/index.js";
import {
  adapterOffersSteering,
  HARNESS_STEER_METHOD,
  harnessOffersSteering,
  readSteerOutcome,
  steerRequestParams,
  usesSessionPromptSteering,
} from "./steering.js";

describe("adapterOffersSteering", () => {
  it("offers steering only when the initialize answer says _meta.steering.supported is true", () => {
    expect(adapterOffersSteering({ _meta: { steering: { supported: true } } })).toBe(true);
    expect(adapterOffersSteering({ _meta: { steering: { supported: false } } })).toBe(false);
    expect(adapterOffersSteering({ _meta: { steering: { supported: "true" } } })).toBe(false);
    expect(adapterOffersSteering({ _meta: { steering: {} } })).toBe(false);
    expect(adapterOffersSteering({ _meta: { steering: null } })).toBe(false);
    expect(adapterOffersSteering({ _meta: {} })).toBe(false);
    expect(adapterOffersSteering({ _meta: null })).toBe(false);
    expect(adapterOffersSteering({ agentCapabilities: { steering: { supported: true } } })).toBe(false);
    expect(adapterOffersSteering({})).toBe(false);
  });
});

describe("harnessOffersSteering", () => {
  it("offers steering for a harness with declared session-prompt steering even when initialize lacks _meta.steering", () => {
    expect(usesSessionPromptSteering(ANTIGRAVITY_HARNESS)).toBe(true);
    expect(usesSessionPromptSteering(CLAUDE_HARNESS)).toBe(false);
    expect(harnessOffersSteering(ANTIGRAVITY_HARNESS, {})).toBe(true);
    expect(harnessOffersSteering(CLAUDE_HARNESS, {})).toBe(false);
    expect(harnessOffersSteering(CLAUDE_HARNESS, { _meta: { steering: { supported: true } } })).toBe(true);
  });
});

describe("steerRequestParams", () => {
  it("sends the text as one text block and asks the adapter to take nothing when idle (promptRequired)", () => {
    expect(HARNESS_STEER_METHOD).toBe("_session/steering");
    expect(steerRequestParams("also this")).toEqual({
      prompt: [{ type: "text", text: "also this" }],
      _meta: { steering: { idleBehavior: "promptRequired" } },
    });
  });
});

describe("readSteerOutcome", () => {
  it("counts injected and startedNewTurn as injected, so the message is never sent twice", () => {
    expect(readSteerOutcome({ outcome: "injected" })).toBe("injected");
    expect(readSteerOutcome({ outcome: "startedNewTurn" })).toBe("injected");
  });

  it("reads promptRequired as no turn, so the message goes as an ordinary prompt", () => {
    expect(readSteerOutcome({ outcome: "promptRequired" })).toBe("no-turn");
  });

  it("reads anything else as failed", () => {
    expect(readSteerOutcome({ outcome: "failed" })).toBe("failed");
    expect(readSteerOutcome({ outcome: "somethingNew" })).toBe("failed");
    expect(readSteerOutcome({})).toBe("failed");
    expect(readSteerOutcome(null)).toBe("failed");
    expect(readSteerOutcome(undefined)).toBe("failed");
    expect(readSteerOutcome("injected")).toBe("failed");
  });
});
