/**
 * Admitting a stranger, on a real `easy.db`, against real registrations.
 *
 * The store is the production store, the eligibility answer is the canon's, the
 * grant is a real row under the real live-grant index, and the token is minted
 * and hashed the way the confirmation mints and hashes it. Nothing here is a
 * double, because the question is whether the real parts refuse together.
 *
 * Two cases carry the weight. An agent taken OUT of the jail between the
 * confirmation and the next request suspends its own publication and refuses,
 * which is the whole reason the answer is asked per request rather than stored
 * on the row. And every refusal gives the caller ONE token, so the endpoint is
 * not an oracle for which links exist or what state they are in.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getA2aGrant, revokeA2aGrant } from "../store/grants.js";
import {
  A2A_OPEN_ADMISSION_DENIAL_REASONS,
  A2A_OPEN_ADMISSION_WIRE_REFUSAL,
  a2aOpenAdmissionWireRefusal,
  admitOpenA2aRequest,
} from "./admission.js";
import { openTheLink, startOpenTestHarness, type OpenTestHarness } from "./open.test-helpers.js";
import { pendingA2aOpenRefusals, resetA2aOpenRefusalTallyForTests } from "./refusal-tally.js";
import { getA2aOpenPublication } from "./store.js";
import { A2A_OPEN_TOKEN_MAX_LENGTH } from "./token.js";
import { A2A_OPEN_DEFAULT_CAPS, A2A_OPEN_GRANTEE_PEER_ID } from "./types.js";

let harness: OpenTestHarness;

beforeEach(async () => {
  resetA2aOpenRefusalTallyForTests();
  harness = await startOpenTestHarness({ prefix: "a2a-open-admission-" });
});

afterEach(() => {
  harness.dispose();
  resetA2aOpenRefusalTallyForTests();
});

describe("admitting an anonymous caller", () => {
  it("admits one, with the grant, the publication and the caps", async () => {
    const { token, grantId } = await openTheLink(harness);
    const result = await admitOpenA2aRequest({ token });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.admitted.direction).toBe("export");
    expect(result.admitted.granteePeerId).toBe(A2A_OPEN_GRANTEE_PEER_ID);
    expect(result.admitted.grant.grantId).toBe(grantId);
    expect(result.admitted.localAgentId).toBe(harness.agentId);
    expect(result.admitted.open.caps.dailyAllowance).toBe(A2A_OPEN_DEFAULT_CAPS.dailyAllowance);
  });

  it("refuses a token nobody minted, and one that is not the right shape", async () => {
    await openTheLink(harness);
    for (const token of ["", "not-a-real-token", "x".repeat(A2A_OPEN_TOKEN_MAX_LENGTH + 1), "has spaces", "a/b"]) {
      const result = await admitOpenA2aRequest({ token });
      expect(result.ok, JSON.stringify(token).slice(0, 40)).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("unknown_open_token");
      }
    }
  });

  // THE ONE THAT BITES. The link goes on pointing at an agent that has quietly
  // acquired a workspace, a vault surface and a shell unless the principal is
  // asked again on every request.
  it("suspends itself when its agent leaves the jail, and says why", async () => {
    const { token } = await openTheLink(harness);
    expect((await admitOpenA2aRequest({ token })).ok).toBe(true);

    harness.unjail();

    const refused = await admitOpenA2aRequest({ token });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.reason).toBe("not_sandboxed");
    }
    const row = getA2aOpenPublication(harness.publicationId);
    expect(row?.state).toBe("suspended");
    expect(row?.suspensionReason).toBe("not_sandboxed");
    // The counter is a coalesced in-memory tally now, so the ROW is untouched:
    // a refusal on a known token must cost what a refusal on an unknown one
    // costs, and a write per refused request was both a denial-of-service
    // surface and a timing distinguisher. `review-fixes.test.ts` pins that.
    expect(row?.counters.refusals).toBe(0);
    expect(pendingA2aOpenRefusals(harness.publicationId)).toBe(1);

    // And it stays refused on the next request, for the state rather than the
    // principal, which is the refusal an operator reads on the page.
    const again = await admitOpenA2aRequest({ token });
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.reason).toBe("publication_suspended");
    }
  });

  it("gives every refusal the same word on the wire", async () => {
    // A2A section 13.1: a server MUST NOT reveal the existence of resources the
    // client is not authorized to access, and SHOULD NOT distinguish "does not
    // exist" from "not authorized". Enumerating the union is the mechanical
    // proof that no future reason can leak through.
    for (const reason of A2A_OPEN_ADMISSION_DENIAL_REASONS) {
      expect(a2aOpenAdmissionWireRefusal(reason), reason).toBe(A2A_OPEN_ADMISSION_WIRE_REFUSAL);
    }
    expect(new Set(A2A_OPEN_ADMISSION_DENIAL_REASONS.map(a2aOpenAdmissionWireRefusal)).size).toBe(1);
  });

  it("refuses when the grant behind it was revoked", async () => {
    const { token, grantId } = await openTheLink(harness);
    await revokeA2aGrant(grantId);
    const result = await admitOpenA2aRequest({ token });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("grant_unusable");
    }
    // The row is still `open`, which is exactly why admission checks the grant
    // rather than trusting the state: one of them can move without the other.
    expect(getA2aOpenPublication(harness.publicationId)?.state).toBe("open");
    expect(getA2aGrant(grantId)?.state).toBe("revoked");
  });

  it("never puts the token in its answer, refused or admitted", async () => {
    const { token } = await openTheLink(harness);
    const admitted = JSON.stringify(await admitOpenA2aRequest({ token }));
    expect(admitted).not.toContain(token);
    harness.unjail();
    const refused = JSON.stringify(await admitOpenA2aRequest({ token }));
    expect(refused).not.toContain(token);
    // And the control: the token really is a string long enough that a match
    // would mean something, so a passing assertion is not vacuous.
    expect(token.length).toBeGreaterThan(20);
  });

  it("never writes the token, only its hash", async () => {
    const { token } = await openTheLink(harness);
    const row = getA2aOpenPublication(harness.publicationId);
    expect(row?.tokenHash).toBeTruthy();
    expect(row?.tokenHash).not.toBe(token);
    expect(JSON.stringify(row)).not.toContain(token);
  });

  it("counts a refusal on a row it found and none on a token it did not", async () => {
    await openTheLink(harness);
    await admitOpenA2aRequest({ token: "not-a-real-token" });
    // An unknown token has no row to write to, which is also what stops a
    // stranger buying a database write per request.
    expect(getA2aOpenPublication(harness.publicationId)?.counters.refusals).toBe(0);
    expect(pendingA2aOpenRefusals(harness.publicationId)).toBe(0);
  });
});
