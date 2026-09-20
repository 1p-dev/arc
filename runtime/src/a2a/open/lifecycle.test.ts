/**
 * An agent prepares, a person confirms, and then the operator's five verbs.
 *
 * Every case here runs through the real store on a real temp `easy.db`, the real
 * authorization the pairing family already uses, and the real principal resolver
 * over real registrations. The only things supplied are the caller kind, which
 * is what a gateway connection or a tool call supplies in production, and an
 * origin, which the gateway resolves from its configured public URL.
 *
 * Two properties are load-bearing and each has its pair. Only a PERSON may open
 * a link, so an agent is refused and a person is not. And an agent that stops
 * answering `sandboxed` can never be opened, at prepare, at confirm, or on
 * resume, so each of those has a case and each has its inverse.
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
import { confirmOpenPublication, prepareOpenPublication } from "./lifecycle.js";
import {
  closeOpenPublication,
  resumeOpenPublication,
  rotateOpenPublicationToken,
  suspendOpenPublication,
  updateOpenPublicationSettings,
} from "./manage.js";
import {
  AGENT_CALLER,
  OPEN_TEST_ORIGIN,
  OPERATOR,
  openTheLink,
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

describe("preparing", () => {
  it("creates a proposal that admits nobody", async () => {
    const prepared = await prepareOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      proposal: { dailyAllowance: 40, retentionDays: 7, originAllowlist: ["https://shop.example"] },
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) {
      return;
    }
    expect(prepared.open.state).toBe("pending");
    expect(prepared.open.grantId).toBeUndefined();
    expect(prepared.open.tokenHash).toBeUndefined();
    expect(prepared.open.caps.dailyAllowance).toBe(40);
    expect(prepared.open.caps.retentionDays).toBe(7);
    // The other nine took their defaults, because an agent does not propose them.
    expect(prepared.open.caps.roundTripCeiling).toBe(A2A_OPEN_DEFAULT_CAPS.roundTripCeiling);
    expect(prepared.open.originAllowlist).toEqual(["https://shop.example"]);
    // No grant was minted, so there is nothing for anything to admit against.
    expect(listA2aGrants()).toHaveLength(0);
  });

  it("refuses an agent that is not sandboxed, and admits one that is", async () => {
    harness.unjail();
    const refused = await prepareOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER });
    expect(refused).toMatchObject({ ok: false, reason: "not_sandboxed" });
    expect(getA2aOpenPublication(harness.publicationId)).toBeNull();

    // The control. Without it the case above would pass against a function that
    // refuses everybody.
    harness.register([{ id: harness.agentId, sandbox: { mode: "all" } }]);
    expect((await prepareOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER })).ok).toBe(true);
  });

  it("refuses a publication this instance does not have or does not host", async () => {
    expect(await prepareOpenPublication({ publicationId: "no-such-publication", caller: AGENT_CALLER })).toMatchObject({
      ok: false,
      reason: "unknown_publication",
    });
  });

  it("replaces the terms while pending and refuses to re-term a live link", async () => {
    await prepareOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      proposal: { dailyAllowance: 40 },
    });
    const again = await prepareOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      proposal: { dailyAllowance: 55 },
    });
    expect(again.ok && again.open.caps.dailyAllowance).toBe(55);

    await confirmOpenPublication({
      publicationId: harness.publicationId,
      expectedUpdatedAtMs: getA2aOpenPublication(harness.publicationId)?.updatedAtMs ?? 0,
      origin: OPEN_TEST_ORIGIN,
      caller: OPERATOR,
    });
    const afterOpen = await prepareOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      proposal: { dailyAllowance: 9_000 },
    });
    expect(afterOpen).toMatchObject({ ok: false, reason: "already_open" });
    expect(getA2aOpenPublication(harness.publicationId)?.caps.dailyAllowance).toBe(55);
  });

  it("holds an agent to the same ceilings a person is held to", async () => {
    const refused = await prepareOpenPublication({
      publicationId: harness.publicationId,
      caller: AGENT_CALLER,
      proposal: { dailyAllowance: 10_000_000 },
    });
    expect(refused).toMatchObject({ ok: false, reason: "invalid_settings", field: "dailyAllowance" });
  });
});

describe("confirming", () => {
  it("refuses an agent and admits a person", async () => {
    await prepareOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER });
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

  it("asks the eligibility question again, because minutes may have passed", async () => {
    await prepareOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER });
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
    await prepareOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER });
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
    await openTheLink(harness);
    expect(
      await confirmOpenPublication({
        publicationId: harness.publicationId,
        expectedUpdatedAtMs: getA2aOpenPublication(harness.publicationId)?.updatedAtMs ?? 0,
        origin: OPEN_TEST_ORIGIN,
        caller: OPERATOR,
      }),
    ).toMatchObject({ ok: false, reason: "already_open" });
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

    expect((await suspendOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER })).ok).toBe(true);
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

  it("lets an agent suspend and never lets one resume", async () => {
    await openTheLink(harness);
    expect((await suspendOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER })).ok).toBe(true);
    expect(await resumeOpenPublication({ publicationId: harness.publicationId, caller: AGENT_CALLER })).toMatchObject({
      ok: false,
      reason: "human_confirmation_required",
    });
    expect(getA2aOpenPublication(harness.publicationId)?.state).toBe("suspended");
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

  it("lets only a person rotate or change the terms", async () => {
    await openTheLink(harness);
    expect(
      await rotateOpenPublicationToken({
        publicationId: harness.publicationId,
        origin: OPEN_TEST_ORIGIN,
        caller: AGENT_CALLER,
      }),
    ).toMatchObject({ ok: false, reason: "human_confirmation_required" });
    expect(
      await updateOpenPublicationSettings({
        publicationId: harness.publicationId,
        settings: { dailyAllowance: 9_000 },
        caller: AGENT_CALLER,
      }),
    ).toMatchObject({ ok: false, reason: "human_confirmation_required" });
    expect(getA2aOpenPublication(harness.publicationId)?.caps.dailyAllowance).toBe(
      A2A_OPEN_DEFAULT_CAPS.dailyAllowance,
    );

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
