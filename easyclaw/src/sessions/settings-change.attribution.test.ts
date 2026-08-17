import { beforeEach, describe, expect, it } from "vitest";
import { peekSystemEvents, resetSystemEventsForTest } from "../infra/system-events.js";
import { announceSessionSettingsChange, formatModelSwitchEvent } from "./settings-change.js";

// agency-agent/agency-agent#331: the agent can switch its own model through the
// `models` tool, and until now the announcement was word-for-word the one the
// operator's picker produces, so a support report could not be attributed
// without a live session probe. These pin the two texts apart, and pin that
// every operator surface still reads exactly as it did.
describe("model switch attribution", () => {
  beforeEach(() => {
    resetSystemEventsForTest();
  });

  it("leaves the operator wording untouched when nobody claims the switch", () => {
    expect(formatModelSwitchEvent("anthropic/claude-opus-5")).toBe(
      "Model switched to anthropic/claude-opus-5.",
    );
    expect(formatModelSwitchEvent("anthropic/claude-opus-5", "opus")).toBe(
      "Model switched to opus (anthropic/claude-opus-5).",
    );
  });

  it("names the agent when the agent asked for it", () => {
    expect(formatModelSwitchEvent("cloud-ollama/deepseek-v4-flash", undefined, "agent")).toBe(
      "Model switched to cloud-ollama/deepseek-v4-flash by the agent.",
    );
    expect(formatModelSwitchEvent("cloud-ollama/deepseek-v4-flash", "flash", "agent")).toBe(
      "Model switched to flash (cloud-ollama/deepseek-v4-flash) by the agent.",
    );
  });

  it("announces an unattributed change exactly as before", () => {
    announceSessionSettingsChange({
      sessionKey: "agent:main",
      delta: { model: { from: "a/one", to: "b/two" } },
    });
    expect(peekSystemEvents("agent:main")).toEqual(["Model switched to b/two."]);
  });

  it("carries the origin through the announcement", () => {
    announceSessionSettingsChange({
      sessionKey: "agent:main",
      delta: { model: { from: "a/one", to: "b/two" } },
      initiatedBy: "agent",
    });
    expect(peekSystemEvents("agent:main")).toEqual(["Model switched to b/two by the agent."]);
  });

  it("dedupes on the model alone, so the same target cannot be announced twice", () => {
    // The context key gates repeat announcements of one target. Were the origin
    // part of it, an agent switch straight after an operator switch to the same
    // model would open a second slot and announce it again.
    announceSessionSettingsChange({
      sessionKey: "agent:main",
      delta: { model: { from: "a/one", to: "b/two" } },
      initiatedBy: "agent",
    });
    expect(peekSystemEvents("agent:main")).toEqual(["Model switched to b/two by the agent."]);

    announceSessionSettingsChange({
      sessionKey: "agent:main",
      delta: { thinkingLevel: { from: "low", to: "high" } },
    });
    expect(peekSystemEvents("agent:main")).toEqual([
      "Model switched to b/two by the agent.",
      "Thinking level set to high.",
    ]);
  });

  it("does not attribute the other settings, which the agent cannot patch this way", () => {
    announceSessionSettingsChange({
      sessionKey: "agent:main",
      delta: { fastMode: { from: false, to: true }, elevatedLevel: { from: "off", to: "full" } },
      initiatedBy: "agent",
    });
    expect(peekSystemEvents("agent:main")).toEqual([
      "Fast mode enabled.",
      "Elevated FULL — exec runs on host with auto-approval.",
    ]);
  });
});
