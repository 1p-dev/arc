/**
 * The capture ticket store on its own (lane vault-field): minting and reuse,
 * staging without promotion, the take that binds a ticket to its card, field,
 * session, round and revision, single use, expiry, and the discards. Values
 * are obvious placeholders; nothing here is a credential shape.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CARD_VAULT_TICKET_ID_PATTERN,
  CardVaultTickets,
  getCardVaultTickets,
  isCardVaultTicket,
} from "./vault-tickets.js";

const SCOPE = { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", sessionKey: "agent:main:main", round: 1, revision: 1 };
const HOUR = 60 * 60 * 1000;
const PLACEHOLDER = "not-a-real-secret-0000";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function bytes(text: string): Buffer {
  return Buffer.from(text, "utf8");
}

afterEach(() => {
  vi.useRealTimers();
});

describe("minting", () => {
  it("mints one ticket per vault field, public id and secret apart, and returns the same ones on the next read", () => {
    const c = clock();
    const tickets = new CardVaultTickets({ now: c.now });
    const first = tickets.issue(SCOPE, ["stripe_key", "stripe_secret"], HOUR);
    expect(first.map((grant) => grant.name)).toEqual(["stripe_key", "stripe_secret"]);
    for (const grant of first) {
      expect(grant.ticketId).toMatch(CARD_VAULT_TICKET_ID_PATTERN);
      expect(grant.ticket.startsWith(`card:${grant.ticketId}.`)).toBe(true);
      expect(grant.ticket.length).toBe("card:".length + 23 + 1 + 43);
      expect(grant.path).toBe(`/__vault/${grant.name}`);
      expect(grant.expiresAt).toBe(c.now() + HOUR);
      expect(isCardVaultTicket(grant.ticket)).toBe(true);
    }
    expect(new Set(first.map((grant) => grant.ticketId)).size).toBe(2);
    expect(tickets.issue(SCOPE, ["stripe_key", "stripe_secret"], HOUR)).toEqual(first);
  });

  it("mints anew for a later revision, a later round, an expired ticket and a used one", () => {
    const c = clock();
    const tickets = new CardVaultTickets({ now: c.now });
    const [original] = tickets.issue(SCOPE, ["k"], HOUR);
    const [revised] = tickets.issue({ ...SCOPE, revision: 2 }, ["k"], HOUR);
    expect(revised.ticketId).not.toBe(original.ticketId);
    const [nextRound] = tickets.issue({ ...SCOPE, round: 2, revision: 3 }, ["k"], HOUR);
    expect(nextRound.ticketId).not.toBe(revised.ticketId);
    c.advance(HOUR);
    const [fresh] = tickets.issue({ ...SCOPE, round: 2, revision: 3 }, ["k"], HOUR);
    expect(fresh.ticketId).not.toBe(nextRound.ticketId);
    expect(tickets.stage(fresh.ticket, bytes(PLACEHOLDER), { persist: false }).ok).toBe(true);
    expect(tickets.take(fresh.ticketId, { ...SCOPE, round: 2, revision: 3, name: "k" }).ok).toBe(true);
    const [afterUse] = tickets.issue({ ...SCOPE, round: 2, revision: 3 }, ["k"], HOUR);
    expect(afterUse.ticketId).not.toBe(fresh.ticketId);
    expect(tickets.size.tickets).toBe(1);
  });

  it("makes room by dropping the oldest ticket that holds nothing staged, and never one that does", () => {
    const c = clock();
    const tickets = new CardVaultTickets({ now: c.now, maxTickets: 2 });
    const [a] = tickets.issue(SCOPE, ["a"], HOUR);
    c.advance(1);
    const [b] = tickets.issue(SCOPE, ["b"], HOUR);
    tickets.stage(b.ticket, bytes(PLACEHOLDER), { persist: false });
    const [c1] = tickets.issue(SCOPE, ["c"], HOUR);
    expect(c1).toBeTruthy();
    expect(tickets.stage(a.ticket, bytes(PLACEHOLDER), { persist: false })).toMatchObject({
      ok: false,
      reason: "ticket_invalid",
    });
    // Both left hold staged values or are newer: b is kept, c was minted.
    tickets.stage(c1.ticket, bytes(PLACEHOLDER), { persist: false });
    expect(tickets.issue(SCOPE, ["d"], HOUR)).toEqual([]);
    expect(tickets.size).toEqual({ tickets: 2, staged: 2 });
  });

  it("is one store per process, created on first use", () => {
    expect(getCardVaultTickets()).toBe(getCardVaultTickets());
  });
});

describe("staging", () => {
  it("holds a copy of the value against the ticket, replaces it on a second staging, and answers without the value", () => {
    const c = clock();
    const tickets = new CardVaultTickets({ now: c.now, stagedTtlMs: 120_000 });
    const [grant] = tickets.issue(SCOPE, ["k"], HOUR);
    const posted = bytes(PLACEHOLDER);
    const result = tickets.stage(grant.ticket, posted, { persist: true });
    expect(result).toEqual({ ok: true, ticketId: grant.ticketId, name: "k", expiresAt: c.now() + 120_000 });
    expect(JSON.stringify(result)).not.toContain(PLACEHOLDER);
    // The route zeroes its own buffer; the staged copy is unaffected.
    posted.fill(0);
    expect(tickets.stage(grant.ticket, bytes("second-placeholder"), { persist: false }).ok).toBe(true);
    expect(tickets.size.staged).toBe(1);
    const taken = tickets.take(grant.ticketId, { ...SCOPE, name: "k" });
    expect(taken.ok && taken.material.toString("utf8")).toBe("second-placeholder");
    expect(taken.ok && taken.persist).toBe(false);
  });

  it("never stages past the ticket's own expiry", () => {
    const c = clock();
    const tickets = new CardVaultTickets({ now: c.now, stagedTtlMs: 120_000 });
    const [grant] = tickets.issue(SCOPE, ["k"], 30_000);
    const result = tickets.stage(grant.ticket, bytes(PLACEHOLDER), { persist: false });
    expect(result.ok && result.expiresAt).toBe(c.now() + 30_000);
  });

  it("refuses a ticket it never minted, a forged secret, a used ticket and an expired one", () => {
    const c = clock();
    const tickets = new CardVaultTickets({ now: c.now });
    const [grant] = tickets.issue(SCOPE, ["k"], HOUR);
    const forged = `card:${grant.ticketId}.${"A".repeat(43)}`;
    expect(tickets.stage(forged, bytes(PLACEHOLDER), { persist: false })).toMatchObject({
      ok: false,
      reason: "ticket_invalid",
    });
    expect(tickets.stage("card:vt_bbbbbbbbbbbbbbbbbbbb.xyz", bytes(PLACEHOLDER), { persist: false })).toMatchObject({
      ok: false,
      reason: "ticket_invalid",
    });
    expect(tickets.stage(grant.ticketId, bytes(PLACEHOLDER), { persist: false })).toMatchObject({
      ok: false,
      reason: "ticket_invalid",
    });
    // Control on the same ticket: the real one stages.
    expect(tickets.stage(grant.ticket, bytes(PLACEHOLDER), { persist: false }).ok).toBe(true);
    expect(tickets.take(grant.ticketId, { ...SCOPE, name: "k" }).ok).toBe(true);
    expect(tickets.stage(grant.ticket, bytes(PLACEHOLDER), { persist: false })).toMatchObject({
      ok: false,
      reason: "ticket_used",
    });
    const [other] = tickets.issue({ ...SCOPE, uiId: "ui_cccccccccccccccccccc" }, ["k"], HOUR);
    c.advance(HOUR);
    expect(tickets.stage(other.ticket, bytes(PLACEHOLDER), { persist: false })).toMatchObject({
      ok: false,
      reason: "ticket_expired",
    });
  });

  it("caps how many values wait at once", () => {
    const tickets = new CardVaultTickets({ maxStaged: 1 });
    const [a, b] = tickets.issue(SCOPE, ["a", "b"], HOUR);
    expect(tickets.stage(a.ticket, bytes(PLACEHOLDER), { persist: false }).ok).toBe(true);
    expect(tickets.stage(b.ticket, bytes(PLACEHOLDER), { persist: false })).toMatchObject({
      ok: false,
      reason: "too_many",
    });
    // Restaging the one already waiting is not a second value.
    expect(tickets.stage(a.ticket, bytes(PLACEHOLDER), { persist: false }).ok).toBe(true);
  });

  it("zeroes a staged value when it expires, by the clock and by its own timer", () => {
    vi.useFakeTimers();
    const c = clock();
    const tickets = new CardVaultTickets({ now: c.now, stagedTtlMs: 120_000 });
    const [a, b] = tickets.issue(SCOPE, ["a", "b"], HOUR);
    tickets.stage(a.ticket, bytes(PLACEHOLDER), { persist: false });
    c.advance(120_000);
    expect(tickets.take(a.ticketId, { ...SCOPE, name: "a" })).toMatchObject({ ok: false, reason: "not_staged" });
    tickets.stage(b.ticket, bytes(PLACEHOLDER), { persist: false });
    expect(tickets.size.staged).toBe(1);
    vi.advanceTimersByTime(120_000);
    expect(tickets.size.staged).toBe(0);
  });
});

describe("taking a staged value for promotion", () => {
  function staged() {
    const c = clock();
    const tickets = new CardVaultTickets({ now: c.now });
    const [grant] = tickets.issue(SCOPE, ["stripe_key"], HOUR);
    tickets.stage(grant.ticket, bytes(PLACEHOLDER), { persist: true });
    return { c, tickets, grant };
  }

  it("hands out the value once and marks the ticket used", () => {
    const { tickets, grant } = staged();
    const taken = tickets.take(grant.ticketId, { ...SCOPE, name: "stripe_key" });
    expect(taken).toMatchObject({ ok: true, ticketId: grant.ticketId, name: "stripe_key", persist: true });
    expect(taken.ok && taken.material.toString("utf8")).toBe(PLACEHOLDER);
    expect(tickets.take(grant.ticketId, { ...SCOPE, name: "stripe_key" })).toMatchObject({
      ok: false,
      reason: "ticket_used",
    });
    expect(tickets.size.staged).toBe(0);
  });

  it.each([
    ["wrong card", { uiId: "ui_dddddddddddddddddddd" }, "wrong_card"],
    ["wrong field", { name: "stripe_secret" }, "wrong_field"],
    ["wrong session", { sessionKey: "agent:main:other" }, "wrong_session"],
    ["a later revision", { revision: 2 }, "stale_card"],
    ["a later round", { round: 2 }, "stale_card"],
  ])("refuses %s and leaves nothing to take", (_label, change, reason) => {
    const { tickets, grant } = staged();
    expect(tickets.take(grant.ticketId, { ...SCOPE, name: "stripe_key", ...change })).toMatchObject({
      ok: false,
      reason,
    });
    if (reason !== "stale_card") {
      // Control: the right press still takes it, so the refusal was about the binding.
      expect(tickets.take(grant.ticketId, { ...SCOPE, name: "stripe_key" }).ok).toBe(true);
    }
  });

  it("refuses an expired ticket, an unknown id and a ticket with nothing staged", () => {
    const { c, tickets, grant } = staged();
    expect(tickets.take("vt_eeeeeeeeeeeeeeeeeeee", { ...SCOPE, name: "stripe_key" })).toMatchObject({
      ok: false,
      reason: "ticket_invalid",
    });
    expect(tickets.take(grant.ticket, { ...SCOPE, name: "stripe_key" })).toMatchObject({
      ok: false,
      reason: "ticket_invalid",
    });
    const [empty] = tickets.issue(SCOPE, ["other"], HOUR);
    expect(tickets.take(empty.ticketId, { ...SCOPE, name: "other" })).toMatchObject({
      ok: false,
      reason: "not_staged",
    });
    c.advance(HOUR);
    expect(tickets.take(grant.ticketId, { ...SCOPE, name: "stripe_key" })).toMatchObject({
      ok: false,
      reason: "ticket_expired",
    });
  });
});

describe("discarding", () => {
  it("zeroes a card's staged values on a refused press and keeps its tickets", () => {
    const tickets = new CardVaultTickets();
    const [grant] = tickets.issue(SCOPE, ["k"], HOUR);
    const [other] = tickets.issue({ ...SCOPE, uiId: "ui_ffffffffffffffffffff" }, ["k"], HOUR);
    tickets.stage(grant.ticket, bytes(PLACEHOLDER), { persist: false });
    tickets.stage(other.ticket, bytes(PLACEHOLDER), { persist: false });
    expect(tickets.discardStaged(SCOPE.uiId)).toBe(1);
    expect(tickets.size).toEqual({ tickets: 2, staged: 1 });
    expect(tickets.stage(grant.ticket, bytes(PLACEHOLDER), { persist: false }).ok).toBe(true);
  });

  it("drops a card's tickets when it is dismissed, answered or reopened, and keeps them while it is open or pending", () => {
    const tickets = new CardVaultTickets();
    const [grant] = tickets.issue(SCOPE, ["k"], HOUR);
    tickets.stage(grant.ticket, bytes(PLACEHOLDER), { persist: false });
    expect(tickets.settleCard({ ...SCOPE, state: "pending" })).toBe(0);
    expect(tickets.settleCard({ ...SCOPE, state: "open" })).toBe(0);
    expect(tickets.size).toEqual({ tickets: 1, staged: 1 });
    expect(tickets.settleCard({ ...SCOPE, state: "closed" })).toBe(1);
    expect(tickets.size).toEqual({ tickets: 0, staged: 0 });
    expect(tickets.stage(grant.ticket, bytes(PLACEHOLDER), { persist: false })).toMatchObject({
      ok: false,
      reason: "ticket_invalid",
    });

    const [again] = tickets.issue(SCOPE, ["k"], HOUR);
    tickets.stage(again.ticket, bytes(PLACEHOLDER), { persist: false });
    // A reopen: open again, one round on.
    expect(tickets.settleCard({ ...SCOPE, round: 2, revision: 2, state: "open" })).toBe(1);
    expect(tickets.size).toEqual({ tickets: 0, staged: 0 });

    tickets.issue(SCOPE, ["k"], HOUR);
    expect(tickets.settleCard({ ...SCOPE, state: "answered" })).toBe(1);
  });

  it("drops a session's tickets when the session goes or is rebuilt", () => {
    const tickets = new CardVaultTickets();
    tickets.issue(SCOPE, ["k"], HOUR);
    tickets.issue({ ...SCOPE, uiId: "ui_gggggggggggggggggggg", sessionKey: "agent:main:other" }, ["k"], HOUR);
    expect(tickets.dropWhere({ sessionKey: SCOPE.sessionKey })).toBe(1);
    expect(tickets.size.tickets).toBe(1);
  });
});
