import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logger = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ warn: logger.warn }),
}));

const { OAUTH_DIAGNOSTIC_LOG_MAX_BYTES, __testing, writeOAuthDiagnosticEvent } = await import("./oauth-debug-log.js");

describe("OAuth diagnostic log", () => {
  let previousStateDir: string | undefined;
  let stateDir: string;

  beforeEach(() => {
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-diagnostics-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    logger.warn.mockReset();
    __testing.resetWarningRateLimit();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("keeps every field of a rotated legacy line and still bounds both files", () => {
    const active = path.join(stateDir, "oauth-debug.log");
    const backup = path.join(stateDir, "oauth-debug.1.log");
    // The previous writer emitted free-form objects. `code` and the
    // fingerprints are exactly the evidence a credential-death investigation
    // needs, and an allowlist that does not know those field names used to drop
    // them on rotation. Rotation must not read a line at all.
    const legacyTail = `\n${JSON.stringify({
      ts: "2026-08-18T12:00:00.000Z",
      event: "refresh_FAILED",
      source: "reactive_refresh",
      provider: "anthropic",
      profileId: "anthropic:default",
      code: "invalid_grant",
      unknownLegacyField: "kept-verbatim",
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
    expect(fs.existsSync(path.join(stateDir, "oauth-debug.2.log"))).toBe(false);

    const readRecords = (filePath: string) =>
      fs
        .readFileSync(filePath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(fs.readFileSync(active, "utf8").endsWith("\n")).toBe(true);
    expect(fs.readFileSync(backup, "utf8").endsWith("\n")).toBe(true);
    expect(readRecords(active)).toEqual([
      expect.objectContaining({
        event: "refresh_attempt",
        provider: "anthropic",
        profileId: "anthropic:default",
      }),
    ]);
    expect(readRecords(backup)).toEqual([
      expect.objectContaining({
        event: "refresh_FAILED",
        code: "invalid_grant",
        unknownLegacyField: "kept-verbatim",
      }),
      expect.objectContaining({
        event: "refresh_success",
        newRefreshFingerprint: "0123456789ab",
      }),
    ]);
  });

  it("rotates a within-cap log without rewriting a byte of it", () => {
    const active = path.join(stateDir, "oauth-debug.log");
    const backup = path.join(stateDir, "oauth-debug.1.log");
    const original = `${JSON.stringify({
      ts: "2026-08-18T12:00:00.000Z",
      event: "refresh_FAILED",
      provider: "anthropic",
      rawProviderBody: "written by an older build",
    })}\n`;
    const filler = "x".repeat(OAUTH_DIAGNOSTIC_LOG_MAX_BYTES - original.length - 1);
    fs.writeFileSync(active, `${original}${filler}\n`);

    writeOAuthDiagnosticEvent("refresh_attempt", { source: "reactive_refresh" });

    // Byte-identical: a rename cannot lose a field, and nothing was re-parsed.
    expect(fs.readFileSync(backup, "utf8")).toBe(`${original}${filler}\n`);
  });

  it("drops a rotated log once it passes the retention window", () => {
    const active = path.join(stateDir, "oauth-debug.log");
    const backup = path.join(stateDir, "oauth-debug.1.log");
    fs.writeFileSync(active, "");
    fs.writeFileSync(backup, "long expired\n");
    const expired = Date.now() - 15 * 24 * 60 * 60_000;
    fs.utimesSync(backup, expired / 1000, expired / 1000);

    writeOAuthDiagnosticEvent("refresh_attempt", { source: "reactive_refresh" });

    expect(fs.existsSync(backup)).toBe(false);
    expect(fs.existsSync(active)).toBe(true);
  });

  it("keeps a rotated log that is still inside the retention window", () => {
    const active = path.join(stateDir, "oauth-debug.log");
    const backup = path.join(stateDir, "oauth-debug.1.log");
    fs.writeFileSync(active, "");
    fs.writeFileSync(backup, "recent\n");
    const recent = Date.now() - 13 * 24 * 60 * 60_000;
    fs.utimesSync(backup, recent / 1000, recent / 1000);

    writeOAuthDiagnosticEvent("refresh_attempt", { source: "reactive_refresh" });

    expect(fs.readFileSync(backup, "utf8")).toBe("recent\n");
  });

  it.runIf(process.platform !== "win32")("tightens the active log and retained backup to owner-only mode", () => {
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
  });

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

  it("writes the provider's explanation only through the sanitiser: bounded, and never a token-like string", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl"; // secret-scan-ok: inert fixture
    writeOAuthDiagnosticEvent("refresh_FAILED", {
      source: "reactive_refresh",
      provider: "anthropic",
      profileId: "anthropic:default",
      code: "invalid_grant",
      providerMessage: `Refresh expired ${jwt} refresh_token=abc ${"x ".repeat(300)}`,
    });
    const output = fs.readFileSync(path.join(stateDir, "oauth-debug.log"), "utf8");
    const record = JSON.parse(output) as { providerMessage?: string };
    expect(record.providerMessage).toContain("Refresh expired");
    expect((record.providerMessage ?? "").length).toBeLessThanOrEqual(160);
    expect(output).not.toContain(jwt);
    expect(output).not.toContain("refresh_token=abc");
  });

  it("keeps every sign-in outcome and failure code the connect path can produce", async () => {
    // The trail is what answers "did that sign-in reach the tenant, and how did
    // it end" after the pod that logged it is gone (2026-09-28). An outcome or
    // code missing from the allowlist would be dropped from the line without a
    // sound, so every member of the connect vocabulary must survive the write.
    const { OAUTH_CONNECT_FAILURE_CODES, OAUTH_CONNECT_OUTCOMES } = await import("./oauth-connect-codes.js");
    writeOAuthDiagnosticEvent("oauth_connect_attempt", {
      source: "oauth_connect",
      provider: "anthropic",
      originProfileId: "anthropic:work-seat",
    });
    for (const outcome of OAUTH_CONNECT_OUTCOMES) {
      writeOAuthDiagnosticEvent("oauth_connect_success", {
        source: "oauth_connect",
        provider: "anthropic",
        profileId: "anthropic:work-seat",
        originProfileId: "anthropic:work-seat",
        status: outcome,
        expiresAt: 1_800_000_000_000,
      });
    }
    for (const code of OAUTH_CONNECT_FAILURE_CODES) {
      writeOAuthDiagnosticEvent("oauth_connect_FAILED", {
        source: "oauth_connect",
        provider: "anthropic",
        originProfileId: "anthropic:work-seat",
        code,
      });
    }

    const records = fs
      .readFileSync(path.join(stateDir, "oauth-debug.log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records[0]).toEqual({
      ts: expect.any(String),
      event: "oauth_connect_attempt",
      source: "oauth_connect",
      provider: "anthropic",
      originProfileId: "anthropic:work-seat",
    });
    const successes = records.filter((record) => record.event === "oauth_connect_success");
    expect(successes.map((record) => record.status)).toEqual([...OAUTH_CONNECT_OUTCOMES]);
    expect(successes[0]).toMatchObject({
      profileId: "anthropic:work-seat",
      originProfileId: "anthropic:work-seat",
      expiresAt: new Date(1_800_000_000_000).toISOString(),
    });
    const failures = records.filter((record) => record.event === "oauth_connect_FAILED");
    expect(failures.map((record) => record.code)).toEqual([...OAUTH_CONNECT_FAILURE_CODES]);
  });

  it("never throws for write failures and rate-limits the warning", () => {
    const blockedStateDir = path.join(stateDir, "not-a-directory");
    fs.writeFileSync(blockedStateDir, "blocked");
    process.env.PLAYER_ONE_STATE_DIR = blockedStateDir;
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);

    expect(() => writeOAuthDiagnosticEvent("refresh_attempt", { provider: "anthropic" })).not.toThrow();
    expect(() => writeOAuthDiagnosticEvent("refresh_attempt", { provider: "anthropic" })).not.toThrow();
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenLastCalledWith("OAuth diagnostic log write failed", {
      code: "oauth_diagnostic_write_failed",
    });

    now.mockReturnValue(5 * 60_000 + 1_001);
    logger.warn.mockImplementationOnce(() => {
      throw new Error("logger unavailable");
    });
    expect(() => writeOAuthDiagnosticEvent("refresh_attempt", { provider: "anthropic" })).not.toThrow();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
