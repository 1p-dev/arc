/**
 * An imported agent's arrival, departure and loss of access are roster changes,
 * and the pages that draw the roster are told about them.
 *
 * Before this, nothing in the A2A import path called `emitAgentsUpdated`. The
 * only thing that moved an open page was the config-file watcher noticing the
 * write behind `registerImportedAgent`, which is a race the operator loses in
 * the visible direction: the new agent appears with no "Shared with you" badge
 * and stays that way until a reload, because the same `executionKind` read also
 * decides the controls the detail page withholds and whether the composer says
 * a message leaves this instance.
 *
 * Run through the REAL publisher and the REAL bus rather than a spy on the
 * module: `emitAgentsUpdated` is one call into `publishDomainEvent`, and a test
 * that mocks the publisher proves the call was made, not that anything could
 * ever receive it. `subscribeDomainEvents` is what the gateway's own consumers
 * use.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDomainEventBusForTests, subscribeDomainEvents } from "../../infra/domain-events/bus.js";
import type { DomainEvent } from "../../infra/domain-events/types.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { createA2aGrant, getA2aGrant, registerA2aImportedAgent } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { A2A_PAIRING_SCOPE, type A2aPairingCaller } from "./authz.js";
import { registerImportedAgent } from "./register-imported.js";
import { removeImportedAgent } from "./remove-imported.js";
import { revokeA2aGrantForCaller } from "./revoke.js";

const OPERATOR: A2aPairingCaller = { kind: "human", role: "operator", scopes: [A2A_PAIRING_SCOPE] };
const REMOTE = createA2aTestKeys();

let env: A2aTestEnvironment;
let received: DomainEvent[] = [];
let unsubscribe: (() => void) | null = null;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-roster-events-");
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
  env.dispose();
});

/** Every `agents.updated` the bus delivered, in order. */
function rosterEvents(): DomainEvent[] {
  return received.filter((event) => event.type === "agents.updated");
}

async function setUpPairedImport() {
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

describe("an imported agent's arrival is announced", () => {
  it("emits the one roster event every other agent mutation emits", async () => {
    const { peer, publication, grant } = await setUpPairedImport();

    const result = await registerImportedAgent({ grantId: grant.grantId, peer, publication });

    expect(result.created).toBe(true);
    const events = rosterEvents();
    expect(events).toHaveLength(1);
    // The catalogue-wide shape the UI's roster monitor listens for. Not a new
    // event type: a second one would have to be subscribed to everywhere the
    // first already is.
    expect(events[0]).toMatchObject({
      type: "agents.updated",
      scopeKey: "agents",
      entityType: "agents",
      entityId: "all",
      payload: { action: "a2a_import_registered", agentId: result.registration.localAgentId },
    });
  });

  it("says nothing when a retried claim finds the registration it already made", async () => {
    const { peer, publication, grant } = await setUpPairedImport();
    await registerImportedAgent({ grantId: grant.grantId, peer, publication });
    received = [];

    const again = await registerImportedAgent({ grantId: grant.grantId, peer, publication });

    // Keyed on the grant, so the second claim is a read. Nothing changed, so
    // nothing is announced: a refetch storm on a poll would be its own defect.
    expect(again.created).toBe(false);
    expect(rosterEvents()).toHaveLength(0);
  });
});

describe("an imported agent's departure is announced", () => {
  it("emits on removal, after the registration is actually gone", async () => {
    const { peer, publication, grant } = await setUpPairedImport();
    const registered = await registerImportedAgent({ grantId: grant.grantId, peer, publication });
    received = [];

    const removed = await removeImportedAgent({
      localAgentId: registered.registration.localAgentId,
      caller: OPERATOR,
    });

    expect(removed).toMatchObject({ ok: true });
    expect(rosterEvents()).toHaveLength(1);
    expect(rosterEvents()[0]).toMatchObject({
      type: "agents.updated",
      payload: { action: "a2a_import_removed", agentId: registered.registration.localAgentId },
    });
  });

  it("says nothing when the removal was refused", async () => {
    await setUpPairedImport();
    received = [];

    expect(await removeImportedAgent({ localAgentId: "main", caller: OPERATOR })).toMatchObject({
      ok: false,
      reason: "not_imported",
    });
    expect(rosterEvents()).toHaveLength(0);
  });
});

describe("losing access to an imported agent is announced", () => {
  it("emits when the grant behind a rostered import is revoked", async () => {
    const { peer, publication, grant } = await setUpPairedImport();
    const registered = await registerImportedAgent({ grantId: grant.grantId, peer, publication });
    received = [];

    const result = await revokeA2aGrantForCaller({ grantId: grant.grantId, caller: OPERATOR });

    expect(result).toMatchObject({ ok: true, alreadyEnded: false });
    expect(getA2aGrant(grant.grantId)?.state).toBe("revoked");
    expect(rosterEvents()).toHaveLength(1);
    expect(rosterEvents()[0]).toMatchObject({
      payload: { action: "a2a_import_revoked", agentId: registered.registration.localAgentId },
    });
  });

  it("says nothing for a grant that backs no agent on this roster", async () => {
    // The export side: somebody else holds a grant for an agent WE host. Ending
    // it changes their roster, not ours, and a refetch here would be noise.
    const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
    const publication = await upsertA2aPublishedAgent({ hostPeerId: peer.peerId, hostAgentId: "ours" });
    const grant = await createA2aGrant({
      direction: "export",
      granteePeerId: peer.peerId,
      publicationId: publication.publicationId,
      state: "active",
    });
    env.writeAgentsConfig([{ id: "main" }, { id: "ours" }]);
    received = [];

    expect(await revokeA2aGrantForCaller({ grantId: grant.grantId, caller: OPERATOR })).toMatchObject({ ok: true });
    expect(rosterEvents()).toHaveLength(0);
  });

  it("says nothing when the grant had already ended", async () => {
    const { peer, publication, grant } = await setUpPairedImport();
    await registerImportedAgent({ grantId: grant.grantId, peer, publication });
    await revokeA2aGrantForCaller({ grantId: grant.grantId, caller: OPERATOR });
    received = [];

    const again = await revokeA2aGrantForCaller({ grantId: grant.grantId, caller: OPERATOR });

    expect(again).toMatchObject({ ok: true, alreadyEnded: true });
    expect(rosterEvents()).toHaveLength(0);
  });
});

describe("a mapping with no registration still announces its removal", () => {
  it("emits even when the roster entry was written by hand", async () => {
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
    await registerA2aImportedAgent({ localAgentId: "acme-researcher", grantId: grant.grantId });
    env.writeAgentsConfig([{ id: "main" }, { id: "acme-researcher", runtime: { type: "a2a" } }]);
    received = [];

    await removeImportedAgent({ localAgentId: "acme-researcher", caller: OPERATOR });

    // One removal, one announcement: the revoke inside it must not raise a
    // second, or a page refetches twice for one change.
    expect(rosterEvents()).toHaveLength(1);
    expect(rosterEvents()[0]).toMatchObject({ payload: { action: "a2a_import_removed" } });
  });
});
