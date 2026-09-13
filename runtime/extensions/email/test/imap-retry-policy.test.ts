import { describe, expect, it } from "vitest";
import {
  DEFAULT_IMAP_RETRY_POLICY,
  MAX_IMAP_RETRY_DELAY_MS,
  classifyImapFailure,
  decideImapRetry,
  describeImapFailureCause,
  describePersistedImapFailureCause,
  isResumableImapFailureKind,
  safeImapDiagnosticCode,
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
    const inactivity = Object.assign(new Error("Login aborted: Inactivity (auth failed, 1 attempts in 180 secs)"), {
      authenticationFailed: true,
    });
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
    const error = Object.assign(new Error("failed to resolve SecretRef (file:/redacted): file is empty"), {
      name: "SecretResolutionError",
    });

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
  it("uses the exact named transient sequence, then keeps going on the cooldown ladder", () => {
    const decisions = Array.from({ length: 12 }, (_, index) =>
      decideImapRetry({
        classification: transientFailure(),
        failureCount: index + 1,
        nowMs: 0,
        random: () => 0,
      }),
    );

    expect(decisions.slice(0, 9).map((decision) => (decision.action === "retry" ? decision.delayMs : null))).toEqual([
      5_000, 30_000, 120_000, 600_000, 1_800_000, 3_600_000, 10_800_000, 21_600_000, 43_200_000,
    ]);
    expect(decisions.slice(0, 9).every((decision) => decision.action === "retry" && decision.ladder === "delays")).toBe(
      true,
    );
    // Past the named delays it doubles from the last one and stops at the day
    // cap. Nothing here ever returns "fail": only authentication and
    // configuration park an account.
    expect(decisions.slice(9).map((decision) => (decision.action === "retry" ? decision.delayMs : null))).toEqual([
      43_200_000,
      MAX_IMAP_RETRY_DELAY_MS,
      MAX_IMAP_RETRY_DELAY_MS,
    ]);
    expect(decisions.every((decision) => decision.action === "retry")).toBe(true);
  });

  it("uses two unknown cooldowns, then keeps trying once the ladder is spent", () => {
    const decisions = [1, 2, 3, 4, 5, 6, 7].map((failureCount) =>
      decideImapRetry({
        classification: unknownFailure(),
        failureCount,
        nowMs: 0,
        random: () => 0,
      }),
    );

    expect(decisions.map((decision) => (decision.action === "retry" ? decision.delayMs : "fail"))).toEqual([
      60_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000, 28_800_000,
    ]);
    expect(decisions.map((decision) => (decision.action === "retry" ? decision.ladder : null))).toEqual([
      "delays",
      "delays",
      "cooldown",
      "cooldown",
      "cooldown",
      "cooldown",
      "cooldown",
    ]);
  });

  it("keeps a Gmail connect refusal on the ladder instead of parking the account", () => {
    // mai, 2026-09-11: imap.gmail.com ended a watched session and then refused
    // the reconnect three times with no code we recognise. Three was the whole
    // unknown budget, so the account parked and stayed parked across nine
    // restarts. The third refusal must now be a half-hour cooldown, not a
    // decision about the account.
    const refusal = classifyImapFailure(
      Object.assign(new Error("Command failed"), { serverResponseCode: "OTHER" }),
      "connect",
    );
    expect(refusal).toMatchObject({ stage: "connect", kind: "unknown", signal: "unknown" });

    const third = decideImapRetry({ classification: refusal, failureCount: 3, nowMs: 0, random: () => 0 });
    expect(third).toMatchObject({ action: "retry", ladder: "cooldown", delayMs: 30 * 60_000 });
    expect(describeImapFailureCause(refusal)).toBe("connect refused by the server: OTHER");
  });

  it("never lets the cooldown ladder exceed the day-long cap", () => {
    for (const failureCount of [12, 40, 400]) {
      const decision = decideImapRetry({
        classification: unknownFailure(),
        failureCount,
        nowMs: 0,
        random: () => 0,
      });
      expect(decision).toMatchObject({ action: "retry", delayMs: MAX_IMAP_RETRY_DELAY_MS });
    }
  });

  it("resumes the kinds an operator cannot fix by editing the account", () => {
    expect(isResumableImapFailureKind("unknown")).toBe(true);
    expect(isResumableImapFailureKind("transient")).toBe(true);
    expect(isResumableImapFailureKind("authentication")).toBe(false);
    expect(isResumableImapFailureKind("configuration")).toBe(false);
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

  it("parks nothing else, however long the episode runs", () => {
    for (const classification of [transientFailure(), unknownFailure()]) {
      for (const failureCount of [1, 3, 10, 100]) {
        expect(decideImapRetry({ classification, failureCount, nowMs: 0, random: () => 0 }).action).toBe("retry");
      }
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
    expect(decideImapRetry({ classification, failureCount: 1, nowMs: 1_000, random: () => 0 })).toMatchObject({
      delayMs: 90_000,
      retryAt: 91_000,
    });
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

  it("puts the watch-cycle floor below every session length a provider produces", () => {
    // Measured on mai on 2026-09-03, one operator-slug account, two minutes
    // apart: imap.gmail.com closed a 30m33s session and then a 91s session,
    // both with nothing in flight. The first read as a cycle and the second
    // as a transport failure purely because the threshold sat between them,
    // so the account went back to "reconnecting" with a 5s backoff.
    //
    // The floor is not a guess at what "healthy" means -- providers decide
    // that and they are not consistent. It is the point below which a close
    // is fast enough to be a hot loop rather than a session ending, and it
    // has to sit well under the shortest session a provider really produces.
    expect(DEFAULT_IMAP_RETRY_POLICY.watchCycleFloorMs).toBe(15_000);
    expect(DEFAULT_IMAP_RETRY_POLICY.watchCycleFloorMs).toBeLessThan(91_000);
    expect(DEFAULT_IMAP_RETRY_POLICY.watchCycleFloorMs).toBeLessThan(DEFAULT_IMAP_RETRY_POLICY.stableAfterMs);
  });

  it("enters cooldown at thirty minutes", () => {
    expect(DEFAULT_IMAP_RETRY_POLICY.cooldownThresholdMs).toBe(30 * 60_000);
  });

  it("waits five to ten seconds before reconnecting after a provider ended a session", () => {
    expect(DEFAULT_IMAP_RETRY_POLICY.watchCycleGraceMs).toBe(5_000);
    expect(DEFAULT_IMAP_RETRY_POLICY.watchCycleGraceMs + DEFAULT_IMAP_RETRY_POLICY.watchCycleGraceJitterMs).toBe(
      10_000,
    );
  });

  it("gives a resumed park its first attempt inside a minute", () => {
    expect(DEFAULT_IMAP_RETRY_POLICY.resumeWithinMs).toBe(60_000);
  });
});

describe("describeImapFailureCause", () => {
  it("names the stage, what happened and the safe code", () => {
    expect(
      describeImapFailureCause({
        stage: "connect",
        kind: "unknown",
        signal: "unknown",
        serverResponseCode: "OTHER",
      }),
    ).toBe("connect refused by the server: OTHER");
    expect(
      describeImapFailureCause({
        stage: "watch",
        kind: "transient",
        signal: "transport",
        code: "ETIMEDOUT",
      }),
    ).toBe("watch interrupted: ETIMEDOUT");
    expect(
      describeImapFailureCause({
        stage: "connect",
        kind: "authentication",
        signal: "server-authentication",
        serverResponseCode: "AUTHENTICATIONFAILED",
      }),
    ).toBe("connect sign-in refused: AUTHENTICATIONFAILED");
    expect(
      describeImapFailureCause({
        stage: "mailbox",
        kind: "configuration",
        signal: "mailbox-configuration",
        serverResponseCode: "NONEXISTENT",
      }),
    ).toBe("folder rejected as misconfigured: NONEXISTENT");
  });

  it("reduces provider-controlled codes before they reach the clause", () => {
    const canary = "PRIVATE_SECRET_123";
    const cause = describeImapFailureCause({
      stage: "connect",
      kind: "unknown",
      signal: "unknown",
      code: canary,
      serverResponseCode: `${canary}-server`,
    });

    expect(cause).toBe("connect refused by the server: OTHER");
    expect(cause).not.toContain(canary);
  });

  it("falls back to the signal when there is no code at all", () => {
    expect(describeImapFailureCause({ stage: "connect", kind: "transient", signal: "transport" })).toBe(
      "connect interrupted: transport",
    );
  });

  it("describes a persisted episode from the two fields the file keeps", () => {
    expect(describePersistedImapFailureCause("connect", "unknown")).toBe("connect refused by the server");
    expect(describePersistedImapFailureCause("connect", "authentication")).toBe("connect sign-in refused");
  });
});

describe("XOAUTH2 sign-in token failures (#723)", () => {
  it("parks on a connection that needs reconnecting and retries when the token endpoint is unreachable", () => {
    const reconnect = Object.assign(new Error("The mailbox connection for a@b.c needs to be reconnected"), {
      name: "EmailOAuthTokenError",
      code: "OAUTH_RECONNECT_REQUIRED",
    });
    expect(classifyImapFailure(reconnect, "connect")).toEqual({
      stage: "connect",
      kind: "authentication",
      signal: "oauth-reconnect",
      code: "OAUTH_RECONNECT_REQUIRED",
      serverResponseCode: undefined,
    });
    expect(
      decideImapRetry({ classification: classifyImapFailure(reconnect, "connect"), failureCount: 1 }),
    ).toMatchObject({ action: "fail", kind: "authentication" });

    const unavailable = Object.assign(new Error("A sign-in token for a@b.c could not be obtained"), {
      name: "EmailOAuthTokenError",
      code: "OAUTH_TOKEN_UNAVAILABLE",
    });
    expect(classifyImapFailure(unavailable, "connect")).toMatchObject({ kind: "transient", signal: "oauth-token" });
    expect(
      decideImapRetry({ classification: classifyImapFailure(unavailable, "connect"), failureCount: 1, nowMs: 0 }),
    ).toMatchObject({ action: "retry", kind: "transient" });
  });

  it("names what the operator can do in the cause clause, and keeps the codes safe for logs", () => {
    expect(
      describeImapFailureCause({
        stage: "connect",
        kind: "authentication",
        signal: "oauth-reconnect",
        code: "OAUTH_RECONNECT_REQUIRED",
      }),
    ).toBe("connect sign-in refused: the mailbox connection needs to be reconnected");
    expect(
      describeImapFailureCause({
        stage: "connect",
        kind: "transient",
        signal: "oauth-token",
        code: "OAUTH_TOKEN_UNAVAILABLE",
      }),
    ).toBe("connect interrupted: no sign-in token could be obtained from the mailbox connection");
    expect(safeImapDiagnosticCode("OAUTH_RECONNECT_REQUIRED")).toBe("OAUTH_RECONNECT_REQUIRED");
    expect(safeImapDiagnosticCode("OAUTH_TOKEN_UNAVAILABLE")).toBe("OAUTH_TOKEN_UNAVAILABLE");
  });
});
