/**
 * The vocabulary, and the three copies in it that have to be pinned.
 *
 * The route prefix is a literal beside its owner, the required principal is a
 * constant beside a comparison that spells the literal, and the per-conversation
 * turn ceiling is derived from a number that lives in another subsystem. Each of
 * those is a place where two spellings could drift in silence, so each gets a
 * case rather than a comment.
 */

import { describe, expect, it } from "vitest";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { A2A_HTTP_ROUTE_PREFIX } from "../pairing/peer-client.js";
import { A2A_OPEN_REQUIRED_PRINCIPAL, resolveA2aOpenEligibility } from "./eligibility.js";
import { A2A_GRANT_BUDGET } from "../transport/grant-budget.js";
import { narrowestA2aOpenLaneWidth, resolveA2aOpenLaneWidth } from "./lane-width.js";
import {
  A2A_OPEN_CAP_BUCKETS,
  A2A_OPEN_CAP_KEYS,
  A2A_OPEN_DEFAULT_LANE_WIDTH,
  A2A_OPEN_CAP_MAXIMA,
  A2A_OPEN_DEFAULT_CAPS,
  A2A_OPEN_GRANTEE_LABEL,
  A2A_OPEN_GRANTEE_PEER_ID,
  A2A_OPEN_GRANT_DIRECTION,
  A2A_OPEN_ROUTE_PREFIX,
  a2aGranteeLabel,
  a2aOpenUrl,
  isA2aOpenGranteePeerId,
} from "./types.js";

describe("the open vocabulary", () => {
  it("keeps the route prefix the same as every other A2A surface", () => {
    // The copy exists so this module is not dragged into the signing transport.
    // This is what stops it becoming a second answer.
    expect(A2A_OPEN_ROUTE_PREFIX).toBe(`${A2A_HTTP_ROUTE_PREFIX}/open`);
    expect(a2aOpenUrl({ origin: "https://acme.example", token: "abc" })).toBe(
      "https://acme.example/__a2a__/open/abc",
    );
  });

  it("opens in the export direction, which is somebody else using one of ours", () => {
    expect(A2A_OPEN_GRANT_DIRECTION).toBe(A2A_INCOMING_GRANT_DIRECTION);
    expect(A2A_OPEN_GRANT_DIRECTION).toBe("export");
  });

  // THE ONE THAT BITES for the whole design: the reserved grantee must not be
  // mistakable for a peer id. Peer ids are UUIDs the store mints, and a UUID
  // cannot begin with an at sign.
  it("reserves a grantee that cannot be a peer id", () => {
    expect(A2A_OPEN_GRANTEE_PEER_ID).toBe("@open");
    expect(A2A_OPEN_GRANTEE_PEER_ID).not.toMatch(/^[0-9a-f-]{36}$/i);
    expect(isA2aOpenGranteePeerId("@open")).toBe(true);
    expect(isA2aOpenGranteePeerId("2b1f0a1e-0000-4000-8000-000000000000")).toBe(false);
    expect(isA2aOpenGranteePeerId("@OPEN")).toBe(false);
  });

  it("labels an open grantee as the link and a peer as the peer", () => {
    expect(a2aGranteeLabel(A2A_OPEN_GRANTEE_PEER_ID, null)).toBe(A2A_OPEN_GRANTEE_LABEL);
    // The inverse, so a rule that always said "the public link" could not pass.
    expect(a2aGranteeLabel("peer-1", { label: "Acme", keyId: "k".repeat(64) })).toBe("Acme");
    expect(a2aGranteeLabel("peer-1", { keyId: "abcdef0123456789" })).toBe("abcdef012345");
    expect(a2aGranteeLabel("peer-1", null)).toBe("a peer");
  });

  it("bounds the per-conversation turn cap BELOW the causal hop limit", () => {
    // Derived rather than chosen. An open conversation has no local human in it,
    // so nothing resets its causal chain and its hop count climbs one per turn;
    // a turn cap at or above the hop bound buys an operator a chat that stops
    // answering for ever with nothing to say why.
    expect(A2A_OPEN_CAP_MAXIMA.turnsPerConversation).toBeLessThan(TEAM_CHAT_MAX_CAUSAL_HOPS);
    expect(A2A_OPEN_DEFAULT_CAPS.turnsPerConversation).toBeLessThan(TEAM_CHAT_MAX_CAUSAL_HOPS);
  });

  it("carries the operator's stated defaults as column values", () => {
    expect(A2A_OPEN_DEFAULT_CAPS.dailyAllowance).toBe(100);
    expect(A2A_OPEN_DEFAULT_CAPS.roundTripCeiling).toBe(12);
    expect(A2A_OPEN_DEFAULT_CAPS.retentionDays).toBe(30);
    expect(A2A_OPEN_DEFAULT_CAPS.turnsPerConversation).toBe(20);
    expect(A2A_OPEN_DEFAULT_CAPS.streamDeadlineMs).toBe(120_000);
  });

  it("gives every cap a default and a ceiling, with no key left behind", () => {
    // The key list is what the store's column map and the settings validator
    // both iterate, so a cap added to the type and not to the list would be
    // silently unstorable and unvalidatable.
    for (const key of A2A_OPEN_CAP_KEYS) {
      expect(typeof A2A_OPEN_DEFAULT_CAPS[key], key).toBe("number");
      expect(A2A_OPEN_CAP_MAXIMA[key], key).toBeGreaterThanOrEqual(A2A_OPEN_DEFAULT_CAPS[key]);
    }
    expect(Object.keys(A2A_OPEN_DEFAULT_CAPS).toSorted()).toEqual([...A2A_OPEN_CAP_KEYS].toSorted());
    expect(Object.keys(A2A_OPEN_CAP_MAXIMA).toSorted()).toEqual([...A2A_OPEN_CAP_KEYS].toSorted());
  });

  // THE ONE THAT BITES FOR CHUNK C, and it comes from the independent re-review
  // of section 02's chunk B fixes rather than from this lane. The paired budget
  // in `transport/grant-budget.ts` keys on the GRANT, and every visitor to an
  // open publication shares one grant, so reusing it would put every stranger in
  // the world into a single bucket: one abusive caller would exhaust it for
  // every honest visitor and no per-caller bound would exist at all.
  it("keys its caps per conversation and per address, not only per publication", () => {
    const buckets = Object.values(A2A_OPEN_CAP_BUCKETS);
    expect(buckets).toContain("conversation");
    expect(buckets).toContain("address");
    // The conversation is the PRIMARY bucket: it is the per-visitor token an
    // open publication already has, and keying only on the address rate limits
    // carrier-grade NAT three times as often as anything else.
    expect(A2A_OPEN_CAP_BUCKETS.turnsPerConversation).toBe("conversation");
    expect(A2A_OPEN_CAP_BUCKETS.turnsPerMinutePerConversation).toBe("conversation");
    expect(A2A_OPEN_CAP_BUCKETS.newConversationsPerHourPerAddress).toBe("address");
    expect(A2A_OPEN_CAP_BUCKETS.concurrentStreamsPerAddress).toBe("address");
  });

  it("gives every cap a bucket, so none can be enforced on a key nobody chose", () => {
    expect(Object.keys(A2A_OPEN_CAP_BUCKETS).toSorted()).toEqual([...A2A_OPEN_CAP_KEYS].toSorted());
  });

  it("is not the paired per-grant budget, and shares no number with it by accident", () => {
    // Structurally different keys, so a chunk C that reached for the wrong one
    // would not type-check rather than quietly pooling every visitor.
    const paired = Object.keys(A2A_GRANT_BUDGET).toSorted();
    const open = [...A2A_OPEN_CAP_KEYS].toSorted();
    expect(open).not.toEqual(paired);
    expect(paired).not.toContain("turnsPerConversation");
    expect(paired).not.toContain("newConversationsPerHourPerAddress");
  });

  // A5. The lane is GLOBAL, so a width per publication was a second owner by
  // construction, and the obvious reconciliation is the wrong one: largest-wins
  // lets one publication raise a concurrency another operator lowered, which
  // makes every other number in the table a ceiling and this one not one.
  it("keeps the lane width out of the per-publication caps entirely", () => {
    expect(A2A_OPEN_CAP_KEYS as readonly string[]).not.toContain("laneWidth");
    expect(Object.keys(A2A_OPEN_DEFAULT_CAPS)).not.toContain("laneWidth");
    expect(A2A_OPEN_DEFAULT_LANE_WIDTH).toBe(4);
  });

  it("takes the NARROWEST width if several are ever offered, never the widest", () => {
    expect(narrowestA2aOpenLaneWidth([8, 2, 4])).toBe(2);
    // The inverse, which is the defect this exists to prevent.
    expect(narrowestA2aOpenLaneWidth([8, 2, 4])).not.toBe(8);
    // Nothing usable falls back to the conservative default rather than to zero
    // (which would stop every open turn) or to something wide.
    expect(narrowestA2aOpenLaneWidth([])).toBe(A2A_OPEN_DEFAULT_LANE_WIDTH);
    expect(narrowestA2aOpenLaneWidth([0, -1, 1.5])).toBe(A2A_OPEN_DEFAULT_LANE_WIDTH);
  });

  it("clamps a configured width and takes the default for anything out of range", () => {
    expect(resolveA2aOpenLaneWidth({ a2a: { open: { laneWidth: 8 } } })).toBe(8);
    expect(resolveA2aOpenLaneWidth({ a2a: { open: { laneWidth: 0 } } })).toBe(A2A_OPEN_DEFAULT_LANE_WIDTH);
    expect(resolveA2aOpenLaneWidth({ a2a: { open: { laneWidth: 1_000 } } })).toBe(A2A_OPEN_DEFAULT_LANE_WIDTH);
    expect(resolveA2aOpenLaneWidth({ a2a: { open: { laneWidth: 2.5 } } })).toBe(A2A_OPEN_DEFAULT_LANE_WIDTH);
    expect(resolveA2aOpenLaneWidth({})).toBe(A2A_OPEN_DEFAULT_LANE_WIDTH);
  });

  it("asks for exactly the sandboxed principal", () => {
    // The comparison in the resolver spells the literal, because comparing
    // against a value of the union type narrows nothing. This is the pin.
    expect(A2A_OPEN_REQUIRED_PRINCIPAL).toBe("sandboxed");
    expect(resolveA2aOpenEligibility("no-such-agent").principal).toBe("local");
  });
});
