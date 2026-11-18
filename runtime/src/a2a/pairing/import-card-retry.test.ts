/**
 * A claim retried after a first attempt that registered the agent but did not
 * make its card.
 *
 * `registerImportedAgent` writes the config entry, then the mapping, then the
 * agent's `external` contact card, with nothing spanning the three. A first
 * claim that threw at the card (or a gateway that stopped before it) left a
 * registration with no card, and the retry found that registration through the
 * grant and returned before the card step, so the agent had no name of its own
 * and no picture for good. Nothing else repairs it: the card migration ran
 * once, and a later picture write makes a `team` card, not an `external` one.
 *
 * The first attempt is made to fail at the real card step, and the retry runs
 * the real code, on the real stores.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAgentCardStoreForTests } from "../../../test/helpers/agent-cards.js";
import { listAgentEntries } from "../../commands/agents.config.js";
import { loadConfig } from "../../config/config.js";
import { readAgentCardName, readAgentCardNames } from "../../flowdown/runtime/agent-card-names.js";
import * as agentCards from "../../flowdown/runtime/agent-card.js";
import { getContact } from "../../flowdown/runtime/contacts.js";
import { resetDomainEventBusForTests, subscribeDomainEvents } from "../../infra/domain-events/bus.js";
import type { DomainEvent } from "../../infra/domain-events/types.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { createA2aGrant, getA2aImportedAgentByGrant, listA2aImportedAgents } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { registerImportedAgent } from "./register-imported.js";

const REMOTE = createA2aTestKeys();

let env: A2aTestEnvironment;
let received: DomainEvent[] = [];
let unsubscribe: (() => void) | null = null;

// An imported agent's name is its contact card's, in the orchestration store.
useAgentCardStoreForTests();

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-import-card-retry-");
  resetDomainEventBusForTests();
  received = [];
  unsubscribe = subscribeDomainEvents((event) => {
    received.push(event);
  });
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = null;
  resetDomainEventBusForTests();
  vi.restoreAllMocks();
  env.dispose();
});

async function setUpClaim() {
  const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: peer.peerId,
    hostAgentId: "researcher",
    displayName: "Rae",
  });
  const grant = await createA2aGrant({
    direction: "import",
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  env.writeAgentsConfig([{ id: "main" }]);
  return { peer, publication, grant };
}

/** The first claim: it registers the agent and then fails at the card step. */
async function firstClaimFailsAtTheCard(claim: Awaited<ReturnType<typeof setUpClaim>>): Promise<string> {
  vi.spyOn(agentCards, "ensureAgentCard").mockImplementationOnce(() => {
    throw new Error("card store unavailable");
  });
  await expect(
    registerImportedAgent({ grantId: claim.grant.grantId, peer: claim.peer, publication: claim.publication }),
  ).rejects.toThrow("card store unavailable");
  const registered = getA2aImportedAgentByGrant(claim.grant.grantId);
  // The state the retry has to repair: mapped and rostered, with no card.
  expect(registered, "the first claim did not register the agent").toBeTruthy();
  expect(readAgentCardName(registered?.localAgentId ?? "")).toBeUndefined();
  return registered?.localAgentId ?? "";
}

function importedRosterEntries() {
  return listAgentEntries(loadConfig()).filter((entry) => entry.runtime?.type === "a2a");
}

describe("a claim retried after the card step failed", () => {
  it("makes the card, as the external card the import needs and named after the share", async () => {
    const claim = await setUpClaim();
    const localAgentId = await firstClaimFailsAtTheCard(claim);

    const retried = await registerImportedAgent({
      grantId: claim.grant.grantId,
      peer: claim.peer,
      publication: claim.publication,
    });

    expect(retried.created).toBe(false);
    expect(retried.registration.localAgentId).toBe(localAgentId);
    const card = getContact(readAgentCardName(localAgentId)?.contactId ?? "");
    expect(card).toMatchObject({ displayName: "Rae", kind: "external", isAgent: true, agentId: localAgentId });
  });

  it("registers and rosters nothing a second time", async () => {
    const claim = await setUpClaim();
    const localAgentId = await firstClaimFailsAtTheCard(claim);

    await registerImportedAgent({ grantId: claim.grant.grantId, peer: claim.peer, publication: claim.publication });

    expect(listA2aImportedAgents().map((row) => row.localAgentId)).toEqual([localAgentId]);
    expect(importedRosterEntries().map((entry) => entry.id)).toEqual([localAgentId]);
    expect([...readAgentCardNames().keys()]).toEqual([localAgentId]);
  });

  it("announces the card it makes, once, as the roster's name has changed", async () => {
    const claim = await setUpClaim();
    const localAgentId = await firstClaimFailsAtTheCard(claim);
    received = [];

    await registerImportedAgent({ grantId: claim.grant.grantId, peer: claim.peer, publication: claim.publication });

    const events = received.filter((event) => event.type === "agents.updated");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ payload: { action: "a2a_import_registered", agentId: localAgentId } });
  });

  it("leaves the card alone on every retry after it exists", async () => {
    const claim = await setUpClaim();
    const localAgentId = await firstClaimFailsAtTheCard(claim);
    await registerImportedAgent({ grantId: claim.grant.grantId, peer: claim.peer, publication: claim.publication });
    const cardId = readAgentCardName(localAgentId)?.contactId;
    // The operator named it on the Contacts page since, and the peer's share
    // name has moved on: a retry is not a refresh, and renames nothing.
    agentCards.renameAgentCard({ agentId: localAgentId, name: "Our Rae", kind: "external" });
    received = [];

    await registerImportedAgent({
      grantId: claim.grant.grantId,
      peer: claim.peer,
      publication: { ...claim.publication, displayName: "Rae the second" },
    });

    expect(readAgentCardName(localAgentId)).toMatchObject({ contactId: cardId, name: "Our Rae" });
    expect([...readAgentCardNames().keys()]).toEqual([localAgentId]);
    expect(received.filter((event) => event.type === "agents.updated")).toHaveLength(0);
  });
});
