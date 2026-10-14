import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  foldLastSignInAttempts,
  LAST_SIGN_IN_WINDOW_MS,
  readLastSignInAttempts,
} from "./oauth-connect-last-attempt.js";
import { writeOAuthDiagnosticEvent } from "./oauth-debug-log.js";
import { OAUTH_SESSION_TTL_MS } from "./oauth-start.js";

/**
 * A sign-in whose window closed before its answer came (a navigation, a
 * reload, a dropped connection) used to leave the Providers card looking
 * exactly as it did before the attempt. The card now reads the row's last
 * attempt back from the durable trail; these pin what counts as standing.
 */

const NOW = Date.UTC(2026, 8, 28, 12);

function at(msBeforeNow: number): string {
  return new Date(NOW - msBeforeNow).toISOString();
}

const MINUTE = 60_000;

describe("each row's last sign-in attempt", () => {
  it("a failed reconnect stands, with its code and the words for it", () => {
    const attempts = foldLastSignInAttempts(
      [
        {
          ts: at(20 * MINUTE),
          event: "oauth_connect_attempt",
          source: "oauth_connect",
          originProfileId: "anthropic:d3",
        },
        {
          ts: at(15 * MINUTE),
          event: "oauth_connect_FAILED",
          source: "oauth_connect",
          originProfileId: "anthropic:d3",
          code: "session_restarted",
        },
      ],
      NOW,
    );

    expect(attempts.get("anthropic:d3")).toEqual({
      at: at(15 * MINUTE),
      status: "failed",
      code: "session_restarted",
      summary: "Player One restarted between starting the sign-in and pasting the code",
    });
  });

  it("a later success clears it, whether it came from the row or landed on it", () => {
    const failed = {
      ts: at(30 * MINUTE),
      event: "oauth_connect_FAILED",
      source: "oauth_connect",
      originProfileId: "anthropic:d3",
      code: "exchange_rejected",
    };
    expect(
      foldLastSignInAttempts(
        [
          failed,
          {
            ts: at(5 * MINUTE),
            event: "oauth_connect_success",
            source: "oauth_connect",
            originProfileId: "anthropic:d3",
          },
        ],
        NOW,
      ).size,
    ).toBe(0);
    // An "Add provider" sign-in that recognized the account and rebound its row.
    expect(
      foldLastSignInAttempts(
        [
          failed,
          { ts: at(5 * MINUTE), event: "oauth_connect_success", source: "oauth_connect", profileId: "anthropic:d3" },
        ],
        NOW,
      ).size,
    ).toBe(0);
  });

  it("an attempt with no end stands only once its session can no longer be redeemed", () => {
    const started = (ago: number) =>
      foldLastSignInAttempts(
        [
          {
            ts: at(ago),
            event: "oauth_connect_attempt",
            source: "oauth_connect",
            originProfileId: "openai-codex:work",
          },
        ],
        NOW,
      );

    // Still inside the window: the operator may be on the provider's page.
    expect(started(OAUTH_SESSION_TTL_MS - MINUTE).size).toBe(0);
    expect(started(OAUTH_SESSION_TTL_MS + MINUTE).get("openai-codex:work")).toEqual({
      at: at(OAUTH_SESSION_TTL_MS + MINUTE),
      status: "unfinished",
      summary: "it was started but never finished",
    });
  });

  it("a new attempt in progress hides the failure before it", () => {
    const attempts = foldLastSignInAttempts(
      [
        {
          ts: at(30 * MINUTE),
          event: "oauth_connect_FAILED",
          source: "oauth_connect",
          originProfileId: "xai:me",
          code: "exchange_unreachable",
        },
        { ts: at(2 * MINUTE), event: "oauth_connect_attempt", source: "oauth_connect", originProfileId: "xai:me" },
      ],
      NOW,
    );

    expect(attempts.size).toBe(0);
  });

  it("forgets anything older than a day, and ignores what is not a sign-in", () => {
    const attempts = foldLastSignInAttempts(
      [
        {
          ts: at(LAST_SIGN_IN_WINDOW_MS + MINUTE),
          event: "oauth_connect_FAILED",
          source: "oauth_connect",
          originProfileId: "anthropic:old",
          code: "exchange_rejected",
        },
        { ts: at(MINUTE), event: "proactive_refresh_FAILED", source: "proactive_refresh", profileId: "anthropic:d3" },
        { ts: "not a time", event: "oauth_connect_FAILED", source: "oauth_connect", originProfileId: "anthropic:x" },
      ],
      NOW,
    );

    expect(attempts.size).toBe(0);
  });
});

describe("reading it back from the trail on disk", () => {
  let previousStateDir: string | undefined;
  let stateDir: string;

  beforeEach(() => {
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-last-attempt-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
  });

  afterEach(() => {
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("finds what the trail writer wrote, and follows the file as it grows", () => {
    writeOAuthDiagnosticEvent("oauth_connect_attempt", {
      source: "oauth_connect",
      provider: "anthropic",
      originProfileId: "anthropic:d3",
    });
    writeOAuthDiagnosticEvent("oauth_connect_FAILED", {
      source: "oauth_connect",
      provider: "anthropic",
      originProfileId: "anthropic:d3",
      code: "session_restarted",
    });

    const first = readLastSignInAttempts();
    expect(first.get("anthropic:d3")).toMatchObject({ status: "failed", code: "session_restarted" });

    writeOAuthDiagnosticEvent("oauth_connect_success", {
      source: "oauth_connect",
      provider: "anthropic",
      profileId: "anthropic:d3",
      originProfileId: "anthropic:d3",
      status: "reconnected",
    });

    expect(readLastSignInAttempts().size).toBe(0);
  });

  it("answers nothing, and does not throw, when there is no trail", () => {
    expect(readLastSignInAttempts().size).toBe(0);
  });
});
