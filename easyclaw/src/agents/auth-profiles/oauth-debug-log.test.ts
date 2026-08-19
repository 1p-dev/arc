import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logger = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ warn: logger.warn }),
}));

const { OAUTH_DIAGNOSTIC_LOG_MAX_BYTES, __testing, writeOAuthDiagnosticEvent } =
  await import("./oauth-debug-log.js");

describe("OAuth diagnostic log", () => {
  let previousStateDir: string | undefined;
  let stateDir: string;

  beforeEach(() => {
    previousStateDir = process.env.OPENCLAW_STATE_DIR;
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-diagnostics-"));
    process.env.OPENCLAW_STATE_DIR = stateDir;
    logger.warn.mockReset();
    __testing.resetWarningRateLimit();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (previousStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousStateDir;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("bounds a 60 MiB existing log and keeps complete sanitized NDJSON on the first write", () => {
    const active = path.join(stateDir, "oauth-debug.log");
    const backup = path.join(stateDir, "oauth-debug.1.log");
    const legacyTail = `\n${JSON.stringify({
      ts: "2026-08-18T12:00:00.000Z",
      event: "refresh_FAILED",
      source: "reactive_refresh",
      provider: "anthropic",
      profileId: "anthropic:default",
      code: "invalid_grant",
      refreshTail: "must-not-survive",
      body: "must-not-survive",
    })}\n${JSON.stringify({
      ts: "2026-08-18T12:01:00.000Z",
      event: "refresh_success",
      source: "reactive_refresh",
      provider: "anthropic",
      profileId: "anthropic:default",
      newRefreshFingerprint: "0123456789ab",
    })}\n`;
    const fd = fs.openSync(active, "w");
    try {
      fs.writeSync(fd, legacyTail, 60 * 1024 * 1024);
    } finally {
      fs.closeSync(fd);
    }
    expect(fs.statSync(active).size).toBeGreaterThan(60 * 1024 * 1024);
    fs.writeFileSync(backup, "superseded backup\n");

    writeOAuthDiagnosticEvent("refresh_attempt", {
      source: "reactive_refresh",
      provider: "anthropic",
      profileId: "anthropic:default",
    });

    const activeSize = fs.statSync(active).size;
    const backupSize = fs.statSync(backup).size;
    expect(activeSize).toBeLessThanOrEqual(OAUTH_DIAGNOSTIC_LOG_MAX_BYTES);
    expect(backupSize).toBeLessThanOrEqual(OAUTH_DIAGNOSTIC_LOG_MAX_BYTES);
    expect(activeSize + backupSize).toBeLessThanOrEqual(2 * OAUTH_DIAGNOSTIC_LOG_MAX_BYTES);
    expect(fs.existsSync(path.join(stateDir, "oauth-debug.2.log"))).toBe(false);
    const readRecords = (filePath: string) =>
      fs
        .readFileSync(filePath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    const activeRecords = readRecords(active);
    const backupRecords = readRecords(backup);
    expect(fs.readFileSync(active, "utf8").endsWith("\n")).toBe(true);
    expect(fs.readFileSync(backup, "utf8").endsWith("\n")).toBe(true);
    expect(activeRecords).toEqual([
      expect.objectContaining({
        event: "refresh_attempt",
        provider: "anthropic",
        profileId: "anthropic:default",
      }),
    ]);
    expect(backupRecords).toEqual([
      expect.objectContaining({ event: "refresh_FAILED", code: "invalid_grant" }),
      expect.objectContaining({
        event: "refresh_success",
        newRefreshFingerprint: "0123456789ab",
      }),
    ]);
    expect(fs.readFileSync(backup, "utf8")).not.toContain("must-not-survive");
  });

  it.runIf(process.platform !== "win32")(
    "tightens the active log and retained backup to owner-only mode",
    () => {
      const active = path.join(stateDir, "oauth-debug.log");
      const backup = path.join(stateDir, "oauth-debug.1.log");
      fs.writeFileSync(active, "");
      fs.writeFileSync(backup, "old backup\n");
      fs.chmodSync(active, 0o666);
      fs.chmodSync(backup, 0o666);

      writeOAuthDiagnosticEvent("refresh_success", {
        source: "reactive_refresh",
        provider: "anthropic",
      });

      expect(fs.statSync(active).mode & 0o777).toBe(0o600);
      expect(fs.statSync(backup).mode & 0o777).toBe(0o600);
    },
  );

  it("writes only bounded allowlisted fields and never raw provider or token data", () => {
    writeOAuthDiagnosticEvent("refresh_FAILED", {
      source: "reactive_refresh",
      provider: "openai-codex",
      profileId: "openai-codex:default",
      status: 401,
      code: "refresh_not_supported",
      kind: "terminal",
      refreshFingerprint: "0123456789ab",
      retryAt: 1_800_000_000_000,
      access: "raw-access-secret",
      refresh: "raw-refresh-secret",
      refreshTail: "token-tail",
      body: "provider-body-secret",
      detail: "provider-detail-secret",
      error: { response: "provider-response-secret" },
    } as never);

    const output = fs.readFileSync(path.join(stateDir, "oauth-debug.log"), "utf8");
    const record = JSON.parse(output) as Record<string, unknown>;
    expect(record).toEqual({
      ts: expect.any(String),
      event: "refresh_FAILED",
      source: "reactive_refresh",
      profileId: "openai-codex:default",
      provider: "openai-codex",
      refreshFingerprint: "0123456789ab",
      status: 401,
      code: "refresh_not_supported",
      kind: "terminal",
      retryAt: 1_800_000_000_000,
    });
    for (const secret of [
      "raw-access-secret",
      "raw-refresh-secret",
      "token-tail",
      "provider-body-secret",
      "provider-detail-secret",
      "provider-response-secret",
    ]) {
      expect(output).not.toContain(secret);
    }
  });

  it("never throws for write failures and rate-limits the warning", () => {
    const blockedStateDir = path.join(stateDir, "not-a-directory");
    fs.writeFileSync(blockedStateDir, "blocked");
    process.env.OPENCLAW_STATE_DIR = blockedStateDir;
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);

    expect(() =>
      writeOAuthDiagnosticEvent("refresh_attempt", { provider: "anthropic" }),
    ).not.toThrow();
    expect(() =>
      writeOAuthDiagnosticEvent("refresh_attempt", { provider: "anthropic" }),
    ).not.toThrow();
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenLastCalledWith("OAuth diagnostic log write failed", {
      code: "oauth_diagnostic_write_failed",
    });

    now.mockReturnValue(5 * 60_000 + 1_001);
    logger.warn.mockImplementationOnce(() => {
      throw new Error("logger unavailable");
    });
    expect(() =>
      writeOAuthDiagnosticEvent("refresh_attempt", { provider: "anthropic" }),
    ).not.toThrow();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
