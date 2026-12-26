import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyRunErrorToSystemEntry } from "../gateway/system-entry-classify.js";
import {
  formatTerminalModelFailureForUser,
  isModelFallbackFailureError,
  presentTerminalModelFailure,
  serializeTerminalModelFailure,
} from "./model-fallback-failure.js";
import { runWithModelFallback } from "./model-fallback.js";
import { settingsBusyError } from "./settings-busy-error.js";
import {
  makeConnectedModelFallbackCfg,
  resetModelFallbackFixture,
} from "./test-helpers/model-fallback-config-fixture.js";

const WHY = "Arc's database was busy, so this agent's settings could not be read.";
const NOTHING_STARTED =
  "⚠️ Arc's database was busy, so this agent's settings couldn't be read. Nothing was started. Send your message again.";
const MAY_HAVE_STARTED =
  "⚠️ Arc's database was busy, so this agent's settings couldn't be read. This turn stopped before it finished. " +
  "Check what's already done before you try again.";

afterEach(() => resetModelFallbackFixture());

/** The whole walk over two models, each ending on its own error; what the chat gets from it. */
async function failWith(...errors: Error[]) {
  const cfg = makeConnectedModelFallbackCfg({
    agents: { defaults: { model: { primary: "anthropic/claude-opus-5", fallbacks: ["openai/gpt-5.5"] } } },
  } as never);
  const run = vi.fn();
  for (const error of errors) {
    run.mockRejectedValueOnce(error);
  }
  const failure: unknown = await runWithModelFallback({
    cfg,
    provider: "anthropic",
    model: "claude-opus-5",
    ruleId: "work-chats",
    run,
  }).catch((error: unknown) => error);
  if (!isModelFallbackFailureError(failure)) {
    throw new Error(`not a walk's failure: ${String(failure)}`);
  }
  expect(run).toHaveBeenCalledTimes(errors.length);
  const entry = classifyRunErrorToSystemEntry(formatTerminalModelFailureForUser(failure), {
    rawError: failure.message,
    modelFailure: serializeTerminalModelFailure(failure),
    provider: "anthropic",
    model: "claude-opus-5",
  });
  return { text: formatTerminalModelFailureForUser(failure), entry };
}

describe("a turn stopped by Arc's busy database", () => {
  it("says nothing was started when no model got to run, and blames no account", async () => {
    const { text, entry } = await failWith(settingsBusyError(true), settingsBusyError(true));
    expect(text).toBe(NOTHING_STARTED);
    expect(entry).toMatchObject({ type: "api-error", text: NOTHING_STARTED });
    // No `modelFailure`, provider or model: the card would draw its provider header or a model line for them.
    expect(entry.data).toEqual({ rawError: expect.stringContaining(WHY), startRefused: true });
  });

  it("asks to check first when the turn may have begun", async () => {
    const goingOn = await failWith(settingsBusyError(false), settingsBusyError(false));
    expect(goingOn.text).toBe(MAY_HAVE_STARTED);
    expect(goingOn.entry.data).toMatchObject({ startRefused: true });

    // The first model ran and failed: it may have done part of the work.
    const afterAnother = await failWith(new Error("the stream broke"), settingsBusyError(true));
    expect(afterAnother.text).toBe(MAY_HAVE_STARTED);
  });

  it("keeps the model's own failure when that is what ended the turn", async () => {
    const { text, entry } = await failWith(settingsBusyError(true), new Error("the stream broke"));
    expect(text).not.toContain("database");
    expect(entry.data).toHaveProperty("modelFailure");
    expect(entry.data).not.toHaveProperty("startRefused");
  });

  it("adds no line about a router's key or a suspended pick that came before it", () => {
    const busy = settingsBusyError(true);
    const shown = presentTerminalModelFailure({
      attempts: [
        {
          provider: "anthropic",
          model: "claude-opus-5",
          error: "suspended",
          reason: "suspended",
          namedAccount: "Work",
          namedAccountReason: "suspended",
        },
        { provider: "google", model: "gemini-3-pro", error: "key", reason: "unknown", keyRejectedBy: ["Router"] },
        { provider: "openai", model: "gpt-5.5", error: busy.message, reason: "unknown", code: busy.code },
      ],
    });
    expect(shown).toMatchObject({ sentenceOnly: true, message: "Nothing was started. Send your message again." });
  });
});
