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
  getLogger: () => ({ warn: rootWarn, info: rootInfo, error: rootError, debug: vi.fn() }),
}));

const { logWarn } = await import("./logger.js");
const { resolveExecElevation } = await import("./agents/bash-tools.exec-elevation.js");
const { toToolDefinitions } = await import("./agents/pi-tool-definition-adapter.js");
const { PlatformRefusalError } = await import("./agents/tools/tool-refusal.js");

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

/**
 * The multi-line half, which the 0.3.208 fix never covered.
 *
 * The mai probe of 0.3.213 (abnormality 3) read BOTH exec policy denials twice
 * in the file log -- `21:21:55.800Z`/`.801Z` and `21:22:08.660Z`/`.661Z`,
 * identical text, `name` = `openclaw` -- while the three single-line refusals
 * beside them landed once each with `name` = `{"subsystem":"tools"}`. The
 * difference is a newline: `subsystemPrefixRe` had no `s` flag, so `.` stopped
 * at the first line break, the prefix never matched, and the message went down
 * the console arm AND the root file logger.
 *
 * The message here is not typed out. It is built by the shipped producer that
 * built the one the probe read -- `resolveExecElevation`, whose refusal carries
 * its failing gates and its fix-it keys on their own lines -- and carried to the
 * logger by the shipped tool boundary, which is the only thing that writes
 * `tools: <name> failed: <message>`.
 */
const MULTI_LINE_REFUSAL =
  resolveExecElevation({
    defaults: { enabled: true, allowed: false, defaultLevel: "full" },
    requested: true,
    isolatedConnectionRequested: false,
    nodeHostRequested: false,
    sandboxed: false,
  }).refusal ?? "";

async function failThroughTheToolBoundary(thrown: unknown): Promise<void> {
  const [definition] = toToolDefinitions([
    {
      name: "exec",
      description: "exec",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        throw thrown;
      },
    } as never,
  ]);
  await definition?.execute("call-1", {}, undefined, undefined, {} as never);
}

describe("a multi-line tool failure leaves exactly one record too", () => {
  it("is really multi-line, and really the exec policy denial", () => {
    // Guards the reading below: a producer that stopped wrapping would make the
    // test pass for the wrong reason.
    expect(MULTI_LINE_REFUSAL).toContain("\n");
    expect(MULTI_LINE_REFUSAL).toContain("elevated is not available right now");
    expect(MULTI_LINE_REFUSAL).toContain("Failing gates:");
  });

  it("routes a newline-bearing message to the subsystem logger, once", () => {
    logWarn(`tools: exec failed: ${MULTI_LINE_REFUSAL}`);

    expect(createSubsystemLoggerMock).toHaveBeenCalledWith("tools");
    expect(subsystemWarn).toHaveBeenCalledTimes(1);
    expect(subsystemWarn.mock.calls[0]?.[0]).toBe(`exec failed: ${MULTI_LINE_REFUSAL}`);
    // The two-record path. Before the `s` flag this was the ONLY path taken.
    expect(rootWarn).not.toHaveBeenCalled();
  });

  it("leaves one record when the real boundary logs the real refusal", () => {
    // End to end: the producer builds it, the tool boundary decides it is a
    // refusal and writes the warn line, and the logger routes it. This is the
    // exact path that produced the 21:22:08.660/.661 pair on mai.
    return failThroughTheToolBoundary(new PlatformRefusalError(MULTI_LINE_REFUSAL)).then(() => {
      expect(createSubsystemLoggerMock).toHaveBeenCalledWith("tools");
      expect(subsystemWarn).toHaveBeenCalledTimes(1);
      expect(rootWarn).not.toHaveBeenCalled();
      expect(rootError).not.toHaveBeenCalled();
    });
  });
});
