// The rule, the words, and the SHAPE of the one chat notice. When it fires is
// covered where it is wired, in host-wiring.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const appendSystemEntryInSessionLane = vi.fn(
  async (_params: Record<string, unknown>): Promise<{ ok: boolean; messageId?: string; error?: string }> => ({
    ok: true,
    messageId: "msg-1",
  }),
);

vi.mock("player-one/plugin-sdk/system-entry", () => ({ appendSystemEntryInSessionLane }));

const {
  IMAP_COOLDOWN_NOTICE_MS,
  deliverImapFailureNotice,
  imapFailureNoticeText,
  restartExhaustedNoticeText,
  shouldNoticeImapFailure,
} = await import("../src/inbound/imap-failure-notice.js");

const NOW = 1_700_000_000_000;

describe("shouldNoticeImapFailure", () => {
  it("says nothing about a reconnect or a short cooldown", () => {
    expect(shouldNoticeImapFailure({ phase: "reconnecting", nextRetryAt: NOW + 5_000, nowMs: NOW })).toBe(false);
    expect(shouldNoticeImapFailure({ phase: "cooldown", nextRetryAt: NOW + 30 * 60_000, nowMs: NOW })).toBe(false);
    expect(shouldNoticeImapFailure({ phase: "stable", nextRetryAt: null, nowMs: NOW })).toBe(false);
  });

  it("says something about a cooldown of an hour or more", () => {
    expect(shouldNoticeImapFailure({ phase: "cooldown", nextRetryAt: NOW + IMAP_COOLDOWN_NOTICE_MS, nowMs: NOW })).toBe(
      true,
    );
    expect(shouldNoticeImapFailure({ phase: "cooldown", nextRetryAt: NOW + 12 * 60 * 60_000, nowMs: NOW })).toBe(true);
  });

  it("says something whenever the account parks", () => {
    expect(shouldNoticeImapFailure({ phase: "failed", nextRetryAt: null, nowMs: NOW })).toBe(true);
  });

  it("says nothing about a state read back from disk at boot", () => {
    // The operator was told when the episode began. A pod that restarts
    // nightly must not announce the same dead account every night.
    expect(shouldNoticeImapFailure({ phase: "failed", restored: true, nextRetryAt: null, nowMs: NOW })).toBe(false);
    expect(
      shouldNoticeImapFailure({ phase: "cooldown", restored: true, nextRetryAt: NOW + 12 * 60 * 60_000, nowMs: NOW }),
    ).toBe(false);
  });

  it("needs a next attempt before it can judge a cooldown", () => {
    expect(shouldNoticeImapFailure({ phase: "cooldown", nextRetryAt: null, nowMs: NOW })).toBe(false);
  });
});

describe("imapFailureNoticeText", () => {
  it("leads with the cause and says the channel is still trying", () => {
    const text = imapFailureNoticeText({
      address: "frank@example.com",
      parked: false,
      cause: "connect refused by the server: OTHER",
      nextRetryAt: NOW + 2 * 60 * 60_000,
      nowMs: NOW,
    });

    expect(text).toContain("frank@example.com");
    expect(text).toContain("IMAP connect refused by the server: OTHER");
    expect(text).toContain("2 hours");
    expect(text).toContain("Sending still works.");
  });

  it("tells the operator what to do when retries have stopped", () => {
    const text = imapFailureNoticeText({
      address: "frank@example.com",
      parked: true,
      cause: "connect sign-in refused: AUTHENTICATIONFAILED",
      nextRetryAt: null,
      nowMs: NOW,
    });

    expect(text).toContain("Automatic retries have stopped.");
    expect(text).toContain("save it");
    expect(text).not.toContain("next attempt");
  });

  it("rounds the wait into words a person reads", () => {
    const wait = (ms: number) =>
      imapFailureNoticeText({
        address: "a@b.c",
        parked: false,
        cause: "connect refused by the server: OTHER",
        nextRetryAt: NOW + ms,
        nowMs: NOW,
      });

    expect(wait(30_000)).toContain("1 minute.");
    expect(wait(30 * 60_000)).toContain("30 minutes");
    expect(wait(6 * 60 * 60_000)).toContain("6 hours");
    expect(wait(48 * 60 * 60_000)).toContain("2 days");
  });
});

/**
 * The delivery is a PASSIVE transcript append, never a model turn.
 *
 * It used to ride the durable session-input queue, the same delivery the Fold
 * notice used, and on mai (2026-09-12) that meant a tool-free turn in the
 * operator's main chat followed by `[diagnostic] steer batch failed ...
 * reason=no_active_run`. "Fix the account's settings and save it" is an
 * instruction to a person; the agent reads the line on its next ordinary turn.
 */
describe("deliverImapFailureNotice", () => {
  const notice = {
    accountId: "operator-slug",
    address: "frank@example.com",
    agentId: "main",
    parked: true,
    cause: "connect sign-in refused: AUTHENTICATIONFAILED",
    nextRetryAt: null,
    episodeKey: "1700000000000",
    text: "Email for frank@example.com is not receiving: IMAP connect sign-in refused: AUTHENTICATIONFAILED.",
  };

  beforeEach(() => {
    appendSystemEntryInSessionLane.mockClear();
    appendSystemEntryInSessionLane.mockResolvedValue({ ok: true, messageId: "msg-1" });
  });

  it("appends a passive line into the operator's main chat", async () => {
    await deliverImapFailureNotice(notice);

    expect(appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);
    const params = appendSystemEntryInSessionLane.mock.calls[0][0] as Record<string, unknown>;
    expect(params.sessionKey).toBe("agent:main:main");
    expect(params.type).toBe("connection-status");
    expect(params.severity).toBe("error");
    expect(params.text).toBe(notice.text);
  });

  it("keeps the episode idempotency key and the per-account rollup key", async () => {
    await deliverImapFailureNotice(notice);
    const params = appendSystemEntryInSessionLane.mock.calls[0][0] as Record<string, unknown>;
    expect(params.idempotencyKey).toBe("email-imap:operator-slug:1700000000000");
    expect(params.rollupKey).toBe("email-imap:operator-slug");
    expect(params.modelContextLimit).toBe(1);
    expect(params.data).toMatchObject({
      source: "email-imap-monitor",
      account_id: "operator-slug",
      address: "frank@example.com",
      status: "parked",
    });
  });

  it("says cooldown, and names the next attempt, when retries have not stopped", async () => {
    await deliverImapFailureNotice({ ...notice, parked: false, nextRetryAt: 1_700_000_000_000 });
    const params = appendSystemEntryInSessionLane.mock.calls[0][0] as {
      severity?: string;
      data?: Record<string, unknown>;
    };
    expect(params.severity).toBe("warn");
    expect(params.data?.status).toBe("cooldown");
    expect(params.data?.next_retry_at).toBe(new Date(1_700_000_000_000).toISOString());
  });

  it("throws when the append is refused, so the caller forgets the episode and tries again", async () => {
    appendSystemEntryInSessionLane.mockResolvedValue({ ok: false, error: "transcript file not found" });
    await expect(deliverImapFailureNotice(notice)).rejects.toThrow("transcript file not found");
  });
});

describe("restartExhaustedNoticeText", () => {
  it("names the address, the action and the diagnostic", () => {
    const text = restartExhaustedNoticeText({
      address: "operator@example.com",
      diagnostic: "health monitor exhausted 3 consecutive restart attempts",
    });
    expect(text).toContain("operator@example.com");
    expect(text).toContain("automatic restarts have been given up on");
    expect(text).toContain("Check the account's settings and save it");
    expect(text).toContain("health monitor exhausted 3 consecutive restart attempts");
  });

  it("never says IMAP: the gateway parks webhook and send-only accounts too", () => {
    expect(restartExhaustedNoticeText({ address: "probe@example.com", diagnostic: "gave up" })).not.toContain("IMAP");
  });

  it("reads cleanly with no diagnostic to report", () => {
    const text = restartExhaustedNoticeText({ address: "operator@example.com", diagnostic: "   " });
    expect(text).not.toContain("Last reported");
    expect(text.endsWith("start it again.")).toBe(true);
  });
});
