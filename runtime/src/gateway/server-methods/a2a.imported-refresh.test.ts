/**
 * Asking a shared agent's own installation for its card again.
 *
 * Through the REAL collaborators, the way `a2a/profile/service.test.ts` does
 * it: a real card server on loopback, the real outbound guard, the real store
 * and the real config writer, reached through the gated handler map the gateway
 * registers rather than by calling the service directly.
 *
 * THE CASE WORTH THE SETUP is the peer that will not answer. It is not a
 * refusal: the service returns the card the row already carried with
 * `fetched: false`, and a handler that reported a failure there would take away
 * a name the operator approved because somebody else's box was switched off.
 * That is asserted from both ends, so neither half can be quietly dropped.
 */

import http from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import { A2A_RPC_METHODS } from "../../a2a/contract.js";
import { a2aProtocolUrl } from "../../a2a/pairing/peer-client.js";
import { registerImportedAgent } from "../../a2a/pairing/register-imported.js";
import { importA2aShareProfileBeforeRegistration } from "../../a2a/profile/service.js";
import { A2A_NEUTRAL_SHARE_NAME } from "../../a2a/profile/share-profile.js";
import { mintA2aShareToken } from "../../a2a/share-token.js";
import { createA2aGrant } from "../../a2a/store/grants.js";
import { getA2aPeer, upsertA2aPeer } from "../../a2a/store/peers.js";
import { upsertA2aPublishedAgent } from "../../a2a/store/publications.js";
import { resolveAgentName } from "../../agents/agent-name.js";
import { listAgentEntries } from "../../commands/agents.config.js";
import { loadConfig } from "../../config/config.js";
import { clearConfigCache } from "../../config/io.js";
import { GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import { a2aHandlers } from "./a2a.js";

/** What the peer's card endpoint answers. Set per case. */
let card: unknown = { v: 1, displayName: "Rae", description: "Reads long documents.", picture: false };
let reachable = true;

let server: http.Server;
let origin: string;
let env: A2aTestEnvironment;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (!reachable) {
      res.writeHead(503).end();
      return;
    }
    const body = Buffer.from(JSON.stringify(card), "utf8");
    res.writeHead(200, { "content-type": "application/json", "content-length": body.length });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("the peer card server did not bind a port");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  card = { v: 1, displayName: "Rae", description: "Reads long documents.", picture: false };
  reachable = true;
  env = createA2aTestEnvironment("a2a-imported-refresh-");
});

afterEach(() => {
  env.dispose();
});

type Respond = ReturnType<typeof vi.fn>;

async function call(method: string, params: Record<string, unknown>): Promise<Respond> {
  const respond = vi.fn();
  const handler = a2aHandlers[method];
  expect(handler, `${method} has no handler`).toBeTruthy();
  await handler?.({
    params,
    respond,
    client: {
      connect: {
        role: "operator",
        scopes: ["operator.pairing", "operator.admin"],
        client: { mode: GATEWAY_CLIENT_MODES.UI },
      },
    },
  } as never);
  return respond;
}

function resultOf(respond: Respond): { ok: boolean; result?: Record<string, unknown>; reason?: string } {
  const [ok, result, error] = respond.mock.calls[0] ?? [];
  return { ok: ok === true, result, reason: ok === false ? error?.details?.reason : undefined };
}

/** An import registered the way a completed claim registers one. */
async function importAnAgent(): Promise<string> {
  const keys = createA2aTestKeys();
  const peer = await upsertA2aPeer({ publicKey: keys.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: peer.peerId,
    hostAgentId: "internal-research-bot",
    cardUrl: a2aProtocolUrl({ origin, hostAgentId: "internal-research-bot" }),
    shareToken: mintA2aShareToken(),
  });
  const grant = await createA2aGrant({
    direction: "import",
    granteePeerId: "peer_self",
    publicationId: publication.publicationId,
    state: "active",
  });
  const fetched = await importA2aShareProfileBeforeRegistration({ publication });
  const named = fetched.ok ? fetched.publication : publication;
  const storedPeer = getA2aPeer(publication.hostPeerId);
  if (!storedPeer) {
    throw new Error("the fixture's peer is missing");
  }
  const registered = await registerImportedAgent({
    grantId: grant.grantId,
    peer: storedPeer,
    publication: named,
  });
  clearConfigCache();
  return registered.registration.localAgentId;
}

describe("a2a.imported.refresh", () => {
  it("brings back the card the other installation is showing now", async () => {
    const localAgentId = await importAnAgent();

    card = { v: 1, displayName: "Rae Dalton", description: "Now reads spreadsheets too.", picture: false };
    const answer = resultOf(await call(A2A_RPC_METHODS.importedRefresh, { localAgentId }));

    expect(answer.ok).toBe(true);
    expect(answer.result?.localAgentId).toBe(localAgentId);
    expect(answer.result?.card).toMatchObject({
      displayName: "Rae Dalton",
      description: "Now reads spreadsheets too.",
      fetched: true,
    });
  });

  it("keeps the name the operator approved when the peer will not answer, and says so", async () => {
    const localAgentId = await importAnAgent();
    // Control: the fixture really did land the original name, so the assertion
    // below cannot pass against a card that was empty all along.
    const before = resultOf(await call(A2A_RPC_METHODS.importedRefresh, { localAgentId }));
    expect(before.result?.card).toMatchObject({ displayName: "Rae", fetched: true });

    reachable = false;
    const answer = resultOf(await call(A2A_RPC_METHODS.importedRefresh, { localAgentId }));

    // Answered, not refused. That is the whole point of this case.
    expect(answer.ok).toBe(true);
    expect(answer.reason).toBeUndefined();
    expect(answer.result?.card).toMatchObject({ displayName: "Rae", fetched: false });
  });

  it("refuses an agent that did not come from another installation", async () => {
    const answer = resultOf(await call(A2A_RPC_METHODS.importedRefresh, { localAgentId: "main" }));
    expect(answer.ok).toBe(false);
    expect(answer.reason).toBe("not_imported");
  });

  it("refuses a call with no agent named", async () => {
    const answer = resultOf(await call(A2A_RPC_METHODS.importedRefresh, {}));
    expect(answer.ok).toBe(false);
  });

  it("writes the refreshed name onto the publication row the page reads", async () => {
    const localAgentId = await importAnAgent();
    card = { v: 1, displayName: "Rae Dalton", picture: false };
    await call(A2A_RPC_METHODS.importedRefresh, { localAgentId });

    const listed = resultOf(await call(A2A_RPC_METHODS.importedList, {}));
    const publications = (listed.result?.publications ?? []) as Array<{ displayName?: string }>;
    expect(publications.some((row) => row.displayName === "Rae Dalton")).toBe(true);
  });
});

/**
 * The roster's own name for an imported agent, after a refresh.
 *
 * THE ROW IS NOT THE ROSTER, and this is the half that used to be missing.
 * `refreshProfileOnto` updates the publication row, which the Connections page
 * reads; the roster reads the agent's own contact card (`agents/agent-name.ts`),
 * made at registration (51eb4ddf58). Without the rename a refresh changed the
 * face everywhere and the name nowhere, which is the defect
 * `register-imported.ts` says this button exists to fix.
 */
function rosterName(localAgentId: string): string {
  return resolveAgentName(loadConfig(), localAgentId);
}

describe("what a refresh does to the roster", () => {
  it("renames the entry when the other side has renamed its agent", async () => {
    const localAgentId = await importAnAgent();
    expect(rosterName(localAgentId)).toBe("Rae");

    card = { v: 1, displayName: "Rae Dalton", picture: false };
    await call(A2A_RPC_METHODS.importedRefresh, { localAgentId });
    clearConfigCache();

    expect(rosterName(localAgentId)).toBe("Rae Dalton");
    const entry = listAgentEntries(loadConfig()).find((row) => row.id === localAgentId);
    // THE ID IS MINTED ONCE. A rename over there changes what we call the
    // agent, never which agent it is: recomputing the id would strand every
    // session, assignment and project membership keyed on it.
    expect(localAgentId).toContain("rae");
    expect(localAgentId).not.toContain("dalton");
    // And it is still an import, not something the rename turned local.
    expect(entry?.runtime?.type).toBe("a2a");
  });

  it("changes nothing when the other installation will not answer", async () => {
    const localAgentId = await importAnAgent();
    reachable = false;

    await call(A2A_RPC_METHODS.importedRefresh, { localAgentId });
    clearConfigCache();

    // Somebody else's box being switched off must not rewrite what the operator
    // approved, and the neutral name must never arrive that way.
    expect(rosterName(localAgentId)).toBe("Rae");
  });

  it("never lets the neutral name replace a real one, because an empty card does not read", async () => {
    const localAgentId = await importAnAgent();

    // MEASURED, NOT ASSUMED, and it came out stronger than expected.
    // `readA2aShareCardBody` refuses a card whose display name is empty, so
    // there is no "the other side cleared their name" answer to act on: the
    // fetch reports failure and the rename is declined. The neutral name can
    // therefore only ever arrive at registration, where it is the honest
    // fallback for a peer that could not be read, and never over a name an
    // operator has already approved.
    card = { v: 1, displayName: "", picture: false };
    const answer = resultOf(await call(A2A_RPC_METHODS.importedRefresh, { localAgentId }));
    clearConfigCache();

    expect(answer.result?.card).toMatchObject({ fetched: false });
    const name = rosterName(localAgentId);
    expect(name).toBe("Rae");
    expect(name).not.toBe(A2A_NEUTRAL_SHARE_NAME);
    expect(name).not.toContain("internal-research-bot");
  });
});
