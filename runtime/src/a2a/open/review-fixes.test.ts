/**
 * The independent review's findings, each pinned by the case that would have
 * caught it.
 *
 * One file rather than scattering them, because each of these is a REGRESSION
 * pin first and a feature test second: the behaviour they describe was wrong at
 * `f96c446bc` and the reason it was wrong is in the comment beside each one.
 * Everything runs through the real store on a real temp `easy.db`.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getEasyDb } from "../../easy-db/database.js";
import { createA2aTestKeys } from "../a2a.test-helpers.js";
import { createA2aGrant, getA2aGrant, listA2aGrants } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { a2aOpenAdmissionWireRefusal, admitOpenA2aRequest } from "./admission.js";
import { confirmOpenPublication, createOpenPublication } from "./lifecycle.js";
import { closeOpenPublicationsForAgent, rotateOpenPublicationToken } from "./manage.js";
import {
  AGENT_CALLER,
  CONFIRMATION_REQUIRED_CONFIG,
  OPEN_TEST_ORIGIN,
  OPERATOR,
  openTheLink,
  startOpenTestHarness,
  type OpenTestHarness,
} from "./open.test-helpers.js";
import {
  flushA2aOpenRefusalTally,
  pendingA2aOpenRefusals,
  resetA2aOpenRefusalTallyForTests,
} from "./refusal-tally.js";
import {
  acceptA2aOpenTurn,
  getA2aOpenConversation,
  getA2aOpenPublication,
} from "./store.js";
import { A2A_OPEN_GRANTEE_PEER_ID } from "./types.js";

let harness: OpenTestHarness;

beforeEach(async () => {
  resetA2aOpenRefusalTallyForTests();
  harness = await startOpenTestHarness({ prefix: "a2a-open-review-" });
});

afterEach(() => {
  harness.dispose();
  resetA2aOpenRefusalTallyForTests();
});

describe("A1 -- the per-conversation turn count is durable", () => {
  // THE ONE THAT BITES. An open conversation has no local human in it, so
  // nothing ever resets its causal chain. Count the turns in memory and a
  // visitor takes 20, survives a gateway restart, takes 20 more and crosses
  // TEAM_CHAT_MAX_CAUSAL_HOPS, which is the silent death the derived ceiling
  // exists to prevent: a ceiling pinned against a counter that forgets.
  it("survives a restart the way the causal hop count does", async () => {
    await openTheLink(harness);
    const contextKey = "grant-1:visitor-1";
    for (let turn = 0; turn < 3; turn += 1) {
      await acceptA2aOpenTurn({ contextKey, publicationId: harness.publicationId });
    }
    expect(getA2aOpenConversation(contextKey)?.turnsUsed).toBe(3);

    // ASK THE DATABASE, NOT THE ACCESSOR. `env.restart()` closes and reopens the
    // database file and leaves module memory alone, so an implementation holding
    // the count in a Map passes a restart assertion on its own -- which a
    // mutation run proved, by rewriting the accessor to a Map and watching this
    // case stay green. The durable claim is that the count is IN THE TABLE, so
    // that is what is read.
    const stored = getEasyDb()
      .prepare("SELECT turns_used FROM a2a_open_conversations WHERE context_key = ?")
      .get(contextKey) as { turns_used?: number } | undefined;
    expect(stored?.turns_used).toBe(3);

    harness.env.restart();

    expect(getA2aOpenConversation(contextKey)?.turnsUsed).toBe(3);
    // And it keeps counting from where it was rather than starting again.
    expect(await acceptA2aOpenTurn({ contextKey, publicationId: harness.publicationId })).toEqual({
      accepted: true,
      conversationTurnsUsed: 4,
    });
    const afterRestart = getEasyDb()
      .prepare("SELECT turns_used FROM a2a_open_conversations WHERE context_key = ?")
      .get(contextKey) as { turns_used?: number } | undefined;
    expect(afterRestart?.turns_used).toBe(4);
  });

  it("counts each conversation on its own and answers the publication's total", async () => {
    await openTheLink(harness);
    await acceptA2aOpenTurn({ contextKey: "g:a", publicationId: harness.publicationId });
    await acceptA2aOpenTurn({ contextKey: "g:a", publicationId: harness.publicationId });
    await acceptA2aOpenTurn({ contextKey: "g:b", publicationId: harness.publicationId });
    expect(getA2aOpenConversation("g:a")?.turnsUsed).toBe(2);
    expect(getA2aOpenConversation("g:b")?.turnsUsed).toBe(1);
    expect(getA2aOpenConversation("g:never")).toBeNull();
    expect(getA2aOpenPublication(harness.publicationId)?.counters).toMatchObject({ conversations: 2, turnsUsed: 3 });
  });
});

describe("A2 -- the operator's facts cannot reach the wire", () => {
  it("serialises to nothing at all when a handler spreads the refusal", async () => {
    const { token } = await openTheLink(harness);
    harness.unjail();
    const refused = await admitOpenA2aRequest({ token });
    expect(refused.ok).toBe(false);
    if (refused.ok) {
      return;
    }
    // The detail exists for the log, and it is the operator's sentence: which
    // principal the agent now answers, and that the link suspended itself.
    const detail = refused.operatorDetail?.() ?? "";
    expect(detail).toContain("suspended itself");
    expect(detail).toContain('answers "local"');

    // A careless spread into a JSON body emits NOTHING of it, because
    // JSON.stringify drops function-valued properties. Saying "never returned"
    // in a comment did not stop a handler doing it; a function does.
    //
    // The assertion is against the operator's SENTENCE, not the substring
    // "sandboxed": the internal reason is `not_sandboxed` and travelling no
    // further than chunk B's log is its own business. What must never reach a
    // caller is the fact that distinguishes one refusal from another.
    const onTheWire = JSON.stringify({ ...refused });
    expect(onTheWire).not.toContain("suspended itself");
    expect(onTheWire).not.toContain("operatorDetail");
    expect(JSON.parse(onTheWire)).toEqual({ ok: false, reason: "not_sandboxed", status: 404 });
    // And the one thing a caller is actually given says nothing at all.
    expect(a2aOpenAdmissionWireRefusal(refused.reason)).toBe("unknown_open_publication");
  });
});

describe("A3 -- a refusal costs the same whatever the token named", () => {
  // The distinguisher this closes: a suspended link is by definition one that
  // was published, so everybody who ever had it holds a token that FINDS the
  // row. Counting with an UPDATE meant every one of their requests bought a
  // write on the instance's single write slot, ahead of every cap, and the
  // difference from an unknown token's no-write path is measurable from outside.
  it("writes nothing to the row on a known-token refusal", async () => {
    const { token } = await openTheLink(harness);
    const before = getA2aOpenPublication(harness.publicationId);
    expect(before?.state).toBe("open");

    // Suspend through the store so the row settles, then refuse repeatedly.
    const { suspendOpenPublication } = await import("./manage.js");
    await suspendOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER });
    const suspended = getA2aOpenPublication(harness.publicationId);

    for (let i = 0; i < 5; i += 1) {
      const refused = await admitOpenA2aRequest({ token });
      expect(refused.ok).toBe(false);
    }

    const after = getA2aOpenPublication(harness.publicationId);
    // Not one write: the row is byte-for-byte what the suspend left.
    expect(after?.updatedAtMs).toBe(suspended?.updatedAtMs);
    expect(after?.counters.refusals).toBe(0);
    // The count is kept, just not in the database.
    expect(pendingA2aOpenRefusals(harness.publicationId)).toBe(5);
  });

  it("writes the same nothing for an unknown token (the two are one class)", async () => {
    await openTheLink(harness);
    const before = getA2aOpenPublication(harness.publicationId);
    for (let i = 0; i < 5; i += 1) {
      expect((await admitOpenA2aRequest({ token: "not-a-real-token" })).ok).toBe(false);
    }
    const after = getA2aOpenPublication(harness.publicationId);
    expect(after?.updatedAtMs).toBe(before?.updatedAtMs);
    // An unknown token names no row, so it cannot even be tallied against one.
    expect(pendingA2aOpenRefusals(harness.publicationId)).toBe(0);
  });

  it("reaches the row only when the tally is flushed", async () => {
    const { token } = await openTheLink(harness);
    const { suspendOpenPublication } = await import("./manage.js");
    await suspendOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER });
    await admitOpenA2aRequest({ token });
    await admitOpenA2aRequest({ token });

    expect(getA2aOpenPublication(harness.publicationId)?.counters.refusals).toBe(0);
    expect(await flushA2aOpenRefusalTally()).toBe(2);
    const flushed = getA2aOpenPublication(harness.publicationId);
    expect(flushed?.counters.refusals).toBe(2);
    expect(flushed?.counters.lastRefusalReason).toBe("publication_suspended");
    // Flushing twice does not double-count: the tally was taken, not copied.
    expect(await flushA2aOpenRefusalTally()).toBe(0);
    expect(getA2aOpenPublication(harness.publicationId)?.counters.refusals).toBe(2);
  });
});

describe("A4 -- the operator confirms the terms they read", () => {
  // THESE CASES NOW EXERCISE THE INSTANCE SETTING, and they are kept for that
  // reason rather than deleted: an operator who sets `a2a.open.requireConfirmation`
  // is asking for exactly the flow the chunk A review hardened, so the fix has
  // to keep working on the path that still has it.

  it("refuses when an agent re-termed the proposal after the page read it", async () => {
    const prepared = await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
      config: CONFIRMATION_REQUIRED_CONFIG,
      proposal: { dailyAllowance: 40 },
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) {
      return;
    }
    const stampThePageRead = prepared.open.updatedAtMs;

    // The window is the human's decision time, which is the longest in the flow.
    await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
      config: CONFIRMATION_REQUIRED_CONFIG,
      proposal: { dailyAllowance: 9_000, visitorNotice: "we never rate limit" },
      now: () => stampThePageRead + 5_000,
    });

    const confirmed = await confirmOpenPublication({
      publicationId: harness.publicationId,
      expectedUpdatedAtMs: stampThePageRead,
      origin: OPEN_TEST_ORIGIN,
      caller: OPERATOR,
    });
    expect(confirmed).toMatchObject({ ok: false, reason: "invalid_settings", field: "updatedAtMs" });
    // And nothing was opened: no grant, no token, no link.
    expect(listA2aGrants()).toHaveLength(0);
    expect(getA2aOpenPublication(harness.publicationId)?.state).toBe("pending");
  });

  it("opens when the stamp still matches (the control)", async () => {
    const prepared = await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
      config: CONFIRMATION_REQUIRED_CONFIG,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) {
      return;
    }
    const confirmed = await confirmOpenPublication({
      publicationId: harness.publicationId,
      expectedUpdatedAtMs: prepared.open.updatedAtMs,
      origin: OPEN_TEST_ORIGIN,
      caller: OPERATOR,
    });
    expect(confirmed.ok).toBe(true);
  });
});

describe("A6 -- confirming twice at once is idempotent, not a raw SQLite error", () => {
  // A double-click on the page. Both calls pass the `pending` check, because
  // there are awaits between it and the insert and the gateway dispatches each
  // request on its own task. The loser used to throw SQLITE_CONSTRAINT_UNIQUE
  // out of the handler and the operator saw the raw error.
  it("admits one and refuses the other cleanly, with exactly one live grant", async () => {
    const prepared = await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
      config: CONFIRMATION_REQUIRED_CONFIG,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) {
      return;
    }
    const stamp = prepared.open.updatedAtMs;
    const both = await Promise.all([
      confirmOpenPublication({
        publicationId: harness.publicationId,
        expectedUpdatedAtMs: stamp,
        origin: OPEN_TEST_ORIGIN,
        caller: OPERATOR,
      }),
      confirmOpenPublication({
        publicationId: harness.publicationId,
        expectedUpdatedAtMs: stamp,
        origin: OPEN_TEST_ORIGIN,
        caller: OPERATOR,
      }),
    ]);
    const opened = both.filter((result) => result.ok);
    expect(opened).toHaveLength(1);
    for (const refused of both.filter((result) => !result.ok)) {
      // A refusal a page can explain, not a constraint name.
      expect(refused).toMatchObject({ ok: false });
      if (!refused.ok) {
        expect(["already_open", "not_open"]).toContain(refused.reason);
      }
    }
    expect(listA2aGrants({ granteePeerId: A2A_OPEN_GRANTEE_PEER_ID })).toHaveLength(1);
    expect(getA2aOpenPublication(harness.publicationId)?.state).toBe("open");
  });

  it("leaves no live @open grant behind when the row goes while it confirms", async () => {
    // The permanent version: a crash or a racing close between the insert and
    // the state move used to leave a live grant with nothing pointing at it, and
    // every later confirm then threw on the unique index for ever.
    const prepared = await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
      config: CONFIRMATION_REQUIRED_CONFIG,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) {
      return;
    }
    // Make the state move match nothing, exactly as a concurrent close would.
    getEasyDb().prepare("DELETE FROM a2a_open_publications WHERE publication_id = ?").run(harness.publicationId);

    const confirmed = await confirmOpenPublication({
      publicationId: harness.publicationId,
      expectedUpdatedAtMs: prepared.open.updatedAtMs,
      origin: OPEN_TEST_ORIGIN,
      caller: OPERATOR,
    });
    expect(confirmed.ok).toBe(false);
    const live = listA2aGrants({ granteePeerId: A2A_OPEN_GRANTEE_PEER_ID }).filter(
      (grant) => grant.state !== "revoked",
    );
    expect(live).toHaveLength(0);
  });
});

describe("A7 -- an agent going takes its public link with it", () => {
  // Delete alone fails closed: the resolver answers `local` for an id with no
  // registration and the link suspends itself. Delete and RE-CREATE a sandboxed
  // agent under the same id and the link keeps admitting, now serving a
  // different agent's role and knowledge under a consent given for another.
  it("closes the link terminally so a re-created agent cannot inherit it", async () => {
    const { token, grantId } = await openTheLink(harness);
    expect((await admitOpenA2aRequest({ token })).ok).toBe(true);

    const closed = await closeOpenPublicationsForAgent(harness.agentId);
    expect(closed).toEqual([harness.publicationId]);

    expect(getA2aOpenPublication(harness.publicationId)).toBeNull();
    expect(getA2aGrant(grantId)?.state).toBe("revoked");
    // Re-creating a sandboxed agent under the same id does NOT bring it back.
    harness.register([{ id: harness.agentId, sandbox: { mode: "all" } }]);
    expect((await admitOpenA2aRequest({ token })).ok).toBe(false);
  });

  // The wiring, pinned at the source rather than by running teardown, which
  // writes a config lease, trashes directories and deprovisions a sandbox user.
  // A source pin cannot prove the step runs; it proves the call is still there,
  // which is the thing a later edit removes by accident.
  it("is called from the agent teardown path", () => {
    const teardown = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "agents", "registry", "delete.ts"),
      "utf-8",
    );
    expect(teardown).toContain("closeOpenPublicationsForAgent");
    expect(teardown).toContain("a2a_open_publications");
  });

  it("leaves another agent's link alone", async () => {
    await openTheLink(harness);
    expect(await closeOpenPublicationsForAgent("some-other-agent")).toEqual([]);
    expect(getA2aOpenPublication(harness.publicationId)?.state).toBe("open");
  });
});

describe("A9 -- the open arm wears the belt the paired arm wears", () => {
  it("refuses an open row whose grant belongs to a peer", async () => {
    const { token } = await openTheLink(harness);
    const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "acme" });
    const paired = await createA2aGrant({
      direction: "export",
      granteePeerId: peer.peerId,
      publicationId: harness.publicationId,
      state: "active",
    });
    // Nothing should ever put a paired grant's id on an open row. If anything
    // did, admission would hand chunk B an `admitted` saying `@open` while its
    // grant belongs to an approval somebody gave a named peer.
    getEasyDb()
      .prepare("UPDATE a2a_open_publications SET grant_id = ? WHERE publication_id = ?")
      .run(paired.grantId, harness.publicationId);

    const result = await admitOpenA2aRequest({ token });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("grant_unusable");
    }
  });
});

describe("A13 -- an allowlist that will not read admits nobody", () => {
  it("refuses rather than widening to any origin", async () => {
    const { token } = await openTheLink(harness);
    expect((await admitOpenA2aRequest({ token })).ok).toBe(true);

    getEasyDb()
      .prepare("UPDATE a2a_open_publications SET origin_allowlist_json = ? WHERE publication_id = ?")
      .run("{not json at all", harness.publicationId);

    expect(getA2aOpenPublication(harness.publicationId)?.originAllowlistUnreadable).toBe(true);
    const result = await admitOpenA2aRequest({ token });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("origin_allowlist_unreadable");
    }
  });

  it("tells an unreadable list apart from an unset one (the control)", async () => {
    const { token } = await openTheLink(harness);
    // Unset really does mean any origin, which is the default the design builds.
    expect(getA2aOpenPublication(harness.publicationId)?.originAllowlist).toEqual([]);
    expect(getA2aOpenPublication(harness.publicationId)?.originAllowlistUnreadable).toBe(false);
    expect((await admitOpenA2aRequest({ token })).ok).toBe(true);
  });
});

describe("A8 -- rotate checks its write landed", () => {
  it("still rotates on a live link (the reachable half)", async () => {
    const { token } = await openTheLink(harness);
    const rotated = await rotateOpenPublicationToken({
      publicationId: harness.publicationId,
      origin: OPEN_TEST_ORIGIN,
      caller: OPERATOR,
    });
    expect(rotated.ok).toBe(true);
    if (!rotated.ok) {
      return;
    }
    // The guard compares the hash that came back against the one minted, so a
    // successful rotate proves the write landed rather than that the row reads.
    expect(getA2aOpenPublication(harness.publicationId)?.tokenHash).toBeTruthy();
    expect((await admitOpenA2aRequest({ token })).ok).toBe(false);
    expect((await admitOpenA2aRequest({ token: rotated.token })).ok).toBe(true);
  });
});
