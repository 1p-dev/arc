/**
 * A service logger's warnings and errors reach the console, and so the journal.
 *
 * The 0.3.206 integration-4 probe found `cron: disabling job whose schedule has
 * no future run` in `/tmp/easy/openclaw-<date>.log` with `logLevelName WARN`
 * and absent from `journalctl --user -u player-one-gateway`, while `cron: job
 * created <id>` was in both, and read that as a level filter dropping warnings
 * (abnormality 4). The cause is which logger each line came from: the cron
 * service was handed a `getChildLogger` tslog child, whose base logger is built
 * `type: "hidden"` and therefore writes only through the file transport, at
 * every level; the line that reached the journal came from a SUBSYSTEM logger,
 * which prints as well. `createServiceLogger` keeps the file record identical
 * and renders warn, error and fatal to the console sink too.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { setConsoleSubsystemFilter } from "./console.js";
import { resetLogger, setLoggerOverride } from "./logger.js";
import { loggingState } from "./state.js";
import { createServiceLogger } from "./subsystem.js";

function installRawConsole() {
  const sink = {
    log: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  loggingState.rawConsole = sink;
  return sink;
}

afterEach(() => {
  setConsoleSubsystemFilter(null);
  setLoggerOverride(null);
  loggingState.rawConsole = null;
  resetLogger();
});

describe("createServiceLogger", () => {
  it("renders a warn line to the console sink, naming the subsystem and the fields", () => {
    setLoggerOverride({ level: "silent", consoleLevel: "info", consoleStyle: "compact" });
    const sink = installRawConsole();
    const log = createServiceLogger({ module: "cron", storePath: "/home/user/.1p/cron/jobs.json" });

    // The probe's own line, argument order and all.
    log.warn(
      { jobId: "dcc13209", name: "probe-int4-impossible-disabled", expr: "0 0 31 2 *", tz: "Europe/Malta" },
      "cron: disabling job whose schedule has no future run",
    );

    expect(sink.warn).toHaveBeenCalledOnce();
    const line = String(sink.warn.mock.calls[0]?.[0]);
    // The tag carries the subsystem, so the message's own redundant `cron: `
    // prefix is stripped, exactly as it is for a subsystem logger's line.
    expect(line).toContain("[cron]");
    expect(line).toContain("disabling job whose schedule has no future run");
    // Without the fields the journal says a job was disabled without saying
    // which one, which is most of what the line is for.
    expect(line).toContain("jobId=dcc13209");
    expect(line).toContain("expr=0 0 31 2 *");
    expect(sink.error).not.toHaveBeenCalled();
    expect(sink.log).not.toHaveBeenCalled();
  });

  it("renders errors to the error sink and leaves info file-only", () => {
    setLoggerOverride({ level: "silent", consoleLevel: "debug", consoleStyle: "compact" });
    const sink = installRawConsole();
    const log = createServiceLogger({ subsystem: "cron-delivery" });

    log.error({ jobId: "job-1" }, "cron: webhook delivery failed");
    // Info and debug are the volume these loggers exist for: they stay in the
    // file, exactly as before, even with the console at debug.
    log.info({ jobId: "job-1" }, "cron: run started");
    log.debug({ jobId: "job-1" }, "cron: tick");

    expect(sink.error).toHaveBeenCalledOnce();
    expect(String(sink.error.mock.calls[0]?.[0])).toContain("cron: webhook delivery failed");
    expect(sink.warn).not.toHaveBeenCalled();
    expect(sink.log).not.toHaveBeenCalled();
    expect(sink.info).not.toHaveBeenCalled();
  });

  it("obeys the console level and the console subsystem filter", () => {
    setLoggerOverride({ level: "silent", consoleLevel: "error", consoleStyle: "compact" });
    const sink = installRawConsole();
    const log = createServiceLogger({ module: "cron" });

    log.warn({ jobId: "job-1" }, "cron: below the console level");
    expect(sink.warn).not.toHaveBeenCalled();

    setLoggerOverride({ level: "silent", consoleLevel: "info", consoleStyle: "compact" });
    setConsoleSubsystemFilter(["gateway"]);
    log.warn({ jobId: "job-1" }, "cron: filtered out");
    expect(sink.warn).not.toHaveBeenCalled();

    setConsoleSubsystemFilter(null);
    log.warn({ jobId: "job-1" }, "cron: through");
    expect(sink.warn).toHaveBeenCalledOnce();
  });

  it("takes a bare message with no fields", () => {
    setLoggerOverride({ level: "silent", consoleLevel: "info", consoleStyle: "compact" });
    const sink = installRawConsole();
    const log = createServiceLogger({ module: "webhook-sync" });

    log.warn("webhook config reconcile failed (continuing)");

    expect(String(sink.warn.mock.calls[0]?.[0])).toContain("webhook config reconcile failed (continuing)");
  });
});
