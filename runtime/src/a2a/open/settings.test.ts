/**
 * The numbers that decide an operator's bill, checked before anything is
 * written.
 *
 * Pure, so every one of these is a real collaborator: the validator under test
 * is the one the RPC, the tool and the confirmation all call, and the origin
 * normaliser is the instance's own.
 *
 * The pair that matters is the boundary: a cap AT its ceiling is accepted and
 * one ABOVE it is refused. A one-sided case passes just as happily against a
 * validator that accepts everything.
 */

import { describe, expect, it } from "vitest";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import {
  A2A_OPEN_MAX_ALLOWED_ORIGINS,
  A2A_OPEN_MAX_VISITOR_NOTICE_LENGTH,
  a2aOpenCapsFromProposal,
  validateA2aOpenSettings,
} from "./settings.js";
import { A2A_OPEN_CAP_MAXIMA, A2A_OPEN_DEFAULT_CAPS } from "./types.js";

describe("what may be set", () => {
  it("accepts a cap at its ceiling and refuses the next one up", () => {
    const at = validateA2aOpenSettings({ dailyAllowance: A2A_OPEN_CAP_MAXIMA.dailyAllowance });
    expect(at.ok).toBe(true);
    const above = validateA2aOpenSettings({ dailyAllowance: A2A_OPEN_CAP_MAXIMA.dailyAllowance + 1 });
    expect(above.ok).toBe(false);
    if (!above.ok) {
      expect(above.rejection.field).toBe("dailyAllowance");
    }
  });

  // THE ONE THAT BITES. An operator raising the per-conversation turn cap past
  // the causal hop bound gets a conversation that dies with nothing to say why,
  // and no counter on the page would show it.
  it("refuses a per-conversation turn cap at or above the causal hop bound", () => {
    expect(validateA2aOpenSettings({ turnsPerConversation: TEAM_CHAT_MAX_CAUSAL_HOPS }).ok).toBe(false);
    expect(validateA2aOpenSettings({ turnsPerConversation: TEAM_CHAT_MAX_CAUSAL_HOPS + 50 }).ok).toBe(false);
    expect(validateA2aOpenSettings({ turnsPerConversation: TEAM_CHAT_MAX_CAUSAL_HOPS - 1 }).ok).toBe(true);
  });

  it("refuses zero, a fraction, a negative and a non-number", () => {
    for (const value of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(validateA2aOpenSettings({ dailyAllowance: value }).ok, String(value)).toBe(false);
    }
    expect(validateA2aOpenSettings({ dailyAllowance: "100" as unknown as number }).ok).toBe(false);
  });

  it("gives a stream a floor, because a deadline nobody can answer in is a broken link", () => {
    expect(validateA2aOpenSettings({ streamDeadlineMs: 1 }).ok).toBe(false);
    expect(validateA2aOpenSettings({ streamDeadlineMs: 1_000 }).ok).toBe(true);
  });

  it("normalises an origin allowlist and refuses one that is not an origin", () => {
    const ok = validateA2aOpenSettings({
      originAllowlist: ["HTTPS://Shop.Example:443/", "https://shop.example", "http://localhost:3000"],
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      // Normalised, de-duplicated, and stored in the one spelling the request
      // will be compared against. An allowlist that normalises on write and
      // compares on read with two rules is an allowlist that never matches.
      expect(ok.patch.originAllowlist).toEqual(["https://shop.example", "http://localhost:3000"]);
    }
    expect(validateA2aOpenSettings({ originAllowlist: ["not a url"] }).ok).toBe(false);
    expect(validateA2aOpenSettings({ originAllowlist: ["ftp://shop.example"] }).ok).toBe(false);
  });

  it("bounds how many origins and how long the visitor notice is", () => {
    const tooMany = Array.from({ length: A2A_OPEN_MAX_ALLOWED_ORIGINS + 1 }, (_, i) => `https://h${i}.example`);
    expect(validateA2aOpenSettings({ originAllowlist: tooMany }).ok).toBe(false);
    expect(validateA2aOpenSettings({ visitorNotice: "x".repeat(A2A_OPEN_MAX_VISITOR_NOTICE_LENGTH) }).ok).toBe(true);
    expect(validateA2aOpenSettings({ visitorNotice: "x".repeat(A2A_OPEN_MAX_VISITOR_NOTICE_LENGTH + 1) }).ok).toBe(
      false,
    );
  });

  it("refuses a visitor notice carrying control characters", () => {
    // A stranger reads it in a refusal body, so a newline or a NUL in it is a
    // header or a log line somebody else has to escape later.
    expect(validateA2aOpenSettings({ visitorNotice: "we are\nclosed" }).ok).toBe(false);
    expect(validateA2aOpenSettings({ visitorNotice: "we are closed" }).ok).toBe(true);
  });

  it("clears the notice with null and with an empty string", () => {
    const cleared = validateA2aOpenSettings({ visitorNotice: null });
    expect(cleared.ok && cleared.patch.visitorNotice).toBeNull();
    const blank = validateA2aOpenSettings({ visitorNotice: "   " });
    expect(blank.ok && blank.patch.visitorNotice).toBeNull();
  });
});

describe("what an agent may propose", () => {
  it("fills the other nine caps with their defaults", () => {
    const proposed = a2aOpenCapsFromProposal({ dailyAllowance: 25 });
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) {
      return;
    }
    expect(proposed.caps.dailyAllowance).toBe(25);
    expect(proposed.caps.roundTripCeiling).toBe(A2A_OPEN_DEFAULT_CAPS.roundTripCeiling);
    expect(proposed.caps.turnsPerConversation).toBe(A2A_OPEN_DEFAULT_CAPS.turnsPerConversation);
  });

  it("takes every default when nothing is proposed", () => {
    const proposed = a2aOpenCapsFromProposal(undefined);
    expect(proposed.ok && proposed.caps).toEqual(A2A_OPEN_DEFAULT_CAPS);
  });

  // The inverse of the case above: an agent is held to exactly the ceilings a
  // person is, so it cannot reach a value a person could not have typed.
  it("refuses a proposal a person would have been refused", () => {
    const proposed = a2aOpenCapsFromProposal({ dailyAllowance: A2A_OPEN_CAP_MAXIMA.dailyAllowance + 1 });
    expect(proposed.ok).toBe(false);
  });

  it("cannot reach the nine caps it is not offered", () => {
    // The proposal type has four members, and this is the pin that the other
    // nine are not smuggled through it by a caller that spreads a wider object.
    const proposed = a2aOpenCapsFromProposal({
      dailyAllowance: 10,
      roundTripCeiling: 99,
    } as unknown as Parameters<typeof a2aOpenCapsFromProposal>[0]);
    expect(proposed.ok && proposed.caps.roundTripCeiling).toBe(A2A_OPEN_DEFAULT_CAPS.roundTripCeiling);
  });
});
