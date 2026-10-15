/**
 * Two instances that each import the other, and what survives a restart.
 *
 * Author: lane `{01}` (section 01, A2A identity and pairing). The harness --
 * `player-one-instance.ts`, `startPlayerOneInstancePair`, `waitForProvisionedAgent` -- is
 * lane `{07}`'s and is used here unchanged.
 *
 * `pairing-journey.e2e.test.ts` is one pairing from end to end. This is the
 * second half of section 01's chunk C: RECIPROCITY, which is where an identity
 * shared between two grants can go wrong, and RESTART, which is where durable
 * state can quietly come back different.
 *
 * WHAT IT PROVES, in the order the assertions run.
 *
 *  1. Two instances pair in BOTH directions at once. Each side ends with ONE
 *     peer row for the other -- the identity is shared, because it is a key and
 *     a key is one thing -- and TWO grants on it, an import and an export, with
 *     their own ids and their own states.
 *  2. Ending one does not touch the other. The export is revoked on alpha, and
 *     the import alpha holds on beta keeps working: the two are authority in
 *     opposite directions and nothing about them is symmetric.
 *  3. A restart brings back exactly what was there. The peer, both grants with
 *     their states, and the roster row; the revoked grant stays revoked, which
 *     is the direction that matters -- a resurrection would be access nobody
 *     granted twice.
 *  4. A registration survives a profile change on the other side, and stays
 *     in the roster while that side is off: an import is a registration and
 *     not a connection, and an operator who cannot see it cannot decide
 *     anything about it.
 *  5. A pairing that has not been approved yet survives a restart of the
 *     REQUESTER, code and all, and can still be approved and claimed
 *     afterwards.
 *
 * WHAT IT DOES NOT PROVE. An expired request is not faked here: the TTL is ten
 * minutes and a test that waits it out is a test nobody runs. Expiry is pinned
 * where it can be driven honestly, in `src/a2a/store/pairing-requests.test.ts`
 * (a prune on read, with an injected clock). And `dispatchable` here is about
 * AUTHORITY, not reachability: section 02 chunk B landed the transport, so a
 * live grant says true even while the other instance is switched off. Whether a
 * message actually crosses is `conversation-round-trip.e2e.test.ts`.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { A2A_PAIRING_WIRE_VERSION } from "../../src/a2a/contract.js";
import { signA2aRequest } from "../../src/a2a/request-auth.js";
import { personRpc, stopPersonClient } from "./person-client.js";
import {
  startPlayerOneInstancePair,
  waitForProvisionedAgent,
  type PlayerOneInstance,
  type PlayerOneInstancePair,
} from "./player-one-instance.js";

const SUITE_TIMEOUT_MS = 10 * 60 * 1000;

/** An agent a full boot really registers, unlike `main`. */
const PROVISIONED_AGENT_ID = "general";

type PublishResult = { publication: { publicationId: string; hostAgentId: string }; shareUrl: string };
type RequestResult = { request: { requestId: string } };
type CodeResult = { code: string };
type ClaimResult = { state: string; imported?: { localAgentId: string; grantId: string; dispatchable: boolean } };
type ImportedList = { imported: Array<{ localAgentId: string; dispatchable: boolean; reason?: string }> };
type PairList = { requests: Array<{ requestId: string; direction: string; holdsCode: boolean }> };
type PeerList = {
  peers: Array<{ peerId: string; keyId: string; isSelf: boolean; label?: string }>;
  grants: Array<{ grantId: string; direction: string; state: string; granteePeerId: string }>;
};

let pair: PlayerOneInstancePair;

beforeAll(async () => {
  pair = await startPlayerOneInstancePair({
    boot: "full",
    startTimeoutMs: SUITE_TIMEOUT_MS,
    env: ({ httpUrl }) => ({ PLAYER_ONE_GATEWAY_PUBLIC_URL: httpUrl }),
  });
  await Promise.all([
    waitForProvisionedAgent(pair.alpha, { agentId: PROVISIONED_AGENT_ID }),
    waitForProvisionedAgent(pair.beta, { agentId: PROVISIONED_AGENT_ID }),
  ]);
}, SUITE_TIMEOUT_MS);

afterAll(async () => {
  await Promise.allSettled([stopPersonClient(pair.alpha), stopPersonClient(pair.beta)]);
  await pair?.stop();
});

/**
 * One whole pairing, from the requester's paste to the roster row.
 *
 * Both directions are the same five steps with the sides swapped, so they are
 * written once: a second copy would be where the two directions quietly stop
 * being the same protocol.
 */
async function pairThem(params: {
  owner: PlayerOneInstance;
  requester: PlayerOneInstance;
  label: string;
}): Promise<{ shareUrl: string; shareToken: string; grantId: string; localAgentId: string }> {
  const published = await params.owner.rpc<PublishResult>("a2a.publish", {
    agentId: PROVISIONED_AGENT_ID,
    displayName: `${params.owner.name} general`,
  });
  // The paste goes as the PERSON too: the outbound guard reaches a literal
  // loopback address only for a person-driven connection, and these instances
  // pair over 127.0.0.1.
  const requested = await personRpc<RequestResult>(params.requester, "a2a.pair.request", {
    url: published.shareUrl,
    label: params.label,
  });
  // The two human-only calls go as the PERSON: the runtime refuses them to a
  // connection that declares itself automation, and the fixture's operator
  // client is cli-mode by construction.
  const code = await personRpc<CodeResult>(params.requester, "a2a.pair.code", {
    requestId: requested.request.requestId,
  });
  const pending = await params.owner.rpc<PairList>("a2a.pair.list", { direction: "export" });
  const waiting = pending.requests.find((request) => !request.holdsCode);
  expect(waiting, `${params.owner.name} has no incoming pairing to approve`).toBeTruthy();
  const approved = await personRpc<{ grant: { grantId: string } }>(params.owner, "a2a.pair.approve", {
    requestId: waiting?.requestId,
    code: code.code,
  });
  // The requester's person confirms the code was accepted. Human-only since the
  // key-binding review: the page polls, and a person finishes.
  const claimed = await personRpc<ClaimResult>(params.requester, "a2a.pair.claim", {
    requestId: requested.request.requestId,
  });
  expect(claimed.state).toBe("approved");
  expect(claimed.imported?.localAgentId).toBeTruthy();
  return {
    shareUrl: published.shareUrl,
    // The token off the link, which is how a peer names a publication on the
    // wire now. The agent id is the owner's own and a caller never sends it.
    shareToken: published.shareUrl.split("/__a2a__/share/")[1] ?? "",
    grantId: approved.grant.grantId,
    localAgentId: String(claimed.imported?.localAgentId),
  };
}

/** The signed status call a peer makes, as that peer, over real HTTP. */
async function signedPairingStatus(params: {
  ownerHttpUrl: string;
  requester: PlayerOneInstance;
  shareToken: string;
}): Promise<{ state: string }> {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const identity = JSON.parse(readFileSync(join(params.requester.stateDir, "a2a", "identity.json"), "utf8")) as {
    publicKeyPem: string;
    privateKeyPem: string;
    keyId: string;
  };
  const { publicKeyRawBase64UrlFromPem } = await import("../../src/infra/device-identity.js");
  const url = `${params.ownerHttpUrl}/__a2a__/pair/status`;
  const body = JSON.stringify({
    v: A2A_PAIRING_WIRE_VERSION,
    publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
    // The request id is the requester's own and the owner does not know it, so
    // the answer comes from the GRANT for the publication the token names.
    // That is the point: this is the question "may I still use THIS" and not
    // "what happened to that form I filled in".
    requestId: randomUUID(),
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

function grantsFor(peers: PeerList, direction: string): PeerList["grants"] {
  return peers.grants.filter((grant) => grant.direction === direction);
}

describe("two instances that import each other", () => {
  it(
    "keeps one identity and two independent grants, and brings both back after a restart",
    async () => {
      const { alpha, beta } = pair;

      // --- both directions, one after the other --------------------------
      const betaImportsAlpha = await pairThem({ owner: alpha, requester: beta, label: "alpha" });
      const alphaImportsBeta = await pairThem({ owner: beta, requester: alpha, label: "beta" });

      // --- one identity per side ------------------------------------------
      const alphaPeers = await alpha.rpc<PeerList>("a2a.peer.list", {});
      const others = alphaPeers.peers.filter((peer) => !peer.isSelf);
      expect(others).toHaveLength(1);
      // Both of alpha's grants name that same peer row: an identity is a key,
      // and a second row for the same key would be two identities for one
      // instance, which is how a revocation misses half of what it should end.
      const alphaExport = grantsFor(alphaPeers, "export");
      const alphaImport = grantsFor(alphaPeers, "import");
      expect(alphaExport).toHaveLength(1);
      expect(alphaImport).toHaveLength(1);
      expect(alphaExport[0].grantId).not.toBe(alphaImport[0].grantId);
      expect(alphaExport[0].state).toBe("active");
      expect(alphaImport[0].state).toBe("active");

      const betaPeers = await beta.rpc<PeerList>("a2a.peer.list", {});
      expect(betaPeers.peers.filter((peer) => !peer.isSelf)).toHaveLength(1);
      expect(grantsFor(betaPeers, "export")).toHaveLength(1);
      expect(grantsFor(betaPeers, "import")).toHaveLength(1);

      // Each side rostered exactly one agent from the other.
      expect((await alpha.rpc<ImportedList>("a2a.imported.list", {})).imported).toHaveLength(1);
      expect((await beta.rpc<ImportedList>("a2a.imported.list", {})).imported).toHaveLength(1);

      // --- a profile change does not disturb a registration ----------------
      // The local id is minted once, from the grant, and never recomputed: a
      // rename on the other side, a retry or a reconnect all find the row that
      // exists. Re-publishing under a new name is the only profile change an
      // operator can make from here, so it is the one worth asserting.
      await alpha.rpc("a2a.publish", { agentId: PROVISIONED_AGENT_ID, displayName: "Alpha renamed" });
      const betaRoster = await beta.rpc<ImportedList>("a2a.imported.list", {});
      expect(betaRoster.imported).toHaveLength(1);
      expect(betaRoster.imported[0].localAgentId).toBe(betaImportsAlpha.localAgentId);

      // --- visible while the other side is off ------------------------------
      // An import is a registration, not a connection. It stays in the roster
      // with the peer unreachable, because an operator who cannot see it cannot
      // decide anything about it.
      await alpha.stop({ keepHome: true });
      const whileOffline = await beta.rpc<ImportedList>("a2a.imported.list", {});
      expect(whileOffline.imported).toHaveLength(1);
      // Still dispatchable, and that is the truthful answer rather than a stale
      // one: the roster reports the AUTHORITY a person granted, which a
      // switched-off peer has not withdrawn. Reachability is learned by trying,
      // and an unreachable peer answers `peer_unreachable` on the exchange.
      expect(whileOffline.imported[0].dispatchable).toBe(true);
      await alpha.restart({ startTimeoutMs: SUITE_TIMEOUT_MS });
      await waitForProvisionedAgent(alpha, { agentId: PROVISIONED_AGENT_ID });

      // --- ending one does not end the other -------------------------------
      await alpha.rpc("a2a.grant.revoke", { grantId: betaImportsAlpha.grantId });

      // Beta can no longer use alpha's agent.
      expect(
        (
          await signedPairingStatus({
            ownerHttpUrl: alpha.httpUrl,
            requester: beta,
            shareToken: betaImportsAlpha.shareToken,
          })
        ).state,
      ).toBe("unknown");
      // And alpha can still use beta's, which is the independence being tested:
      // the two grants are authority in opposite directions.
      expect(
        (
          await signedPairingStatus({
            ownerHttpUrl: beta.httpUrl,
            requester: alpha,
            shareToken: alphaImportsBeta.shareToken,
          })
        ).state,
      ).toBe("approved");

      // --- a restart brings back what was there ----------------------------
      await alpha.restart({ startTimeoutMs: SUITE_TIMEOUT_MS });
      await waitForProvisionedAgent(alpha, { agentId: PROVISIONED_AGENT_ID });

      const afterRestart = await alpha.rpc<PeerList>("a2a.peer.list", {});
      expect(afterRestart.peers.filter((peer) => !peer.isSelf)).toHaveLength(1);
      expect(afterRestart.peers.find((peer) => !peer.isSelf)?.keyId).toBe(others[0].keyId);
      // The revoked grant is still revoked. A resurrection here would be access
      // nobody granted twice, and it is the one direction worth asserting
      // hard: the live grant coming back is convenience, the dead one coming
      // back is a security defect.
      const revoked = afterRestart.grants.find((grant) => grant.grantId === betaImportsAlpha.grantId);
      expect(revoked?.state).toBe("revoked");
      expect(grantsFor(afterRestart, "import")[0].state).toBe("active");

      // The roster row survived with it, and its live grant still says so.
      const importedAfterRestart = await alpha.rpc<ImportedList>("a2a.imported.list", {});
      expect(importedAfterRestart.imported).toHaveLength(1);
      expect(importedAfterRestart.imported[0].localAgentId).toBe(alphaImportsBeta.localAgentId);
      expect(importedAfterRestart.imported[0].dispatchable).toBe(true);

      // The share link is still there for the operator who reopens the page.
      // It is derived, not stored, so this also says the restarted process
      // still knows its own address.
      const publicationsAfterRestart = await alpha.rpc<{
        publications: Array<{ isLocal: boolean; hostAgentId: string; cardUrl?: string; shareUrl?: string }>;
      }>("a2a.publication.list", {});
      const ours = publicationsAfterRestart.publications.find(
        (publication) => publication.isLocal && publication.hostAgentId === PROVISIONED_AGENT_ID,
      );
      // The token survived the restart on the row, and the link is rebuilt from
      // it: a token that had been re-minted on boot would silently break every
      // link an operator had already sent out.
      expect(ours?.shareUrl).toBe(betaImportsAlpha.shareUrl);

      // And the peer that still has a grant is still answered, by the process
      // that was restarted, over a signature it verifies against the key it
      // read back off disk.
      expect(
        (
          await signedPairingStatus({
            ownerHttpUrl: beta.httpUrl,
            requester: alpha,
            shareToken: alphaImportsBeta.shareToken,
          })
        ).state,
      ).toBe("approved");
      expect(
        (
          await signedPairingStatus({
            ownerHttpUrl: alpha.httpUrl,
            requester: beta,
            shareToken: betaImportsAlpha.shareToken,
          })
        ).state,
      ).toBe("unknown");
    },
    SUITE_TIMEOUT_MS,
  );

  it(
    "keeps an unapproved pairing, and its code, across a restart of the requester",
    async () => {
      const { alpha, beta } = pair;

      // Alpha publishes a SECOND agent so this pairing is its own: the first
      // test left a live grant on `general`, and a request for an agent the
      // requester already has is refused as `already_requested`, which is
      // correct and is not what this case is about.
      const published = await alpha.rpc<PublishResult>("a2a.publish", {
        agentId: "coordinator",
        displayName: "Alpha coordinator",
      });
      const requested = await personRpc<RequestResult>(beta, "a2a.pair.request", {
        url: published.shareUrl,
        label: "alpha",
      });
      const before = await personRpc<CodeResult>(beta, "a2a.pair.code", {
        requestId: requested.request.requestId,
      });
      expect(before.code).toBeTruthy();

      await beta.restart({ startTimeoutMs: SUITE_TIMEOUT_MS });
      await waitForProvisionedAgent(beta, { agentId: PROVISIONED_AGENT_ID });

      // The code is the same one the person is holding on a sticky note. A new
      // one would make them read out something the other side cannot approve.
      const after = await personRpc<CodeResult>(beta, "a2a.pair.code", {
        requestId: requested.request.requestId,
      });
      expect(after.code).toBe(before.code);

      // And the pairing still completes on it.
      const waiting = (await alpha.rpc<PairList>("a2a.pair.list", { direction: "export" })).requests.find(
        (request) => !request.holdsCode,
      );
      expect(waiting).toBeTruthy();
      await personRpc(alpha, "a2a.pair.approve", { requestId: waiting?.requestId, code: after.code });
      const claimed = await personRpc<ClaimResult>(beta, "a2a.pair.claim", {
        requestId: requested.request.requestId,
      });
      expect(claimed.state).toBe("approved");
      expect((await beta.rpc<ImportedList>("a2a.imported.list", {})).imported).toHaveLength(2);
    },
    SUITE_TIMEOUT_MS,
  );
});
