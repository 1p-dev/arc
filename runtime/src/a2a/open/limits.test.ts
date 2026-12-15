/**
 * "A share is reusable indefinitely", proved rather than asserted.
 *
 * The operator's ruling of 2026-09-20 is the subject of this file: "the system
 * should allow a share to be re-used indefinitely if needed, for the sandboxed
 * agents.. that's the point", and "a conversation with a person is never ended
 * by the causal-hop bound". Both of those are properties of the pair of
 * functions below plus the durable counter, so both are measured here against
 * the real store rather than argued in a comment.
 *
 * The turn past `TEAM_CHAT_MAX_CAUSAL_HOPS` (500 since 2026-11-21, 100 before)
 * and the 1000th are named explicitly, and 20 was the cap that used to sit under
 * it. A test that stopped at 21 would pass against a build that had quietly kept
 * either number.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import {
  a2aOpenCapMayBeUnlimited,
  a2aOpenLimitMet,
  describeA2aOpenAlwaysOnGuards,
  describeA2aOpenBusinessLimits,
  describeA2aOpenProtections,
  isA2aOpenLimitSet,
} from "./limits.js";
import { openTheLink, startOpenTestHarness, type OpenTestHarness } from "./open.test-helpers.js";
import { acceptA2aOpenTurn, getA2aOpenConversation, getA2aOpenPublication } from "./store.js";
import { A2A_OPEN_DEFAULT_CAPS, A2A_OPEN_SENDS_PER_MINUTE_PER_ADDRESS, type A2aOpenCaps } from "./types.js";

describe("whether a limit bounds anything", () => {
  it("reads null as no limit and a number as a limit", () => {
    expect(isA2aOpenLimitSet(null)).toBe(false);
    expect(isA2aOpenLimitSet(undefined)).toBe(false);
    expect(isA2aOpenLimitSet(20)).toBe(true);
    // ZERO IS A LIMIT, not an absence. An operator who types 0 has said "none
    // at all", and reading it as "unlimited" would be the one inversion that
    // costs money rather than convenience.
    expect(isA2aOpenLimitSet(0)).toBe(true);
    expect(a2aOpenLimitMet(0, 0)).toBe(true);
  });

  it("never reports a limit met when none is set, at any count", () => {
    for (const used of [0, 1, 20, 21, 100, 101, 1_000, 10_000_000]) {
      expect(a2aOpenLimitMet(used, null), String(used)).toBe(false);
    }
  });

  it("reports a limit met on the turn AFTER the allowance, not the one at it", () => {
    // The pair. Without the second half the first passes against a decider that
    // never refuses, and without the first it passes against one that always
    // does.
    expect(a2aOpenLimitMet(19, 20)).toBe(false);
    expect(a2aOpenLimitMet(20, 20)).toBe(true);
    expect(a2aOpenLimitMet(21, 20)).toBe(true);
  });

  it("only lets the three business limits be unlimited", () => {
    for (const key of ["dailyAllowance", "turnsPerConversation", "retentionDays"] as const) {
      expect(a2aOpenCapMayBeUnlimited(key), key).toBe(true);
    }
    for (const key of ["turnsPerMinutePerConversation", "roundTripCeiling", "concurrentStreams"] as const) {
      expect(a2aOpenCapMayBeUnlimited(key), key).toBe(false);
    }
  });
});

describe("what the operator is told is on and off", () => {
  const withLimits: A2aOpenCaps = { ...A2A_OPEN_DEFAULT_CAPS, dailyAllowance: 40, turnsPerConversation: 12 };

  it("names each limit with its number, and each absence in plain words", () => {
    const { on, off } = describeA2aOpenBusinessLimits(withLimits);
    expect(on.join(" ")).toContain("40 turns a day");
    expect(on.join(" ")).toContain("12 turns");
    expect(off.join(" ")).toContain("kept until you delete them");
  });

  it("always says the flood guards are on, whatever the operator chose", () => {
    // The half that stops an operator reading the "off" list and concluding
    // their link has no protection at all.
    for (const caps of [A2A_OPEN_DEFAULT_CAPS, withLimits]) {
      const sentence = describeA2aOpenAlwaysOnGuards(caps);
      // THE NUMBERS SOMETHING ENFORCES, and none of the ones nothing does.
      expect(sentence).toContain(`${A2A_OPEN_SENDS_PER_MINUTE_PER_ADDRESS} messages a minute`);
      expect(sentence).toContain(`${caps.newConversationsPerHourPerAddress} new conversations an hour`);
      expect(sentence).toContain(`${caps.concurrentStreamsPerAddress} replies open at once`);
      expect(sentence).toContain(`${caps.turnsPerMinute} messages a minute`);
      expect(sentence).toContain(`${caps.newConversationsPerMinute} new conversations a minute`);
      expect(sentence).toContain(`${caps.concurrentStreams} replies open at once`);
      expect(sentence).toContain(`streams up to ${Math.ceil(caps.streamDeadlineMs / 1000)} seconds`);
      expect(sentence).not.toContain("round trips");
    }
    const whole = describeA2aOpenProtections(A2A_OPEN_DEFAULT_CAPS);
    expect(whole).toContain("You chose no limits.");
    expect(whole).toContain("Flood protection is always on");
  });
});

describe("a conversation that never ends, against the real store", () => {
  let harness: OpenTestHarness;

  beforeEach(async () => {
    harness = await startOpenTestHarness({ prefix: "a2a-open-limits-" });
  });

  afterEach(() => {
    harness.dispose();
  });

  // THE RULING, MEASURED. `TEAM_CHAT_MAX_CAUSAL_HOPS` is what the
  // per-conversation turn cap used to be derived from, and 20 was the cap. A
  // visitor's turn past the bound and its 1000th are admitted when nobody set a limit.
  it("admits the turn past the hop bound and the 1000th when no limit is set", async () => {
    await openTheLink(harness);
    const caps = getA2aOpenPublication(harness.publicationId)?.caps;
    expect(caps?.turnsPerConversation).toBeNull();

    const contextKey = "grant-1:visitor-1";
    for (let turn = 1; turn <= 1_000; turn += 1) {
      // THE ACCEPTANCE POINT'S OWN FUNCTION, not a counter beside it: what is
      // measured is the thing the open handler calls before it delivers.
      const verdict = await acceptA2aOpenTurn({ contextKey, publicationId: harness.publicationId });
      // The counter counts past every old ceiling, and nothing refuses.
      expect(verdict, `turn ${turn}`).toEqual({ accepted: true, conversationTurnsUsed: turn });
      if (turn === TEAM_CHAT_MAX_CAUSAL_HOPS + 1) {
        expect(turn).toBeGreaterThan(TEAM_CHAT_MAX_CAUSAL_HOPS);
      }
    }
    // Read off the DATABASE, not from the returned value, which is the only
    // reading that says a thousand turns are durable rather than remembered.
    expect(getA2aOpenConversation(contextKey)?.turnsUsed).toBe(1_000);
  });

  it("refuses at the boundary when the operator DID choose one (the control)", async () => {
    // Without this the case above passes against a build with no limits at all,
    // which is the reading of the ruling that would lose an operator their
    // spend protection entirely.
    await openTheLink(harness, { proposal: { turnsPerConversation: 3 } });
    const caps = getA2aOpenPublication(harness.publicationId)?.caps;
    expect(caps?.turnsPerConversation).toBe(3);

    const contextKey = "grant-1:visitor-2";
    const verdicts: boolean[] = [];
    for (let turn = 1; turn <= 4; turn += 1) {
      verdicts.push((await acceptA2aOpenTurn({ contextKey, publicationId: harness.publicationId })).accepted);
    }
    expect(verdicts).toEqual([true, true, true, false]);
    // And the refused fourth was not counted: a met limit spends nothing.
    expect(getA2aOpenConversation(contextKey)?.turnsUsed).toBe(3);
  });

  it("keeps the count across a restart, so the limit is not reset by one", async () => {
    // The durable half. An in-memory count would let a conversation take its
    // whole allowance again after every gateway restart, which is the defect
    // the chunk A review named as A1.
    await openTheLink(harness, { proposal: { turnsPerConversation: 5 } });
    const contextKey = "grant-1:visitor-3";
    await acceptA2aOpenTurn({ contextKey, publicationId: harness.publicationId });
    await acceptA2aOpenTurn({ contextKey, publicationId: harness.publicationId });
    harness.env.restart();
    expect(getA2aOpenConversation(contextKey)?.turnsUsed).toBe(2);
  });
});
