/**
 * An agent opens a link in one call, and then manages it.
 *
 * Every case here runs through the real store on a real temp `easy.db`, the real
 * authorization the pairing family already uses, and the real principal resolver
 * over real registrations. The only things supplied are the caller kind, which
 * is what a gateway connection or a tool call supplies in production, and an
 * origin, which the gateway resolves from its configured public URL.
 *
 * Two properties are load-bearing and each has its pair. An AGENT may open a
 * link and manage it, which is the operator's ruling, so the cases that used to
 * assert a human-only refusal now assert the opposite and a control beside each
 * keeps them honest. And an agent that stops answering `sandboxed` can never be
 * opened, at open, at confirm, or on resume, so each of those has a case and
 * each has its inverse.
 *
 * THE CONFIRM CLICK IS TESTED AS THE OTHER SIDE OF ONE SWITCH. A test file that
 * only ever opened one way would pass against a build that ignored
 * `a2a.open.requireConfirmation` in either direction, so both helpers are used.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { setA2aPairingNoticeSinkForTests, type A2aPairingNotice } from "../pairing/notices.js";
import { unpublishLocalAgent } from "../pairing/publish.js";
import { revokeA2aGrantForCaller } from "../pairing/revoke.js";
import { listA2aContextsForGrant, openA2aContext } from "../store/contexts.js";
import { createA2aGrant, getA2aGrant, listA2aGrants } from "../store/grants.js";
import { listA2aPeers, upsertA2aPeer } from "../store/peers.js";
import { admitOpenA2aRequest } from "./admission.js";
import { confirmOpenPublication, createOpenPublication } from "./lifecycle.js";
import {
  closeOpenPublication,
  resumeOpenPublication,
  rotateOpenPublicationToken,
  suspendOpenPublication,
  updateOpenPublicationSettings,
} from "./manage.js";
import {
  AGENT_CALLER,
  CONFIRMATION_REQUIRED_CONFIG,
  OPEN_TEST_ORIGIN,
  OPERATOR,
  openTheLink,
  openTheLinkWithConfirmation,
  startOpenTestHarness,
  type OpenTestHarness,
} from "./open.test-helpers.js";
import { getA2aOpenPublication, listA2aOpenPublications } from "./store.js";
import { A2A_OPEN_DEFAULT_CAPS, A2A_OPEN_GRANTEE_PEER_ID } from "./types.js";

let harness: OpenTestHarness;

beforeEach(async () => {
  harness = await startOpenTestHarness({ prefix: "a2a-open-lifecycle-", extraAgents: [{ id: "main" }] });
});

afterEach(() => {
  harness.dispose();
});

describe("opening, in one call and with no approval", () => {
  // THE RULING, and the case that would have failed before it: an AGENT opens a
  // link to the public internet and gets a working address back.
  it("opens the link and hands back an address, for an agent, in one step", async () => {
    const created = await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
      proposal: { dailyAllowance: 40, retentionDays: 7, originAllowlist: ["https://shop.example"] },
    });
    expect(created.ok).toBe(true);
    if (!created.ok || !created.opened) {
      throw new Error("the link did not open in one step");
    }
    expect(created.open.state).toBe("open");
    expect(created.open.grantId).toBeTruthy();
    expect(created.url).toBe(`${OPEN_TEST_ORIGIN}/__a2a__/open/${created.token}`);
    expect(created.open.caps.dailyAllowance).toBe(40);
    expect(created.open.caps.retentionDays).toBe(7);
    // The guards took their defaults, because the opener does not propose them.
    expect(created.open.caps.roundTripCeiling).toBe(A2A_OPEN_DEFAULT_CAPS.roundTripCeiling);
    expect(created.open.originAllowlist).toEqual(["https://shop.example"]);
    // And the address works, through the real admission function.
    expect((await admitOpenA2aRequest({ token: created.token })).ok).toBe(true);
  });

  it("opens with NO business limit when nobody asked for one", async () => {
    // The operator's ruling: "imagine a customer gets cut off because of an
    // arbitrrary limit during a sales call!". A link nobody was asked about has
    // no allowance, no per-conversation turn cap and no retention window.
    const created = await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
    });
    expect(created.ok && created.opened).toBe(true);
    const row = getA2aOpenPublication(harness.publicationId);
    expect(row?.caps.dailyAllowance).toBeNull();
    expect(row?.caps.turnsPerConversation).toBeNull();
    expect(row?.caps.retentionDays).toBeNull();
    // The always-on guards are still numbers, which is the other half of the
    // ruling and the half a careless reading would drop.
    expect(typeof row?.caps.turnsPerMinutePerConversation).toBe("number");
    expect(typeof row?.caps.roundTripCeiling).toBe("number");
  });

  it("writes an explicit null through to the row, and it survives a restart", async () => {
    // "They said no" and "nobody asked" are the same value and must both reach
    // the column: a patch that dropped nulls would leave a default in place.
    await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
      proposal: { dailyAllowance: 500 },
    });
    await updateOpenPublicationSettings({
      publicationId: harness.publicationId,
      settings: { dailyAllowance: null },
      caller: AGENT_CALLER,
    });
    expect(getA2aOpenPublication(harness.publicationId)?.caps.dailyAllowance).toBeNull();
    // Read back off the database rather than out of module memory, which is the
    // only reading that says the NULL was stored rather than merely returned.
    harness.env.restart();
    expect(getA2aOpenPublication(harness.publicationId)?.caps.dailyAllowance).toBeNull();
  });

  it("tells the operator, naming which protections are on and which are off", async () => {
    // The ruling replaces the confirmation card with a notice, so this IS the
    // moment the operator finds out. It carries the agent, the fact that a link
    // exists, and the limits; it never carries the address.
    const seen: A2aPairingNotice[] = [];
    const restore = setA2aPairingNoticeSinkForTests((notice) => seen.push(notice));
    try {
      const created = await createOpenPublication({
        publicationId: harness.publicationId,
        caller: AGENT_CALLER,
        origin: OPEN_TEST_ORIGIN,
        proposal: { dailyAllowance: 40 },
      });
      expect(created.ok && created.opened).toBe(true);
      const opened = seen.filter((notice) => notice.kind === "approved");
      expect(opened).toHaveLength(1);
      const notice = opened[0];
      expect(notice?.kind === "approved" && notice.grantee).toBe("open");
      const detail = notice?.kind === "approved" ? (notice.openedDetail ?? "") : "";
      expect(detail).toContain("40 turns a day");
      // And what is OFF, by name, which is the half an operator cannot infer.
      expect(detail).toContain("a conversation may run as long as it needs to");
      expect(detail).toContain("kept until you delete them");
      // THE ADDRESS IS NOT IN IT. The transcript is a model path.
      if (created.ok && created.opened) {
        expect(JSON.stringify(seen)).not.toContain(created.token);
      }
    } finally {
      restore();
    }
  });

  it("refuses an agent that is not sandboxed, and admits one that is", async () => {
    harness.unjail();
    const refused = await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
    });
    expect(refused).toMatchObject({ ok: false, reason: "not_sandboxed" });
    expect(getA2aOpenPublication(harness.publicationId)).toBeNull();

    // The control. Without it the case above would pass against a function that
    // refuses everybody, which is the whole of what eligibility still decides
    // now that no person is in the way.
    harness.register([{ id: harness.agentId, sandbox: { mode: "all" } }]);
    expect(
      (
        await createOpenPublication({
          publicationId: harness.publicationId,
          caller: AGENT_CALLER,
          origin: OPEN_TEST_ORIGIN,
        })
      ).ok,
    ).toBe(true);
  });

  it("refuses a publication this instance does not have or does not host", async () => {
    expect(
      await createOpenPublication({
        publicationId: "no-such-publication",
        caller: AGENT_CALLER,
        origin: OPEN_TEST_ORIGIN,
      }),
    ).toMatchObject({ ok: false, reason: "unknown_publication" });
  });

  it("refuses without a configured public URL, because there is no address to give", async () => {
    expect(
      await createOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER, origin: null }),
    ).toMatchObject({ ok: false, reason: "no_origin" });
    // Nothing was left behind, so a later open is not refused `already_open` for
    // a row the caller never got an address for.
    expect(getA2aOpenPublication(harness.publicationId)).toBeNull();
  });

  it("refuses to re-open a link that already exists", async () => {
    await openTheLink(harness, { proposal: { dailyAllowance: 55 } });
    const again = await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
      proposal: { dailyAllowance: 9_000 },
    });
    expect(again).toMatchObject({ ok: false, reason: "already_open" });
    // The terms of a live link are not silently re-written by a second open;
    // `open_update` is the honest way to change them.
    expect(getA2aOpenPublication(harness.publicationId)?.caps.dailyAllowance).toBe(55);
  });

  it("holds an agent to the same ceilings a person is held to", async () => {
    const refused = await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
      proposal: { dailyAllowance: 10_000_000 },
    });
    expect(refused).toMatchObject({ ok: false, reason: "invalid_settings", field: "dailyAllowance" });
  });

  it("mints one open grant, with no peer row and no return origin", async () => {
    const { grantId } = await openTheLink(harness);
    const grant = getA2aGrant(grantId);
    expect(grant?.granteePeerId).toBe(A2A_OPEN_GRANTEE_PEER_ID);
    expect(grant?.direction).toBe("export");
    expect(grant?.state).toBe("active");
    // A visitor cannot be called back, pushed to, or given a webhook.
    expect(grant?.returnOrigin).toBeUndefined();
    // Nothing was written to a2a_peers, which is the checkable half of the
    // "no synthetic peer" decision: peer ids are UUIDs the store mints.
    expect(listA2aPeers().some((peer) => peer.peerId === A2A_OPEN_GRANTEE_PEER_ID)).toBe(false);
  });

  // THE ONE THAT BITES for the data model: without the partial unique index two
  // open grants could live on one publication, and revoking "the" grant would
  // leave the other admitting traffic.
  it("admits exactly one live open grant per publication", async () => {
    await openTheLink(harness);
    await expect(
      createA2aGrant({
        direction: "export",
        granteePeerId: A2A_OPEN_GRANTEE_PEER_ID,
        publicationId: harness.publicationId,
        state: "active",
      }),
    ).rejects.toThrow();
    expect(listA2aGrants({ granteePeerId: A2A_OPEN_GRANTEE_PEER_ID })).toHaveLength(1);
  });

  it("hands back the address once and never stores it", async () => {
    const { token, url } = await openTheLink(harness);
    expect(url).toBe(`${OPEN_TEST_ORIGIN}/__a2a__/open/${token}`);
    const row = getA2aOpenPublication(harness.publicationId);
    // Not recoverable from the row: only the hash is written down, so an
    // operator who loses the link rotates rather than reads it back.
    expect(JSON.stringify(row)).not.toContain(token);
    expect(row?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the confirm click, behind its instance setting", () => {
  it("leaves a pending proposal that admits nobody when the setting is on", async () => {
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
    expect(prepared.opened).toBe(false);
    expect(prepared.open.state).toBe("pending");
    expect(prepared.open.grantId).toBeUndefined();
    expect(prepared.open.tokenHash).toBeUndefined();
    // No grant was minted, so there is nothing for anything to admit against.
    expect(listA2aGrants()).toHaveLength(0);
  });

  it("refuses an agent's click and admits a person's", async () => {
    await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
      config: CONFIRMATION_REQUIRED_CONFIG,
    });
    const byAgent = await confirmOpenPublication({
      publicationId: harness.publicationId,
      expectedUpdatedAtMs: getA2aOpenPublication(harness.publicationId)?.updatedAtMs ?? 0,
      origin: OPEN_TEST_ORIGIN,
      caller: AGENT_CALLER,
    });
    expect(byAgent).toMatchObject({ ok: false, reason: "human_confirmation_required" });
    expect(getA2aOpenPublication(harness.publicationId)?.state).toBe("pending");

    const byPerson = await confirmOpenPublication({
      publicationId: harness.publicationId,
      expectedUpdatedAtMs: getA2aOpenPublication(harness.publicationId)?.updatedAtMs ?? 0,
      origin: OPEN_TEST_ORIGIN,
      caller: OPERATOR,
    });
    expect(byPerson.ok).toBe(true);
  });

  it("refuses a click for terms that moved after the page read them", async () => {
    // `expectedUpdatedAtMs`, kept: an agent may still re-term a PENDING proposal,
    // and the window between the page reading it and the click is the human's
    // decision time, which is the longest one in the flow.
    const prepared = await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
      config: CONFIRMATION_REQUIRED_CONFIG,
      proposal: { dailyAllowance: 40 },
    });
    expect(prepared.ok && prepared.opened).toBe(false);
    const stamp = prepared.ok && !prepared.opened ? prepared.open.updatedAtMs : 0;
    await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
      config: CONFIRMATION_REQUIRED_CONFIG,
      proposal: { dailyAllowance: 9_000 - 1 },
      now: () => stamp + 5_000,
    });
    expect(
      await confirmOpenPublication({
        publicationId: harness.publicationId,
        expectedUpdatedAtMs: stamp,
        origin: OPEN_TEST_ORIGIN,
        caller: OPERATOR,
      }),
    ).toMatchObject({ ok: false, reason: "invalid_settings", field: "updatedAtMs" });
    expect(getA2aOpenPublication(harness.publicationId)?.state).toBe("pending");
  });

  it("asks the eligibility question again, because minutes may have passed", async () => {
    await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
      config: CONFIRMATION_REQUIRED_CONFIG,
    });
    harness.unjail();
    const refused = await confirmOpenPublication({
      publicationId: harness.publicationId,
      expectedUpdatedAtMs: getA2aOpenPublication(harness.publicationId)?.updatedAtMs ?? 0,
      origin: OPEN_TEST_ORIGIN,
      caller: OPERATOR,
    });
    expect(refused).toMatchObject({ ok: false, reason: "not_sandboxed" });
    expect(listA2aGrants()).toHaveLength(0);
  });

  it("refuses without a configured public URL, because there is no address to give", async () => {
    await createOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      origin: OPEN_TEST_ORIGIN,
      config: CONFIRMATION_REQUIRED_CONFIG,
    });
    expect(
      await confirmOpenPublication({
        publicationId: harness.publicationId,
        expectedUpdatedAtMs: getA2aOpenPublication(harness.publicationId)?.updatedAtMs ?? 0,
        origin: null,
        caller: OPERATOR,
      }),
    ).toMatchObject({ ok: false, reason: "no_origin" });
  });

  it("refuses a second confirmation of the same proposal", async () => {
    await openTheLinkWithConfirmation(harness);
    expect(
      await confirmOpenPublication({
        publicationId: harness.publicationId,
        expectedUpdatedAtMs: getA2aOpenPublication(harness.publicationId)?.updatedAtMs ?? 0,
        origin: OPEN_TEST_ORIGIN,
        caller: OPERATOR,
      }),
    ).toMatchObject({ ok: false, reason: "already_open" });
  });

  it("opens a working link through the click, exactly as the one-step path does", async () => {
    // The two paths mint through one function, and this is what says so: the
    // address a click produces admits the same way.
    const { token } = await openTheLinkWithConfirmation(harness);
    expect((await admitOpenA2aRequest({ token })).ok).toBe(true);
  });
});

describe("managing a live link", () => {
  it("suspends and resumes, leaving the conversations alone", async () => {
    const { token, grantId } = await openTheLink(harness);
    await openA2aContext({
      grantId,
      role: "server",
      peerContextId: "visitor-1",
      localSessionKey: `agent:${harness.agentId}:a2a:deadbeef`,
      localAgentId: harness.agentId,
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });

    expect((await suspendOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER })).ok).toBe(
      true,
    );
    expect(getA2aOpenPublication(harness.publicationId)?.suspensionReason).toBe("operator");
    expect((await admitOpenA2aRequest({ token })).ok).toBe(false);
    // Suspension is a state on the row, not a revocation, so the conversation
    // is untouched and the grant is still live.
    expect(listA2aContextsForGrant(grantId).map((row) => row.state)).toEqual(["active"]);
    expect(getA2aGrant(grantId)?.state).toBe("active");

    expect((await resumeOpenPublication({ publicationId: harness.publicationId, caller: OPERATOR })).ok).toBe(true);
    expect((await admitOpenA2aRequest({ token })).ok).toBe(true);
    expect(listA2aContextsForGrant(grantId).map((row) => row.state)).toEqual(["active"]);
  });

  it("lets an agent suspend AND resume, which is the ruling", async () => {
    // This case asserted the opposite before 2026-09-20: resume was human-only
    // so that an agent could not undo an operator's safety act. The operator
    // overruled it -- an agent may "suspend, resume (when the agent is still
    // sandboxed), rotate and close" -- and what still bounds resume is the
    // eligibility question, not the caller's kind.
    const { token } = await openTheLink(harness);
    expect((await suspendOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER })).ok).toBe(
      true,
    );
    expect(getA2aOpenPublication(harness.publicationId)?.state).toBe("suspended");
    expect((await resumeOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER })).ok).toBe(true);
    expect(getA2aOpenPublication(harness.publicationId)?.state).toBe("open");
    expect((await admitOpenA2aRequest({ token })).ok).toBe(true);
  });

  it("still refuses a caller with no pairing scope at all (the control)", async () => {
    // The authority did not vanish, it moved: management scope is still
    // required, so a connection without it is refused on every verb. Without
    // this the case above would pass against a build that authorised nobody.
    await openTheLink(harness);
    const scopeless = { kind: "human", role: "operator", scopes: [] } as const;
    expect(await suspendOpenPublication({ publicationId: harness.publicationId, caller: scopeless })).toMatchObject({
      ok: false,
      reason: "missing_scope",
    });
    expect(
      await updateOpenPublicationSettings({
        publicationId: harness.publicationId,
        settings: { dailyAllowance: 10 },
        caller: scopeless,
      }),
    ).toMatchObject({ ok: false, reason: "missing_scope" });
  });

  it("refuses to resume a link whose agent is still out of the jail", async () => {
    const { token } = await openTheLink(harness);
    harness.unjail();
    await admitOpenA2aRequest({ token });
    expect(await resumeOpenPublication({ publicationId: harness.publicationId, caller: OPERATOR })).toMatchObject({
      ok: false,
      reason: "not_sandboxed",
    });
    expect(getA2aOpenPublication(harness.publicationId)?.state).toBe("suspended");
  });

  it("rotates to a new address, refuses the old one, and ends what it carried", async () => {
    const { token: original, grantId } = await openTheLink(harness);
    await openA2aContext({
      grantId,
      role: "server",
      peerContextId: "visitor-1",
      localSessionKey: `agent:${harness.agentId}:a2a:deadbeef`,
      localAgentId: harness.agentId,
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });

    const rotated = await rotateOpenPublicationToken({
      publicationId: harness.publicationId,
      origin: OPEN_TEST_ORIGIN,
      caller: OPERATOR,
    });
    expect(rotated.ok).toBe(true);
    if (!rotated.ok) {
      return;
    }
    expect(rotated.token).not.toBe(original);
    expect(rotated.endedConversations).toBe(1);
    expect((await admitOpenA2aRequest({ token: original })).ok).toBe(false);
    expect((await admitOpenA2aRequest({ token: rotated.token })).ok).toBe(true);
    // A visitor holding a conversation id would otherwise keep a chat alive
    // through an address the operator believes they revoked.
    expect(listA2aContextsForGrant(grantId).map((row) => row.state)).toEqual(["revoked"]);
  });

  it("lets an agent rotate and change the terms, as its operator asked it to", async () => {
    // Both of these were human-only and are not any more. An operator who tells
    // their agent "set it to 250 a day" gets that, and an operator who says "give
    // me a new address" gets that too, without opening a page.
    const { token: original } = await openTheLink(harness);
    const rotated = await rotateOpenPublicationToken({
      publicationId: harness.publicationId,
      origin: OPEN_TEST_ORIGIN,
      caller: AGENT_CALLER,
    });
    expect(rotated.ok).toBe(true);
    expect(rotated.ok && rotated.token).not.toBe(original);

    const byAgent = await updateOpenPublicationSettings({
      publicationId: harness.publicationId,
      settings: { dailyAllowance: 250, restoreWithheldTools: true },
      caller: AGENT_CALLER,
    });
    expect(byAgent.ok && byAgent.open.caps.dailyAllowance).toBe(250);

    const byPerson = await updateOpenPublicationSettings({
      publicationId: harness.publicationId,
      settings: { dailyAllowance: 250, restoreWithheldTools: true },
      caller: OPERATOR,
    });
    expect(byPerson.ok && byPerson.open.caps.dailyAllowance).toBe(250);
    expect(byPerson.ok && byPerson.open.restoreWithheldTools).toBe(true);
  });

  it("closes it terminally, and says so in the operator's own chat", async () => {
    const notices: A2aPairingNotice[] = [];
    const release = setA2aPairingNoticeSinkForTests((notice) => notices.push(notice));
    try {
      const { token, grantId } = await openTheLink(harness);
      const closed = await closeOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER });
      expect(closed).toMatchObject({ ok: true, revokedGrant: true });
      expect(getA2aGrant(grantId)?.state).toBe("revoked");
      expect(getA2aOpenPublication(harness.publicationId)).toBeNull();
      expect((await admitOpenA2aRequest({ token })).ok).toBe(false);

      // THE COSMETIC ONE THE SWEEP FOUND: without the open case the operator is
      // told a grant to "a peer" was revoked when a public address closed.
      const revoked = notices.filter((notice) => notice.kind === "revoked");
      expect(revoked).toHaveLength(1);
      expect(revoked[0]).toMatchObject({ grantee: "open" });
      // The card names THIS AGENT, not the neutral share default. The notice
      // module derives the name from the publication, so passing a rendered
      // label instead leaves an operator reading about "a shared agent" when
      // their own link closes. The type checker caught that at the merge and
      // this is what would have caught it here.
      expect(revoked[0]?.publication?.hostAgentId).toBe(harness.agentId);
    } finally {
      release();
    }
  });

  it("names the public link on EVERY path that revokes its grant", async () => {
    // A mutation run found this gap. The close path builds its own notice, so
    // breaking the open case in `pairing/revoke.ts` left every test green while
    // the two OTHER ways an open grant ends -- an operator revoking it directly
    // from the grants list, and unpublishing the agent -- went back to telling
    // them a grant to "a peer" was revoked.
    const notices: A2aPairingNotice[] = [];
    const release = setA2aPairingNoticeSinkForTests((notice) => notices.push(notice));
    try {
      const direct = await openTheLink(harness);
      const revoked = await revokeA2aGrantForCaller({ grantId: direct.grantId, caller: OPERATOR });
      expect(revoked.ok).toBe(true);
      expect(notices.filter((notice) => notice.kind === "revoked")).toMatchObject([{ grantee: "open" }]);

      notices.length = 0;
      await closeOpenPublication({ publicationId: harness.publicationId, caller: OPERATOR });
      const second = await openTheLink(harness);
      expect(second.grantId).not.toBe(direct.grantId);
      notices.length = 0;
      await unpublishLocalAgent({ publicationId: harness.publicationId, caller: OPERATOR });
      expect(notices.filter((notice) => notice.kind === "revoked")).toMatchObject([{ grantee: "open" }]);
    } finally {
      release();
    }
  });

  it("still names a PEER when an ordinary grant is revoked (the control)", async () => {
    // Without this the case above would pass against a rule that always said
    // "the public link", which would be the same defect pointing the other way.
    const notices: A2aPairingNotice[] = [];
    const release = setA2aPairingNoticeSinkForTests((notice) => notices.push(notice));
    try {
      const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "Acme" });
      const grant = await createA2aGrant({
        direction: "export",
        granteePeerId: peer.peerId,
        publicationId: harness.publicationId,
        state: "active",
      });
      await revokeA2aGrantForCaller({ grantId: grant.grantId, caller: OPERATOR });
      const revoked = notices.filter((notice) => notice.kind === "revoked");
      expect(revoked).toHaveLength(1);
      expect(revoked[0]).toMatchObject({ peerLabel: "Acme" });
      expect(revoked[0] as { grantee?: string }).not.toMatchObject({ grantee: "open" });
    } finally {
      release();
    }
  });

  it("re-opens after a close with a fresh grant and a fresh address", async () => {
    const first = await openTheLink(harness);
    await closeOpenPublication({ publicationId: harness.publicationId, caller: OPERATOR });
    const second = await openTheLink(harness);
    expect(second.grantId).not.toBe(first.grantId);
    expect(second.token).not.toBe(first.token);
    // Revocation stays terminal: the new link is a new approval, not a revived
    // one carrying the old conversations.
    expect(getA2aGrant(first.grantId)?.state).toBe("revoked");
    expect(getA2aGrant(second.grantId)?.state).toBe("active");
  });

  it("closes the link when the publication is withdrawn", async () => {
    // The D14 sweep missed this one: unpublishing revokes every live export
    // grant, and the open grant is one of them, so without this the row would
    // still say `open` with a revoked grant under it.
    const { token, grantId } = await openTheLink(harness);
    const result = await unpublishLocalAgent({ publicationId: harness.publicationId, caller: OPERATOR });
    expect(result).toMatchObject({ ok: true, closedOpenPublication: true });
    expect(getA2aGrant(grantId)?.state).toBe("revoked");
    expect(getA2aOpenPublication(harness.publicationId)).toBeNull();
    expect(listA2aOpenPublications()).toHaveLength(0);
    expect((await admitOpenA2aRequest({ token })).ok).toBe(false);
  });

  it("refuses every verb on a publication with no link", async () => {
    for (const result of [
      await suspendOpenPublication({ publicationId: harness.publicationId, caller: OPERATOR }),
      await resumeOpenPublication({ publicationId: harness.publicationId, caller: OPERATOR }),
      await closeOpenPublication({ publicationId: harness.publicationId, caller: OPERATOR }),
      await updateOpenPublicationSettings({
        publicationId: harness.publicationId,
        settings: { dailyAllowance: 10 },
        caller: OPERATOR,
      }),
      await rotateOpenPublicationToken({
        publicationId: harness.publicationId,
        origin: OPEN_TEST_ORIGIN,
        caller: OPERATOR,
      }),
    ]) {
      expect(result).toMatchObject({ ok: false, reason: "not_open" });
    }
  });
});

describe("the reserved grantee", () => {
  it("cannot be minted as a peer id", async () => {
    // Peer ids are UUIDs the store mints and a caller never chooses one, so the
    // literal can never collide with a row on the authentication path.
    const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "someone" });
    expect(peer.peerId).not.toBe(A2A_OPEN_GRANTEE_PEER_ID);
    expect(peer.peerId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    await openTheLink(harness);
    expect(listA2aPeers().some((row) => row.peerId === A2A_OPEN_GRANTEE_PEER_ID)).toBe(false);
  });
});
