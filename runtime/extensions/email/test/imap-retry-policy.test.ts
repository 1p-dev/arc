import { describe, expect, it } from "vitest";
import {
  DEFAULT_IMAP_RETRY_POLICY,
  MAX_IMAP_RETRY_DELAY_MS,
  classifyImapFailure,
  decideImapRetry,
  type ImapFailureClassification,
} from "../src/inbound/imap-retry-policy.js";

function unknownFailure(): ImapFailureClassification {
  return {
    stage: "connect",
    kind: "unknown",
    signal: "unknown",
  };
}

function transientFailure(minimumDelayMs?: number): ImapFailureClassification {
  return {
    stage: "connect",
    kind: "transient",
    signal: minimumDelayMs === undefined ? "transport" : "throttle",
    minimumDelayMs,
  };
}

describe("classifyImapFailure", () => {
  it("treats ImapFlow authenticationFailed plus NoConnection as transient", () => {
    const error = Object.assign(new Error("Connection not available"), {
      name: "NoConnection",
      code: "NoConnection",
      authenticationFailed: true,
    });

    expect(classifyImapFailure(error, "connect")).toMatchObject({
      stage: "connect",
      kind: "transient",
      signal: "transport",
      code: "NOCONNECTION",
    });
  });

  it.each(["AUTHENTICATIONFAILED", "AUTHORIZATIONFAILED", "EXPIRED"])(
    "treats the definite server auth code %s as terminal authentication",
    (serverResponseCode) => {
      const error = Object.assign(new Error("Command failed"), { serverResponseCode });

      expect(classifyImapFailure(error, "connect")).toMatchObject({
        kind: "authentication",
        signal: "server-authentication",
        serverResponseCode,
      });
    },
  );

  it("does not mistake SiteGround-style inactivity or connect timeout for bad credentials", () => {
    const inactivity = Object.assign(
      new Error("Login aborted: Inactivity (auth failed, 1 attempts in 180 secs)"),
      { authenticationFailed: true },
    );
    const timeout = Object.assign(new Error("Failed to establish connection in required time"), {
      code: "CONNECT_TIMEOUT",
      authenticationFailed: true,
    });

    expect(classifyImapFailure(inactivity, "connect").kind).toBe("transient");
    expect(classifyImapFailure(timeout, "connect")).toMatchObject({
      kind: "transient",
      signal: "transport",
      code: "CONNECT_TIMEOUT",
    });
  });

  it("keeps an uncorroborated authenticationFailed marker unknown", () => {
    const error = Object.assign(new Error("Command failed"), { authenticationFailed: true });

    expect(classifyImapFailure(error, "connect")).toMatchObject({
      kind: "unknown",
      signal: "unknown",
    });
  });

  it("treats known local credential setup failures as configuration", () => {
    const error = Object.assign(
      new Error("failed to resolve SecretRef (file:/redacted): file is empty"),
      { name: "SecretResolutionError" },
    );

    expect(classifyImapFailure(error, "connect")).toMatchObject({
      kind: "configuration",
      signal: "local-credential-configuration",
    });
  });

  it.each(["NONEXISTENT", "NOPERM", "PRIVACYREQUIRED", "CANNOT"])(
    "treats the mailbox access code %s as configuration",
    (serverResponseCode) => {
      const error = Object.assign(new Error("Mailbox open failed"), { serverResponseCode });

      expect(classifyImapFailure(error, "mailbox")).toMatchObject({
        kind: "configuration",
        signal: "mailbox-configuration",
        serverResponseCode,
      });
    },
  );

  it("lets a concrete transport signal override a misleading auth marker", () => {
    const error = Object.assign(new Error("Authentication failed while socket reset"), {
      code: "ECONNRESET",
      authenticationFailed: true,
    });

    expect(classifyImapFailure(error, "watch").kind).toBe("transient");
  });
});

describe("decideImapRetry", () => {
  it("uses the exact bounded transient sequence, then fails on failure 10", () => {
    const decisions = Array.from({ length: 10 }, (_, index) =>
      decideImapRetry({
        classification: transientFailure(),
        failureCount: index + 1,
        nowMs: 0,
        random: () => 0,
      }),
    );

    expect(decisions.slice(0, 9).map((decision) =>
      decision.action === "retry" ? decision.delayMs : null,
    )).toEqual([5_000, 30_000, 120_000, 600_000, 1_800_000, 3_600_000, 10_800_000, 21_600_000, 43_200_000]);
    expect(decisions[9]).toEqual({
      action: "fail",
      kind: "transient",
      failureCount: 10,
      maxFailures: 10,
      reason: "exhausted",
    });
  });

  it("uses two unknown cooldowns, then fails on failure 3", () => {
    const decisions = [1, 2, 3].map((failureCount) =>
      decideImapRetry({
        classification: unknownFailure(),
        failureCount,
        nowMs: 0,
        random: () => 0,
      }),
    );

    expect(decisions).toEqual([
      expect.objectContaining({ action: "retry", delayMs: 60_000, maxFailures: 3 }),
      expect.objectContaining({ action: "retry", delayMs: 900_000, maxFailures: 3 }),
      {
        action: "fail",
        kind: "unknown",
        failureCount: 3,
        maxFailures: 3,
        reason: "exhausted",
      },
    ]);
  });

  it("fails authentication and configuration immediately", () => {
    for (const kind of ["authentication", "configuration"] as const) {
      expect(
        decideImapRetry({
          classification: {
            stage: "connect",
            kind,
            signal: kind === "authentication" ? "server-authentication" : "mailbox-configuration",
          },
          failureCount: 1,
        }),
      ).toMatchObject({ action: "fail", kind, reason: "terminal", maxFailures: 1 });
    }
  });

  it("adds only positive jitter up to ten percent", () => {
    const noJitter = decideImapRetry({
      classification: transientFailure(),
      failureCount: 1,
      nowMs: 100,
      random: () => -1,
    });
    const maxJitter = decideImapRetry({
      classification: transientFailure(),
      failureCount: 1,
      nowMs: 100,
      random: () => 1,
    });

    expect(noJitter).toMatchObject({ delayMs: 5_000, jitterMs: 0, retryAt: 5_100 });
    expect(maxJitter).toMatchObject({ delayMs: 5_500, jitterMs: 500, retryAt: 5_600 });
  });

  it("honors throttleReset as the minimum retry delay", () => {
    const classification = classifyImapFailure(
      Object.assign(new Error("Request is throttled"), {
        code: "ETHROTTLE",
        throttleReset: 90_000,
        authenticationFailed: true,
      }),
      "watch",
    );

    expect(classification).toMatchObject({
      kind: "transient",
      signal: "throttle",
      minimumDelayMs: 90_000,
    });
    expect(
      decideImapRetry({ classification, failureCount: 1, nowMs: 1_000, random: () => 0 }),
    ).toMatchObject({ delayMs: 90_000, retryAt: 91_000 });
  });

  it("clamps oversized provider cooldown hints below the Node timer ceiling", () => {
    const decision = decideImapRetry({
      classification: transientFailure(Number.MAX_SAFE_INTEGER),
      failureCount: 1,
      nowMs: 1_000,
      random: () => 0,
    });

    expect(decision).toMatchObject({
      action: "retry",
      minimumDelayMs: MAX_IMAP_RETRY_DELAY_MS,
      delayMs: MAX_IMAP_RETRY_DELAY_MS,
      retryAt: 1_000 + MAX_IMAP_RETRY_DELAY_MS,
    });
    expect(MAX_IMAP_RETRY_DELAY_MS).toBeLessThan(2_147_483_647);
  });

  it("requires five healthy minutes before resetting the failure episode", () => {
    expect(DEFAULT_IMAP_RETRY_POLICY.stableAfterMs).toBe(5 * 60_000);
  });

  it("treats two watched minutes as a healthy session", () => {
    // A connection that lived this long and then ended cleanly was cycled by
    // the provider, not lost, so it must not climb the ladder (#673). Keep it
    // well under the idle cadence of any real provider.
    expect(DEFAULT_IMAP_RETRY_POLICY.healthyUptimeMs).toBe(2 * 60_000);
    expect(DEFAULT_IMAP_RETRY_POLICY.healthyUptimeMs).toBeLessThan(
      DEFAULT_IMAP_RETRY_POLICY.stableAfterMs,
    );
  });

  it("enters cooldown at thirty minutes", () => {
    expect(DEFAULT_IMAP_RETRY_POLICY.cooldownThresholdMs).toBe(30 * 60_000);
  });
});
