import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { setVerbose } from "../../../src/globals.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../../src/logging/logger.js";

type MockLike = { mock: { calls: unknown[][] } };

export type VerboseLogCapture = {
  /** Everything logged since the capture started, plus the calls of any log mocks passed in. */
  text: (...mocks: MockLike[]) => string;
  restore: () => void;
};

/**
 * Turns verbose logging on and captures every log line a test produces: the file logger at trace
 * level, the console, and any log mocks the test hands to `text()`. Channel tests feed a message with
 * a sentinel string through an inbound handler and assert the sentinel never appears here, because
 * message content never reaches logs at any level.
 *
 * A test file that calls `vi.resetModules()` must import this helper dynamically after the reset, so it
 * switches verbose on in the same module instance as the code under test.
 */
export function captureVerboseLogs(): VerboseLogCapture {
  const records: unknown[] = [];
  const file = path.join(
    os.tmpdir(),
    `player-one-log-capture-${process.pid}-${Math.random().toString(36).slice(2)}.log`,
  );
  setVerbose(true);
  setLoggerOverride({ level: "trace", file });
  const unregister = registerLogTransport((record) => {
    records.push(record);
  });
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => {}),
  );
  const stringify = (value: unknown) => {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  };
  return {
    text: (...mocks) =>
      [
        ...records.map(stringify),
        ...spies.flatMap((spy) => spy.mock.calls.map(stringify)),
        ...mocks.flatMap((mock) => mock.mock.calls.map(stringify)),
      ].join("\n"),
    restore: () => {
      unregister();
      for (const spy of spies) {
        spy.mockRestore();
      }
      setVerbose(false);
      setLoggerOverride(null);
      resetLogger();
      fs.rmSync(file, { force: true });
    },
  };
}
