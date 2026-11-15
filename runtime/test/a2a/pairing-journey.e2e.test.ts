/**
 * Two instances pair under pairing wire 4, and a link that leads anywhere else
 * cannot complete.
 *
 * Author: lane `{01}` (section 01, A2A identity and pairing), rewritten for wire
 * 4 by lane `{wire4b}`. The harness is lane `{07}`'s and the paired setup is
 * `paired-conversation.ts`, both used here unchanged.
 *
 * THE ONE PAIRED FILE FOR WIRE 4. Everything below goes through real processes,
 * real HTTP between them, real RFC 9421 signatures and the operator RPCs the
 * Connections page calls. The only things standing in for people are the test
 * copying a code out of one instance and pasting it into the other, which is
 * exactly what the two people do. Four claims, in the order they run:
 *
 * 1. A GENUINE PAIRING COMPLETES through the page's RPCs. It is the setup's
 *    (`pairInstances`, the shared helper every other paired scenario uses, so
 *    this run is also that helper's proof under wire 4), and a message crosses.
 * 2. A FORGED LINK CANNOT COMPLETE AND THE ASKING SIDE IMPORTS NOTHING. The
 *    link leads to a third listener that takes the request and the asking
 *    side's proof exactly as an owner would, never learns the code (our person
 *    sends that to their friend, not to the link), and answers `approved`
 *    anyway: with no proof, with a made-up one, and with the asking side's own
 *    proof handed back. Every one is refused and counted, the fifth ends the
 *    request, and nothing the listener was sent contains the code.
 * 3. A WRONG CODE IS REFUSED AND COUNTED on the owner's side, and grants
 *    nothing.
 * 4. AN EXISTING CONNECTION STILL CHATS AFTER THE MIGRATION. Both instances are
 *    stopped, their pairing tables are put back into the wire 3 shape (the two
 *    proof columns dropped, with the live requests of step 3 still in them),
 *    and both boot again, which runs the one-time migration for real: the
 *    requests in flight are gone, the grant and the import are untouched, and a
 *    message crosses the connection made in step 1. Then the same link is
 *    asked again and completes on the migrated table, with the code pasted
 *    untidily, which is the ONE decoder's forgiveness end to end.
 *
 * WHAT "A MESSAGE CROSSES" MEANS IN STEPS 1 AND 4. The importer's person asks,
 * and the host's agent answers with a `teammate` send to the hosted chat's own
 * key, which is the only thing that crosses since a shared chat became a team
 * chat (operator, 2026-09-21). Each time, the prose the agent ends its turn with
 * is shown to be in the host's chat and nowhere on the importer.
 *
 * WHAT STEP 4 IS NOT. The connection it keeps was made by THIS build, not by a
 * wire 3 build: there is no wire 3 build to boot here. What is put back is the
 * table the migration keys on, and the grant tables wire 4 never touches are as
 * a wire 3 pairing would have left them, row for row.
 *
 * NOT HERE, AND WHERE IT IS. A replayed approval, the secret never reaching a
 * log, and every refusal's mutation proof are pinned at unit level
 * (`src/a2a/pairing/outgoing.test.ts`, `secret-never-logged.test.ts`). The
 * agent tool's half is `src/agents/tools/a2a-connections.pairing.test.ts`,
 * through the runner's real calling convention.
 */

import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { A2A_PAIRING_WIRE_VERSION } from "../../src/a2a/contract.js";
import {
  A2A_PAIRING_CODE_MAX_ATTEMPTS,
  A2A_PAIRING_SECRET_LENGTH,
  formatA2aPairingSecret,
  generateA2aPairingSecret,
  normalizeA2aPairingSecret,
} from "../../src/a2a/pairing-code.js";
import { publicKeyRawBase64UrlFromPem } from "../../src/infra/device-identity.js";
import { requireNodeSqlite } from "../../src/infra/node-sqlite.js";
import { HARNESS_RESPONSES_MODEL, waitForResponsiveInstance } from "./harness-provider.js";
import {
  exchangeBySend,
  hostedChatText,
  importerSideText,
  startPairedConversation,
  type PairedConversation,
} from "./paired-conversation.js";
import {
  approvePairing,
  claimPairing,
  findOwnerPairingRequest,
  publishAgent,
  readPairingCode,
  requestPairing,
  stopPeople,
  PROVISIONED_AGENT_ID,
} from "./pairing-steps.js";
import { personRpc } from "./person-client.js";
import type { PlayerOneInstance } from "./player-one-instance.js";

/** Two full boots, a pairing, and later two more boots. Generous, and still bounded. */
const SUITE_TIMEOUT_MS = 25 * 60 * 1000;

type ImportedList = { imported: Array<{ localAgentId: string; dispatchable: boolean; reason?: string }> };
type PairList = {
  requests: Array<{
    requestId: string;
    direction: string;
    holdsCode: boolean;
    attempts: number;
    publicationId: string;
  }>;
};
type PeerList = { grants: Array<{ grantId: string; state: string; direction: string }> };
type Roster = { agents: Array<{ id: string; name?: string; executionKind?: string }> };

let paired: PairedConversation;

beforeAll(async () => {
  paired = await startPairedConversation({ timeoutMs: SUITE_TIMEOUT_MS, names: ["wire4-owner", "wire4-requester"] });
}, SUITE_TIMEOUT_MS);

// A failing case keeps both temp homes: why a peer was refused lives in the
// receiving instance's gateway log and nowhere else.
let anyCaseFailed = false;
afterEach((ctx) => {
  if (ctx.task.result?.state === "fail") {
    anyCaseFailed = true;
  }
});

afterAll(async () => {
  await forged?.stop();
  await paired?.stop({ keepHome: anyCaseFailed });
});

/**
 * One message across the connection step 1 made, answered by the agent on the
 * other instance.
 *
 * A SHARED CHAT IS A TEAM CHAT (operator, 2026-09-21), so the answer is the
 * agent's `teammate` send to the hosted chat's own key and never its prose. The
 * exchange is `exchangeBySend`'s: three nonces, none an echo of another.
 */
async function messageCrosses(tag: string): Promise<void> {
  const { ask, sent, closing } = await exchangeBySend(paired, { label: tag });
  // It reached the HOST's chat, so the answer is the other instance's and not
  // something made on this one.
  const theirs = await hostedChatText(paired);
  expect(theirs).toContain(ask);
  const mine = await importerSideText(paired);
  expect(mine).toContain(sent);
  // THE NEGATIVE CONTROL: PROSE DOES NOT CROSS. The line the host's agent ended
  // its turn with is in the host's own chat, and nowhere on this side, read
  // after the exchange came to rest.
  expect(theirs, "the host's closing prose is not in its own chat").toContain(closing);
  expect(mine, "the host's prose reached the importer").not.toContain(closing);
}

/** The a2a agents in an instance's roster: what "imported" finally means to a person. */
async function importedRosterIds(instance: PlayerOneInstance): Promise<string[]> {
  const roster = await instance.rpc<Roster>("agents.list", {});
  return roster.agents.filter((agent) => agent.executionKind === "a2a").map((agent) => agent.id);
}

// ---------------------------------------------------------------------------
// The forged link: a listener that is not the friend's installation
// ---------------------------------------------------------------------------

type ForgedOwner = {
  shareUrl: string;
  shareToken: string;
  /** Every body it was sent, as text, so the test can look for what must never be in one. */
  bodies: Array<{ path: string; text: string }>;
  /** How the next `approved` is spelt. */
  spelling: "no_proof" | "made_up" | "reflected";
  stop: () => Promise<void>;
};

let forged: ForgedOwner | undefined;

/**
 * What answers a link that does not lead to the friend: it speaks the pairing
 * wire faithfully, has its own key, and says `approved` without the code,
 * because it was never given the code and nothing it was sent contains it.
 */
async function startForgedOwner(): Promise<ForgedOwner> {
  const { publicKey } = generateKeyPairSync("ed25519");
  const peerPublicKey = publicKeyRawBase64UrlFromPem(publicKey.export({ type: "spki", format: "pem" }).toString());
  const shareToken = randomBytes(32).toString("base64url");
  const requestId = randomUUID();
  const state: Pick<ForgedOwner, "bodies" | "spelling"> = { bodies: [], spelling: "no_proof" };
  let lastRequesterProof: string | undefined;

  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const route = request.url ?? "";
      state.bodies.push({ path: route, text });
      const answer = (body: Record<string, unknown>): void => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ v: A2A_PAIRING_WIRE_VERSION, ...body }));
      };
      if (route.endsWith("/pair/request")) {
        answer({ requestId, expiresAtMs: Date.now() + 600_000, peerPublicKey, hostAgentId: PROVISIONED_AGENT_ID });
        return;
      }
      if (route.endsWith("/pair/prove")) {
        lastRequesterProof = (JSON.parse(text) as { proof?: string }).proof;
        answer({ state: "waiting" });
        return;
      }
      if (route.endsWith("/pair/status")) {
        const proof =
          state.spelling === "made_up"
            ? randomBytes(32).toString("base64url")
            : state.spelling === "reflected"
              ? lastRequesterProof
              : undefined;
        answer({ state: "approved", peerPublicKey, hostAgentId: PROVISIONED_AGENT_ID, ...(proof ? { proof } : {}) });
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return Object.assign(state, {
    shareToken,
    shareUrl: `http://127.0.0.1:${port}/__a2a__/share/${shareToken}`,
    stop: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  });
}

// ---------------------------------------------------------------------------
// The migration, replayed on a real instance's database
// ---------------------------------------------------------------------------

const PROOF_COLUMNS = ["requester_proof", "owner_proof"] as const;

function pairingTable(instance: PlayerOneInstance): { columns: string[]; rows: number } {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(path.join(instance.stateDir, "1p.db"), { readOnly: true });
  try {
    const columns = (db.prepare("PRAGMA table_info(a2a_pairing_requests)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    const rows = (db.prepare("SELECT COUNT(*) AS n FROM a2a_pairing_requests").get() as { n: number }).n;
    return { columns, rows };
  } finally {
    db.close();
  }
}

/** Back to the shape a wire 3 build left: no proof columns, whatever rows are there kept. */
function rewindToWire3Shape(instance: PlayerOneInstance): void {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(path.join(instance.stateDir, "1p.db"));
  try {
    for (const column of PROOF_COLUMNS) {
      db.exec(`ALTER TABLE a2a_pairing_requests DROP COLUMN ${column}`);
    }
  } finally {
    db.close();
  }
}

describe("two instances pair under pairing wire 4", () => {
  it(
    "completes a genuine pairing through the page's RPCs, and a message crosses",
    async () => {
      const { owner, requester } = paired;
      // The setup paired them: publish, request, code, approve, claim, each the
      // RPC the page makes. What that left behind, on both sides:
      expect(paired.paired.importedAgentId).toBeTruthy();
      expect(paired.paired.dispatchable, paired.paired.reason).toBe(true);
      const grants = await owner.rpc<PeerList>("a2a.peer.list", {});
      expect(grants.grants.find((grant) => grant.grantId === paired.paired.grantId)).toMatchObject({
        state: "active",
        direction: "export",
      });
      expect((await requester.rpc<ImportedList>("a2a.imported.list", {})).imported).toHaveLength(1);
      // In the roster under the name the owner AUTHORED for the share.
      const roster = await requester.rpc<Roster>("agents.list", {});
      const row = roster.agents.find((agent) => agent.id === paired.paired.importedAgentId);
      expect(row?.executionKind).toBe("a2a");
      expect(row?.name).toBe("Owner general");

      // Nothing is left waiting on either page, and the finished request cannot
      // be finished again: a double press makes no second roster row.
      expect((await owner.rpc<PairList>("a2a.pair.list", {})).requests).toEqual([]);
      expect((await requester.rpc<PairList>("a2a.pair.list", {})).requests).toEqual([]);
      await expect(personRpc(requester, "a2a.pair.claim", { requestId: paired.paired.requestId })).rejects.toThrow(
        /unknown_request/,
      );
      expect(await importedRosterIds(requester)).toEqual([paired.paired.importedAgentId]);

      // The wire 4 table, which step 4 takes away and the boot puts back.
      expect(pairingTable(owner).columns).toEqual(expect.arrayContaining([...PROOF_COLUMNS]));

      await messageCrosses("before");
    },
    SUITE_TIMEOUT_MS,
  );

  it(
    "cannot complete a forged link, and the asking side imports nothing",
    async () => {
      const { requester } = paired;
      forged = await startForgedOwner();
      const importedBefore = (await requester.rpc<ImportedList>("a2a.imported.list", {})).imported;
      const rosterBefore = await importedRosterIds(requester);

      // The person pastes the link they were given. It looks like any other.
      const requestId = await requestPairing({ requester, shareUrl: forged.shareUrl, label: "not my friend" });
      const code = await readPairingCode({ requester, requestId });
      const secret = normalizeA2aPairingSecret(code);
      expect(secret).toHaveLength(A2A_PAIRING_SECRET_LENGTH);
      expect(code).toBe(formatA2aPairingSecret(secret ?? ""));

      // CONTROL: the listener really was asked and really was sent a proof, so
      // the refusals below are about what it answered and not a dead socket.
      expect(
        forged.bodies
          .filter((body) => body.path.includes("/pair/"))
          .map((body) => body.path.replace(/^.*\/pair\//, "")),
      ).toEqual(["request", "prove"]);

      const spellings: Array<ForgedOwner["spelling"]> = ["no_proof", "made_up", "reflected", "no_proof"];
      for (const [index, spelling] of spellings.entries()) {
        forged.spelling = spelling;
        // The page's beat and the page's finish, alternately: both refuse.
        const method = index % 2 === 0 ? "a2a.pair.poll" : "a2a.pair.claim";
        await expect(personRpc(requester, method, { requestId }), `${spelling} over ${method}`).rejects.toThrow(
          /peer_unproven/,
        );
        // Counted on OUR row, which is what ends a link that keeps lying.
        const row = (await requester.rpc<PairList>("a2a.pair.list", {})).requests.find(
          (entry) => entry.requestId === requestId,
        );
        expect(row?.attempts, spelling).toBe(index + 1);
        expect((await requester.rpc<ImportedList>("a2a.imported.list", {})).imported).toEqual(importedBefore);
      }
      expect(spellings.length).toBe(A2A_PAIRING_CODE_MAX_ATTEMPTS - 1);

      // The last one ends the request. A person starts again, with a real link.
      await expect(personRpc(requester, "a2a.pair.claim", { requestId })).rejects.toThrow(/peer_unproven_ended/);
      expect((await requester.rpc<PairList>("a2a.pair.list", {})).requests).toEqual([]);
      await expect(personRpc(requester, "a2a.pair.claim", { requestId })).rejects.toThrow(/unknown_request/);

      // NOTHING was imported: not a roster row, not an import, not a grant.
      expect((await requester.rpc<ImportedList>("a2a.imported.list", {})).imported).toEqual(importedBefore);
      expect(await importedRosterIds(requester)).toEqual(rosterBefore);

      // And the code never went to whatever answered the link, in any form it
      // was shown in. The share token is the control: the bodies are readable.
      const sent = forged.bodies.map((body) => body.text).join("\n");
      expect(sent).toContain(forged.shareToken);
      expect(sent).not.toContain(code);
      expect(sent.toUpperCase()).not.toContain(secret ?? "no secret");
    },
    SUITE_TIMEOUT_MS,
  );

  it(
    "refuses and counts a wrong code, keeps the connection through the migration, and pairs again on the migrated table",
    async () => {
      // THE OTHER WAY ROUND, because each side has one provisioned agent and
      // the first direction is taken: the requester of step 1 owns this one.
      const owner = paired.requester;
      const requester = paired.owner;
      const published = await publishAgent({ owner, displayName: "Requester general" });
      const firstRequestId = await requestPairing({ requester, shareUrl: published.shareUrl, label: "reverse" });
      const firstCode = await readPairingCode({ requester, requestId: firstRequestId });
      const ownerRequestId = await findOwnerPairingRequest({ owner, publicationId: published.publicationId });

      // --- a wrong code: well formed, and not the one -----------------------
      const wrong = formatA2aPairingSecret(generateA2aPairingSecret());
      expect(wrong).not.toBe(firstCode);
      const exportGrants = async (): Promise<number> =>
        (await owner.rpc<PeerList>("a2a.peer.list", {})).grants.filter((grant) => grant.direction === "export").length;
      expect(await exportGrants()).toBe(0);
      await expect(personRpc(owner, "a2a.pair.approve", { requestId: ownerRequestId, code: wrong })).rejects.toThrow(
        /invalid_code/,
      );
      const counted = (await owner.rpc<PairList>("a2a.pair.list", { direction: "export" })).requests.find(
        (entry) => entry.requestId === ownerRequestId,
      );
      expect(counted?.attempts).toBe(1);
      expect(counted?.holdsCode).toBe(false);
      expect(await exportGrants()).toBe(0);
      // The asking side is told nothing by it: still pending, nothing imported.
      expect(
        (await personRpc<{ state: string }>(requester, "a2a.pair.poll", { requestId: firstRequestId })).state,
      ).toBe("pending");

      // --- the migration, with those two requests in flight -----------------
      expect(pairingTable(owner).rows).toBeGreaterThan(0);
      expect(pairingTable(requester).rows).toBeGreaterThan(0);
      await stopPeople(paired.owner, paired.requester);
      await Promise.all([paired.owner.stop({ keepHome: true }), paired.requester.stop({ keepHome: true })]);
      for (const instance of [paired.owner, paired.requester]) {
        rewindToWire3Shape(instance);
        const rewound = pairingTable(instance);
        expect(rewound.columns).not.toEqual(expect.arrayContaining([PROOF_COLUMNS[0]]));
        expect(rewound.columns).not.toEqual(expect.arrayContaining([PROOF_COLUMNS[1]]));
        expect(rewound.rows, "the requests in flight are what the migration has to end").toBeGreaterThan(0);
      }
      await Promise.all([
        paired.owner.restart({ startTimeoutMs: SUITE_TIMEOUT_MS }),
        paired.requester.restart({ startTimeoutMs: SUITE_TIMEOUT_MS }),
      ]);
      await Promise.all([waitForResponsiveInstance(paired.owner), waitForResponsiveInstance(paired.requester)]);
      // The host's chat is pointed at the harness model again. A session
      // setting lost in a restart is not what this case is about, and it would
      // read here as a connection that stopped chatting.
      await paired.owner.rpc("sessions.patch", { key: paired.hostedChatKey, model: HARNESS_RESPONSES_MODEL });

      for (const instance of [paired.owner, paired.requester]) {
        const migrated = pairingTable(instance);
        expect(migrated.columns).toEqual(expect.arrayContaining([...PROOF_COLUMNS]));
        // Every request in flight ended, once, with the column adds.
        expect(migrated.rows).toBe(0);
        expect((await instance.rpc<PairList>("a2a.pair.list", {})).requests).toEqual([]);
      }
      // The connection of step 1 is untouched: the grant, the import, the row.
      const grants = await paired.owner.rpc<PeerList>("a2a.peer.list", {});
      expect(grants.grants.find((grant) => grant.grantId === paired.paired.grantId)?.state).toBe("active");
      const imported = await paired.requester.rpc<ImportedList>("a2a.imported.list", {});
      expect(imported.imported).toHaveLength(1);
      expect(imported.imported[0]).toMatchObject({ localAgentId: paired.paired.importedAgentId, dispatchable: true });
      // AND IT STILL CHATS.
      await messageCrosses("after");

      // --- the same link again, on the migrated table ------------------------
      // The old request went with the migration, so its code is dead...
      await expect(personRpc(requester, "a2a.pair.claim", { requestId: firstRequestId })).rejects.toThrow(
        /unknown_request/,
      );
      // ...and a person asks again, as the page would tell them to.
      const requestId = await requestPairing({ requester, shareUrl: published.shareUrl, label: "reverse" });
      const code = await readPairingCode({ requester, requestId });
      expect(code).not.toBe(firstCode);
      const again = await findOwnerPairingRequest({ owner, publicationId: published.publicationId });
      // PASTED UNTIDILY: lower case, spaces for hyphens, padding at both ends.
      // The page sends exactly this; the ONE decoder forgives it.
      const untidy = `  ${code.toLowerCase().replaceAll("-", "  ")} `;
      expect(untidy).not.toBe(code);
      const grantId = await approvePairing({ owner, ownerRequestId: again, code: untidy });
      expect(grantId).toBeTruthy();
      // The page's beat sees a PROVED yes, and the claim imports.
      expect((await personRpc<{ state: string }>(requester, "a2a.pair.poll", { requestId })).state).toBe("approved");
      const claimed = await claimPairing({ requester, requestId });
      expect(claimed.dispatchable, claimed.reason).toBe(true);
      expect(await importedRosterIds(requester)).toEqual([claimed.importedAgentId]);
    },
    SUITE_TIMEOUT_MS,
  );
});
