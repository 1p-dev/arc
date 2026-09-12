// The rule and the words of the one chat notice. The delivery itself is
// covered where it is wired, in host-wiring.test.ts.

import { describe, expect, it } from "vitest";
import {
  IMAP_COOLDOWN_NOTICE_MS,
  imapFailureNoticeText,
  shouldNoticeImapFailure,
} from "../src/inbound/imap-failure-notice.js";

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
