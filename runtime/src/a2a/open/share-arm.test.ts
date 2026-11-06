/**
 * A public link managed as a share of kind `agent` (private-repo/1p/plans/shared-documents/
 * D8, D13, D29; lanes/fold.md F4, F6, F7, F12), over the real stores, the real
 * lifecycle and the real admission.
 *
 * The authority is the rule under test: opening, widening and resuming take a
 * person's own connection or an approved card; suspending, rotating, lowering
 * and ending also take the link's own agent. The visitor is never asked for.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { deriveShareLink } from "../../sharing/link.js";
import { getShareByLocalId } from "../../sharing/store.js";
import type { ShareAuthority } from "../../sharing/types.js";
import { getA2aGrant, listA2aGrants } from "../store/grants.js";
import { admitOpenA2aRequest } from "./admission.js";
import { OPEN_TEST_ORIGIN, startOpenTestHarness, type OpenTestHarness } from "./open.test-helpers.js";
import { foldedShareAddress } from "./share-address.js";
import { createAgentShare, endAgentShare, rotateAgentShare, updateAgentShare } from "./share-arm.js";
import { acceptA2aOpenTurn, getA2aOpenConversation, getA2aOpenPublication } from "./store.js";
import { A2A_OPEN_GRANTEE_PEER_ID } from "./types.js";

let harness: OpenTestHarness;

const PERSON: ShareAuthority = { kind: "operator", connection: { personDriven: true } };
const CLI: ShareAuthority = { kind: "operator", connection: { personDriven: false } };
const CARD: ShareAuthority = { kind: "decision", requestId: "req-1" };

function ownAgent(): ShareAuthority {
  return { kind: "agent", agentId: harness.agentId, sessionKey: `agent:${harness.agentId}:main` };
}

const shareCount = (): number =>
  Number((getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM shares").get() as { n: number }).n);

beforeEach(async () => {
  harness = await startOpenTestHarness({ prefix: "a2a-share-arm-" });
  vi.stubEnv("PLAYER_ONE_GATEWAY_PUBLIC_URL", OPEN_TEST_ORIGIN);
});

afterEach(() => {
  harness.dispose();
});

async function opened() {
  const made = await createAgentShare(PERSON, { publicationId: harness.publicationId });
  if (!made.ok || !made.link) {
    throw new Error(`open refused: ${made.ok ? "no link" : made.code}`);
  }
  return { share: made.share, link: made.link, token: made.link.split("/").pop() ?? "" }; // secret-scan-ok: a derived or random test value, not a literal
}

describe("opening a public link", () => {
  it("an operator on a person's connection opens a sandboxed agent's link in one step and the link comes back in the result", async () => {
    const { share, link, token } = await opened();
    expect(share).toMatchObject({ kind: "agent", role: "owner", state: "active", agentId: harness.agentId });
    expect(link).toBe(`${OPEN_TEST_ORIGIN}/__a2a__/open/${token}`);
    // A visitor is admitted with no request: the 2026-09-20 ruling, as this kind's rule.
    expect((await admitOpenA2aRequest({ token })).ok).toBe(true);
    expect(getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM share_requests").get()).toEqual({ n: 0 });
  });

  it("a decision opens the link its card approved, naming the agent rather than the publication", async () => {
    const made = await createAgentShare(CARD, { agentId: harness.agentId, terms: { dailyAllowance: 40 } });
    expect(made.ok && made.link).toMatch(/\/__a2a__\/open\//);
    expect(getA2aOpenPublication(harness.publicationId)?.caps.dailyAllowance).toBe(40);
  });

  it("refuses an agent authority and a non-person connection, and writes nothing", async () => {
    for (const authority of [ownAgent(), CLI]) {
      expect(await createAgentShare(authority, { publicationId: harness.publicationId })).toMatchObject({
        ok: false,
        code: "authority_refused",
      });
    }
    expect(shareCount()).toBe(0);
    expect(listA2aGrants({ granteePeerId: A2A_OPEN_GRANTEE_PEER_ID })).toHaveLength(0);
  });

  it("refuses bad terms by field before anything is written", async () => {
    expect(
      await createAgentShare(PERSON, { publicationId: harness.publicationId, terms: { dailyAllowance: 0 } }),
    ).toMatchObject({ ok: false, code: "invalid_settings", field: "dailyAllowance" });
    expect(shareCount()).toBe(0);
  });

  it("re-derives the same address for the owner's person later, and for nobody else", async () => {
    const { share, link } = await opened();
    const again = deriveShareLink(share, PERSON, OPEN_TEST_ORIGIN, foldedShareAddress(share));
    expect(again).toEqual({ ok: true, link });
    expect(deriveShareLink(share, ownAgent(), OPEN_TEST_ORIGIN, foldedShareAddress(share)).ok).toBe(false);
  });
});

describe("changing a live link", () => {
  it("an agent authority cannot resume or widen a link, and the link is untouched", async () => {
    const { share } = await opened();
    await updateAgentShare(PERSON, { shareId: share.shareId, update: { dailyAllowance: 100, suspended: true } });
    for (const update of [{ suspended: false }, { dailyAllowance: null }, { visitorNotice: "Hello." }]) {
      expect(await updateAgentShare(ownAgent(), { shareId: share.shareId, update })).toMatchObject({
        ok: false,
        code: "authority_refused",
      });
    }
    expect(getA2aOpenPublication(harness.publicationId)).toMatchObject({
      state: "suspended",
      caps: { dailyAllowance: 100 },
    });
    expect(getA2aOpenPublication(harness.publicationId)?.visitorNotice).toBeUndefined();
  });

  it("the link's own agent may suspend, rotate, lower a cap and end; another agent may not", async () => {
    const { share, token } = await opened();
    const stranger: ShareAuthority = { kind: "agent", agentId: "someone-else", sessionKey: "agent:someone-else:main" };
    expect(await updateAgentShare(stranger, { shareId: share.shareId, update: { suspended: true } })).toMatchObject({
      ok: false,
      code: "authority_refused",
    });
    expect(
      (await updateAgentShare(ownAgent(), { shareId: share.shareId, update: { turnsPerConversation: 10 } })).ok,
    ).toBe(true);
    expect((await updateAgentShare(ownAgent(), { shareId: share.shareId, update: { suspended: true } })).ok).toBe(true);
    expect((await admitOpenA2aRequest({ token })).ok).toBe(false);
    const rotated = await rotateAgentShare(ownAgent(), { shareId: share.shareId });
    // Rotated by the agent, and the new address is not handed to it.
    expect(rotated).toMatchObject({ ok: true, link: null });
    expect((await endAgentShare(ownAgent(), { shareId: share.shareId })).ok).toBe(true);
    expect(getShareByLocalId(share.localId)).toBeNull();
  });

  it("a non-person connection may suspend but not resume", async () => {
    const { share } = await opened();
    expect((await updateAgentShare(CLI, { shareId: share.shareId, update: { suspended: true } })).ok).toBe(true);
    expect(await updateAgentShare(CLI, { shareId: share.shareId, update: { suspended: false } })).toMatchObject({
      ok: false,
      code: "authority_refused",
    });
  });
});

describe("rotating and ending", () => {
  it("rotating ends the old address's conversations and their counts, and the old token is unknown", async () => {
    const { share, token } = await opened();
    const grantId = getA2aOpenPublication(harness.publicationId)?.grantId ?? "";
    await acceptA2aOpenTurn({ contextKey: `${grantId}:visitor-1`, publicationId: harness.publicationId });
    const rotated = await rotateAgentShare(PERSON, { shareId: share.shareId });
    if (!rotated.ok || !rotated.link) {
      throw new Error("rotate refused");
    }
    expect(getA2aOpenConversation(`${grantId}:visitor-1`)).toBeNull();
    expect(rotated.share.linkGeneration).toBe(share.linkGeneration + 1);
    expect((await admitOpenA2aRequest({ token })).ok).toBe(false);
    expect((await admitOpenA2aRequest({ token: rotated.link.split("/").pop() ?? "" })).ok).toBe(true); // secret-scan-ok: a derived or random test value, not a literal
  });

  it("ending revokes the grant and deletes the share, and a re-open mints a fresh grant and address", async () => {
    const { share, token } = await opened();
    const grantId = getA2aOpenPublication(harness.publicationId)?.grantId ?? "";
    const ended = await endAgentShare(PERSON, { shareId: share.shareId });
    expect(ended).toMatchObject({ ok: true, share: { state: "ended" } });
    expect(getA2aGrant(grantId)?.state).toBe("revoked");
    expect(getShareByLocalId(share.localId)).toBeNull();
    expect((await admitOpenA2aRequest({ token })).ok).toBe(false);

    const again = await opened();
    expect(again.share.shareId).not.toBe(share.shareId);
    expect(again.token).not.toBe(token);
    expect(getA2aOpenPublication(harness.publicationId)?.grantId).not.toBe(grantId);
  });

  it("answers share_not_found for a share that is not a public link", async () => {
    expect(await endAgentShare(PERSON, { shareId: "no-such-share" })).toMatchObject({
      ok: false,
      code: "share_not_found",
    });
  });
});
