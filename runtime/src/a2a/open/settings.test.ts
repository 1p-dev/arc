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

  // THE ONE THAT BITES, and it reversed on the operator's ruling of 2026-09-20:
  // "a conversation with a person is never ended by the causal-hop bound". A
  // turn cap past the hop bound used to be refused because an open conversation
  // never reset its chain; each visitor message starts a fresh one, so the
  // refusal was protecting against something that does not happen here and was
  // denying an operator a number they are entitled to.
  it("accepts a per-conversation turn cap past the causal hop bound", () => {
    expect(validateA2aOpenSettings({ turnsPerConversation: TEAM_CHAT_MAX_CAUSAL_HOPS }).ok).toBe(true);
    expect(validateA2aOpenSettings({ turnsPerConversation: TEAM_CHAT_MAX_CAUSAL_HOPS + 50 }).ok).toBe(true);
    expect(validateA2aOpenSettings({ turnsPerConversation: 1_000 }).ok).toBe(true);
  });

  it("takes null for the three limits the operator chooses", () => {
    // Null is unlimited, and it is the answer an operator gives when they are
    // asked whether they want the limit and say no.
    for (const key of ["dailyAllowance", "turnsPerConversation", "retentionDays"] as const) {
      const cleared = validateA2aOpenSettings({ [key]: null });
      expect(cleared.ok, key).toBe(true);
      // WRITTEN, not dropped: `undefined` leaves a column alone and `null` turns
      // the limit off, and a validator that collapsed the two would silently
      // ignore an operator's deliberate "no".
      expect(cleared.ok && Object.hasOwn(cleared.patch, key), key).toBe(true);
      expect(cleared.ok && cleared.patch[key], key).toBeNull();
    }
  });

  it("refuses null for a guard, because abuse protection is adjustable and not removable", () => {
    // The inverse of the case above. Without it, a caller could turn off every
    // flood guard on a public endpoint by passing nulls, which is not a choice
    // the ruling gives anybody.
    for (const key of [
      "turnsPerMinutePerConversation",
      "newConversationsPerMinute",
      "roundTripCeiling",
      "concurrentStreams",
      "streamDeadlineMs",
    ] as const) {
      const refused = validateA2aOpenSettings({ [key]: null as unknown as number });
      expect(refused.ok, key).toBe(false);
      if (!refused.ok) {
        expect(refused.rejection.field, key).toBe(key);
      }
    }
  });

  it("refuses zero, a fraction, a negative and a non-number", () => {
    for (const value of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(validateA2aOpenSettings({ dailyAllowance: value }).ok, String(value)).toBe(false);
    }
    expect(validateA2aOpenSettings({ dailyAllowance: "100" as unknown as number }).ok).toBe(false);
    // `null` is the one non-number that IS accepted for a limit, and undefined
    // is not the same thing: it leaves the column alone.
    expect(validateA2aOpenSettings({ dailyAllowance: undefined }).ok).toBe(true);
    expect(
      Object.hasOwn(
        (validateA2aOpenSettings({ dailyAllowance: undefined }) as { patch: object }).patch,
        "dailyAllowance",
      ),
    ).toBe(false);
  });

  it("accepts owner adjustments to newConversationsPerMinute within bounds", () => {
    const adjusted = validateA2aOpenSettings({ newConversationsPerMinute: 30 });
    expect(adjusted.ok && adjusted.patch.newConversationsPerMinute).toBe(30);
    expect(validateA2aOpenSettings({ newConversationsPerMinute: 0 }).ok).toBe(false);
    expect(
      validateA2aOpenSettings({ newConversationsPerMinute: A2A_OPEN_CAP_MAXIMA.newConversationsPerMinute + 1 }).ok,
    ).toBe(false);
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

describe("what the opener may ask for", () => {
  it("fills the nine guards with their defaults", () => {
    const proposed = a2aOpenCapsFromProposal({ dailyAllowance: 25 });
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) {
      return;
    }
    expect(proposed.caps.dailyAllowance).toBe(25);
    expect(proposed.caps.roundTripCeiling).toBe(A2A_OPEN_DEFAULT_CAPS.roundTripCeiling);
    // Unasked, so still unlimited: choosing one limit does not conjure the rest.
    expect(proposed.caps.turnsPerConversation).toBeNull();
  });

  it("opens with no limits when nobody asked for any", () => {
    const proposed = a2aOpenCapsFromProposal(undefined);
    expect(proposed.ok && proposed.caps).toEqual(A2A_OPEN_DEFAULT_CAPS);
    expect(proposed.ok && proposed.caps.dailyAllowance).toBeNull();
    expect(proposed.ok && proposed.caps.retentionDays).toBeNull();
  });

  it("carries an explicit null through to the caps rather than dropping it", () => {
    // The operator was asked and said no. That has to reach the row, and it has
    // to survive a caller that also set one of the others.
    const proposed = a2aOpenCapsFromProposal({ dailyAllowance: null, turnsPerConversation: 50 });
    expect(proposed.ok && proposed.caps.dailyAllowance).toBeNull();
    expect(proposed.ok && proposed.caps.turnsPerConversation).toBe(50);
  });

  // The inverse of the case above: an agent is held to exactly the ceilings a
  // person is, so it cannot reach a value a person could not have typed.
  it("refuses a proposal a person would have been refused", () => {
    const proposed = a2aOpenCapsFromProposal({ dailyAllowance: A2A_OPEN_CAP_MAXIMA.dailyAllowance + 1 });
    expect(proposed.ok).toBe(false);
  });

  it("cannot reach the guards it is not offered", () => {
    // The proposal type has five members, and this is the pin that the guards
    // are not smuggled through it by a caller that spreads a wider object.
    const proposed = a2aOpenCapsFromProposal({
      dailyAllowance: 10,
      roundTripCeiling: 99,
    } as unknown as Parameters<typeof a2aOpenCapsFromProposal>[0]);
    expect(proposed.ok && proposed.caps.roundTripCeiling).toBe(A2A_OPEN_DEFAULT_CAPS.roundTripCeiling);
  });
});
