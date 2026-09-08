/**
 * One failure, one record.
 *
 * The 0.3.208 shakedown of ai.host.example.com read `[tools] channel_pairing failed:
 * ...` twice for a single refusal -- identical text, 11 ms apart, once at INFO
 * and once at WARN (recorded as a minor with the abnormalities). Beside it, the
 * same tool's stack line, `tools: channel_pairing failed stack: ...`, appeared
 * exactly once at DEBUG. The difference between the two is the prefix.
 *
 * `logWithSubsystem` splits a `name: message` prefix and hands the rest to the
 * subsystem logger, which writes each sink once at the level it was given. A
 * message that does not match -- a bracketed `[tools] ...` does not, because the
 * pattern wants a letter first -- falls through to the console writer AND the
 * root file logger, and those are two records with two levels for one event.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { subsystemWarn, subsystemInfo, rootWarn, rootInfo, rootError, createSubsystemLoggerMock } = vi.hoisted(() => {
  const subsystemWarn = vi.fn();
  const subsystemInfo = vi.fn();
  return {
    subsystemWarn,
    subsystemInfo,
    rootWarn: vi.fn(),
    rootInfo: vi.fn(),
    rootError: vi.fn(),
    createSubsystemLoggerMock: vi.fn((_subsystem: string) => ({
      warn: subsystemWarn,
      info: subsystemInfo,
      error: vi.fn(),
    })),
  };
});

vi.mock("./logging/subsystem.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logging/subsystem.js")>()),
  createSubsystemLogger: (subsystem: string) => createSubsystemLoggerMock(subsystem),
}));

vi.mock("./logging/logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./logging/logger.js")>()),
  getLogger: () => ({ warn: rootWarn, info: rootInfo, error: rootError }),
}));

const { logWarn } = await import("./logger.js");

beforeEach(() => {
  subsystemWarn.mockClear();
  subsystemInfo.mockClear();
  rootWarn.mockClear();
  rootInfo.mockClear();
  rootError.mockClear();
  createSubsystemLoggerMock.mockClear();
});

describe("the tool-failure line leaves exactly one record", () => {
  it("routes to the tools subsystem logger, once, at the level it was given", () => {
    logWarn("tools: channel_pairing failed: Invalid channel: telegram (expected one of: whatsapp, discord)");

    expect(createSubsystemLoggerMock).toHaveBeenCalledWith("tools");
    expect(subsystemWarn).toHaveBeenCalledTimes(1);
    expect(subsystemWarn.mock.calls[0]?.[0]).toBe(
      "channel_pairing failed: Invalid channel: telegram (expected one of: whatsapp, discord)",
    );
    // The console/root-logger pair is the two-record path; it must not also run.
    expect(rootWarn).not.toHaveBeenCalled();
  });

  it("the bracketed form is the two-record path this fixes", () => {
    // The control for the reading above: a bracket prefix does not match the
    // subsystem pattern, so the same event goes to the console writer and the
    // root file logger -- two records, two levels.
    logWarn("[tools] channel_pairing failed: boom");

    expect(createSubsystemLoggerMock).not.toHaveBeenCalled();
    expect(rootWarn).toHaveBeenCalledTimes(1);
  });
});
