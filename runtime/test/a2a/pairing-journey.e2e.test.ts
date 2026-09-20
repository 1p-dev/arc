/**
 * Two instances pair, and one of them ends it.
 *
 * Author: lane `{01}` (section 01, A2A identity and pairing). The harness --
 * `easy-instance.ts`, `startEasyInstancePair` -- is lane `{07}`'s and is used
 * here unchanged.
 *
 * This is the acceptance line for section 01 read literally: "two isolated
 * runtimes can perform actual human pairing and revocation and yield an
 * authorized imported dispatch target". Everything below goes through real
 * processes, real HTTP between them, real RFC 9421 signatures and the operator
 * RPCs a person's UI would call. Nothing is stubbed; the only thing standing in
 * for a human is the test reading the code out of one instance and typing it
 * into the other, which is exactly what the two people do.
 *
 * WHY `boot: "full"`. The minimal boot sets `VITEST=1` in the child, and the
 * runtime answers `:memory:` for `easy.db` under that flag, so every A2A row
 * would live and die inside one process. It also skips about forty side
 * systems, and the A2A HTTP route is installed by the core registrations among
 * them. Full boot costs a great deal more time and is the honest choice here.
 *
 * WHAT IS NOT PROVEN HERE. That a message crosses: `dispatchable` is asserted
 * true because section 02 chunk B landed the adapter, and what that claim is
 * worth is proven in `conversation-round-trip.e2e.test.ts`, which is the file
 * the flip landed with. The revocation case proves the grant is gone by making
 * the signed request a real peer would make, before and after, and reading both
 * answers -- on the OWNER's side. The requester's own roster does not learn of
 * it, because nothing in section 01 tells it; that is asserted too, as the
 * limitation it is, and it is why its row still says dispatchable until it
 * tries.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { A2A_PAIRING_WIRE_VERSION } from "../../src/a2a/contract.js";
import { normalizeA2aPairingCode } from "../../src/a2a/pairing-code.js";
import { signA2aRequest } from "../../src/a2a/request-auth.js";
import { startEasyInstancePair, waitForProvisionedAgent, type EasyInstancePair } from "./easy-instance.js";
import { personRpc, stopPersonClient } from "./person-client.js";

/** Two full boots plus a pairing. Generous, and still bounded. */
const SUITE_TIMEOUT_MS = 10 * 60 * 1000;

type PublishResult = { publication: { publicationId: string; hostAgentId: string }; shareUrl: string };
type RequestResult = { request: { requestId: string } };
type CodeResult = { code: string };
type ClaimResult = { state: string; imported?: { localAgentId: string; grantId: string; dispatchable: boolean } };
type ImportedList = { imported: Array<{ localAgentId: string; dispatchable: boolean; reason?: string }> };
type PairList = { requests: Array<{ requestId: string; direction: string; holdsCode: boolean }> };
type ApproveResult = { grant: { grantId: string; state: string; direction: string } };

let pair: EasyInstancePair;

beforeAll(async () => {
  pair = await startEasyInstancePair({
    boot: "full",
    startTimeoutMs: SUITE_TIMEOUT_MS,
    // ALPHA has to know the address BETA will reach it at, because the
    // signature covers `@authority` and the receiving side refuses anything it
    // does not answer for. The port is only known once one has been taken and a
    // child's environment is fixed at spawn, which is what the callback is for.
    // BETA is given it too rather than being special-cased: it only sends in
    // this journey, and an instance that knows its own address is the ordinary
    // arrangement.
    env: ({ httpUrl }) => ({ EASY_GATEWAY_PUBLIC_URL: httpUrl }),
  });
  // `/healthz`, which the fixture waits for, comes up well before provisioning
  // has written the default agents, and `main` is not one of them: it is the
  // default-id fallback that `listAgentIds` answers while the list is empty.
  await Promise.all([
    waitForProvisionedAgent(pair.alpha, { agentId: PROVISIONED_AGENT_ID }),
    waitForProvisionedAgent(pair.beta, { agentId: PROVISIONED_AGENT_ID }),
  ]);
}, SUITE_TIMEOUT_MS);

/** An agent a full boot really registers, unlike `main`. */
const PROVISIONED_AGENT_ID = "general";

afterAll(async () => {
  // The people's clients first: a socket still open when the gateway dies lands
  // an RST on a `ws` instance that has dropped its error handler.
  await Promise.allSettled([stopPersonClient(pair.alpha), stopPersonClient(pair.beta)]);
  // Then the pair's own stop, not one instance and then the other: it stops
  // both even when the first throws, and a full-boot gateway left behind holds
  // a port and most of a gigabyte.
  await pair?.stop();
});

describe("two instances pair through their people", () => {
  it(
    "publishes, pairs on a spoken code, registers an import, and revokes",
    async () => {
      const { alpha, beta } = pair;

      // --- ALPHA publishes one of its agents -------------------------------
      const published = await alpha.rpc<PublishResult>("a2a.publish", {
        agentId: PROVISIONED_AGENT_ID,
        // A name with no trace of the agent id in it, so the assertion below
        // that the card leaks nothing internal means something. An operator is
        // of course free to use the id as the share name; that would be their
        // disclosure and not this instance's.
        displayName: "Alpha's helper",
      });
      // THE LINK CARRIES A TOKEN, NOT THE AGENT ID. An id is a guessable word,
      // which is why the card at the protocol endpoint is deliberately blank;
      // the share link is unguessable, so the card behind it can carry the
      // profile its operator authored.
      expect(published.shareUrl).toContain("/__a2a__/share/");
      expect(published.shareUrl).not.toContain(PROVISIONED_AGENT_ID);
      expect(published.publication.hostAgentId).toBe(PROVISIONED_AGENT_ID);
      const shareToken = published.shareUrl.split("/__a2a__/share/")[1] ?? "";
      expect(shareToken).toHaveLength(43);

      // The card behind that link, as the person it was sent to sees it: the
      // name its operator wrote for the share, and nothing about the agent.
      const card = (await (await fetch(published.shareUrl)).json()) as Record<string, unknown>;
      expect(card).toMatchObject({ displayName: "Alpha's helper" });
      expect(JSON.stringify(card)).not.toContain(PROVISIONED_AGENT_ID);

      // The link is not a one-off. An operator who reloads the page asks the
      // list for it, and a public URL grants nothing, so there is nothing to
      // withhold; it is derived from the origin and the token rather than
      // stored. `cardUrl` is the PROTOCOL endpoint beside it, which is where
      // JSON-RPC goes once there is a grant.
      const publications = await alpha.rpc<{
        publications: Array<{ isLocal: boolean; cardUrl?: string; shareUrl?: string }>;
      }>("a2a.publication.list", {});
      const ours = publications.publications.find((publication) => publication.isLocal);
      expect(ours?.shareUrl).toBe(published.shareUrl);
      expect(ours?.cardUrl).toContain(`/__a2a__/agent/${PROVISIONED_AGENT_ID}`);

      // Publishing grants nothing. Nobody has access to it yet.
      const beforePairing = await alpha.rpc<{ grants: unknown[] }>("a2a.peer.list", {});
      expect(beforePairing.grants).toEqual([]);

      // Control, and it earns its place: when BETA cannot reach ALPHA the only
      // question worth asking first is whether ALPHA is listening at all, and a
      // gateway that restarts itself mid-test answers this one with a connect
      // refusal from a process that was healthy a second ago. 400 is the route
      // refusing an unsigned body, which is a reply, which is all this asks.
      const probe = await fetch(`${alpha.httpUrl}/__a2a__/pair/request`, { method: "POST", body: "{}" });
      expect([400, 401, 405, 413].includes(probe.status), `probe got ${probe.status}`).toBe(true);

      // --- BETA asks, from the URL a person pasted -------------------------
      // AS THE PERSON, because that is what a paste is: the outbound guard
      // reaches a literal loopback address only for a person-driven
      // connection, and these two instances pair over 127.0.0.1.
      const requested = await personRpc<RequestResult>(beta, "a2a.pair.request", {
        url: published.shareUrl,
        label: "alpha",
      });
      expect(requested.request.requestId).toBeTruthy();

      // Still nothing granted on either side: a request is not an approval.
      expect((await alpha.rpc<{ grants: unknown[] }>("a2a.peer.list", {})).grants).toEqual([]);
      expect((await beta.rpc<ImportedList>("a2a.imported.list", {})).imported).toEqual([]);

      // --- BETA's person reads the code out --------------------------------
      // As the PERSON, not as the fixture's operator client: the two
      // human-only methods refuse a connection that declares itself
      // automation, and a test standing in for two people says which it is.
      const code = await personRpc<CodeResult>(beta, "a2a.pair.code", {
        requestId: requested.request.requestId,
      });
      expect(normalizeA2aPairingCode(code.code)).toBeTruthy();

      // The code is on BETA's row and never on ALPHA's: the owner holds only a
      // commitment to it, which is what makes the spoken exchange meaningful.
      const alphaPending = await alpha.rpc<PairList>("a2a.pair.list", {});
      expect(alphaPending.requests).toHaveLength(1);
      expect(alphaPending.requests[0].direction).toBe("export");
      expect(alphaPending.requests[0].holdsCode).toBe(false);
      const betaPending = await beta.rpc<PairList>("a2a.pair.list", {});
      expect(betaPending.requests[0].holdsCode).toBe(true);

      // A wrong code costs an attempt and grants nothing.
      await expect(
        personRpc(alpha, "a2a.pair.approve", {
          requestId: alphaPending.requests[0].requestId,
          code: "ZZZZZ-ZZZZZ",
        }),
      ).rejects.toThrow(/invalid_code/);
      expect((await alpha.rpc<{ grants: unknown[] }>("a2a.peer.list", {})).grants).toEqual([]);

      // --- ALPHA's person types it in --------------------------------------
      const approved = await personRpc<ApproveResult>(alpha, "a2a.pair.approve", {
        requestId: alphaPending.requests[0].requestId,
        code: code.code,
      });
      expect(approved.grant).toMatchObject({ direction: "export", state: "active" });

      // --- BETA'S PERSON CONFIRMS, and gets a roster row -------------------
      //
      // AS THE PERSON, like reading the code out and typing it in. The
      // independent review of the key binding found that this side used to
      // claim by itself on an unsigned "approved", which left the spoken code
      // protecting only the owner; `a2a.pair.claim` is the third human-only
      // call now, so it goes through the person's client and the fixture's
      // cli-mode one is refused here exactly as it is for the code and the
      // approval.
      const claimed = await personRpc<ClaimResult>(beta, "a2a.pair.claim", {
        requestId: requested.request.requestId,
      });
      expect(claimed.state).toBe("approved");
      expect(claimed.imported?.localAgentId).toBeTruthy();

      const imported = await beta.rpc<ImportedList>("a2a.imported.list", {});
      expect(imported.imported).toHaveLength(1);
      // Registered, rostered AND dispatchable, since section 02 chunk B landed
      // the adapter: the grant is the authority and the build can carry a turn.
      // What that claim is worth is proven in `conversation-round-trip.e2e.test.ts`,
      // which is the file the flip landed with.
      expect(imported.imported[0].dispatchable).toBe(true);
      expect(imported.imported[0].reason).toBeUndefined();

      // It really is in the canonical registration, as an `a2a` agent -- and it
      // is registered under the name ALPHA AUTHORED FOR THE SHARE, not under
      // alpha's own id for it. That distinction was a live defect: the profile
      // refresh used to run after the registration, so the roster carried the
      // other operator's internal name, and only this assertion could see it
      // (the Connections card reads the publication row, which was updated).
      const roster = await beta.rpc<{ agents: Array<{ id: string; name?: string; executionKind?: string }> }>(
        "agents.list",
        {},
      );
      const row = roster.agents.find((agent) => agent.id === claimed.imported?.localAgentId);
      expect(row?.executionKind).toBe("a2a");
      expect(row?.name).toBe("Alpha's helper");
      expect(row?.name).not.toContain(PROVISIONED_AGENT_ID);

      // The claim consumes the request, so a second one is refused -- and the
      // part that matters is what it does NOT do: a double click on a page that
      // stayed open produces no second roster row.
      await expect(
        personRpc(beta, "a2a.pair.claim", { requestId: requested.request.requestId }),
      ).rejects.toThrow(/unknown_request/);
      expect((await beta.rpc<ImportedList>("a2a.imported.list", {})).imported).toHaveLength(1);

      // --- ALPHA revokes, and BETA's next signed request is refused --------
      // The control first: the same signed call, made before the revocation,
      // is answered. Without it a refusal afterwards proves nothing.
      const before = await signedPairingStatus({
        alphaHttpUrl: alpha.httpUrl,
        beta,
        requestId: requested.request.requestId,
        shareToken,
      });
      expect(before.state).toBe("approved");

      await alpha.rpc("a2a.grant.revoke", { grantId: approved.grant.grantId });

      const refusal = await signedPairingStatus({
        alphaHttpUrl: alpha.httpUrl,
        beta,
        requestId: requested.request.requestId,
        shareToken,
      });
      // The peer is still authenticated -- its key is unchanged, and the call is
      // answered rather than rejected -- and it gets `unknown`, which is what a
      // revoked grant looks like from outside: the owner does not distinguish
      // revoked from expired from never-there.
      expect(refusal.state).toBe("unknown");

      // ALPHA's own view is the unambiguous one, and it is an operator's view.
      const alphaGrants = await alpha.rpc<{ grants: Array<{ grantId: string; state: string }> }>("a2a.peer.list", {});
      expect(alphaGrants.grants.find((grant) => grant.grantId === approved.grant.grantId)?.state).toBe("revoked");

      // BETA's roster row survives and STILL SAYS DISPATCHABLE. That is the
      // truth this instance holds: nothing in section 01 tells a requester that
      // an owner ended a grant, so its own grant row is still active, and a row
      // that said `grant_revoked` here would be reporting a fact it has not
      // been told. It learns on its next exchange, which is where the refusal
      // belongs and where `conversation-continuity.e2e.test.ts` asserts it
      // reaches the person who was typing.
      const afterRevoke = await beta.rpc<ImportedList>("a2a.imported.list", {});
      expect(afterRevoke.imported).toHaveLength(1);
      expect(afterRevoke.imported[0].dispatchable).toBe(true);
    },
    SUITE_TIMEOUT_MS,
  );
});

/**
 * The signed status call a peer makes, built here rather than through BETA's
 * RPC so the assertion is about ALPHA's route and not about BETA's client.
 *
 * It reads BETA's own identity file, which is the same key BETA signed the
 * pairing with, so this is the real peer speaking and not a stand-in.
 */
async function signedPairingStatus(params: {
  alphaHttpUrl: string;
  beta: EasyInstancePair["beta"];
  requestId: string;
  shareToken: string;
}): Promise<{ state: string }> {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const identity = JSON.parse(
    readFileSync(join(params.beta.stateDir, "a2a", "identity.json"), "utf8"),
  ) as { publicKeyPem: string; privateKeyPem: string; keyId: string };
  const { publicKeyRawBase64UrlFromPem } = await import("../../src/infra/device-identity.js");
  const publicKey = publicKeyRawBase64UrlFromPem(identity.publicKeyPem);

  const url = `${params.alphaHttpUrl}/__a2a__/pair/status`;
  const body = JSON.stringify({
    v: A2A_PAIRING_WIRE_VERSION,
    publicKey,
    requestId: params.requestId,
    // The answer is about ONE publication, and the caller names it with the
    // token it was given rather than with one of the owner's internal ids.
    shareToken: params.shareToken,
  });
  const headers = await signA2aRequest({
    method: "POST",
    url,
    body,
    keyId: identity.keyId,
    privateKeyPem: identity.privateKeyPem,
    nonce: randomUUID(),
  });
  const response = await fetch(url, { method: "POST", headers, body });
  expect(response.ok, `status call refused: ${response.status} ${await response.clone().text()}`).toBe(true);
  return (await response.json()) as { state: string };
}
