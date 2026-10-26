/**
 * A real open publication, on a real temp `1p.db`, through the real lifecycle.
 *
 * Written once because several test files need the same five things: a temp
 * state dir, an agents config with a jailed agent in it, this instance's
 * identity, a publication, and the open that makes it a link. A second copy of
 * this fixture would drift, and the copy that drifts is the one where a test
 * quietly stops exercising the path it names.
 *
 * NOTHING HERE IS A STUB OF THE THING UNDER TEST. The store, the resolver and
 * the token are all the production ones; the only thing the helper supplies is
 * an origin, which is what a gateway connection supplies in production.
 */

import { randomUUID } from "node:crypto";
import { invalidateAgentLocalResourcePrincipalCache } from "../../agents/policy/local-resource-principal.js";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { ensureSelfA2aPeer } from "../service.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { createOpenPublication } from "./lifecycle.js";
import { readA2aShareOwner } from "./share-owner.js";
import type { A2aOpenShareRow } from "./store.js";
import type { A2aOpenProposal } from "./types.js";

export const OPEN_TEST_ORIGIN = "https://acme.example";

export type OpenTestHarness = {
  env: A2aTestEnvironment;
  selfPeerId: string;
  publicationId: string;
  /** The jailed agent behind the publication. */
  agentId: string;
  /** Write `agents.list` and drop the principal projection with it. */
  register: (agents: Array<Record<string, unknown>>) => void;
  /** Take the agent out of the jail, as an operator editing its config would. */
  unjail: () => void;
  dispose: () => void;
};

/**
 * A publication of one jailed agent, with no open row yet.
 *
 * `register` and `unjail` drop the principal projection as well as writing the
 * file, so a test's next read is unambiguous rather than dependent on the
 * filesystem's timestamp resolution.
 */
export async function startOpenTestHarness(options?: {
  agentId?: string;
  /** Other agents to register beside the jailed one. */
  extraAgents?: Array<Record<string, unknown>>;
  prefix?: string;
}): Promise<OpenTestHarness> {
  const agentId = options?.agentId ?? "shopbot";
  const env = createA2aTestEnvironment(options?.prefix ?? "a2a-open-");
  const register = (agents: Array<Record<string, unknown>>): void => {
    env.writeAgentsConfig(agents);
    invalidateAgentLocalResourcePrincipalCache();
  };
  register([{ id: agentId, sandbox: { mode: "all" } }, ...(options?.extraAgents ?? [])]);

  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error(`self peer unavailable: ${self.reason}`);
  }
  const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: agentId });

  return {
    env,
    selfPeerId: self.peer.peerId,
    publicationId: publication.publicationId,
    agentId,
    register,
    unjail: () => register([{ id: agentId, sandbox: { mode: "off" } }, ...(options?.extraAgents ?? [])]),
    dispose: () => {
      env.dispose();
      invalidateAgentLocalResourcePrincipalCache();
    },
  };
}

export type OpenedLink = { token: string; url: string; grantId: string };

/**
 * Open one through the link's own lifecycle: one call, an address back. Who
 * may open is the share arm's question (`share-arm.test.ts`); everything
 * downstream of an open link is exercised from here.
 */
export async function openTheLink(
  harness: OpenTestHarness,
  options?: { proposal?: A2aOpenProposal },
): Promise<OpenedLink> {
  const created = await createOpenPublication({
    publicationId: harness.publicationId,
    ...(options?.proposal ? { proposal: options.proposal } : {}),
    origin: OPEN_TEST_ORIGIN,
  });
  if (!created.ok) {
    throw new Error(`open refused: ${created.reason}`);
  }
  return { token: created.token, url: created.url, grantId: created.grant.grantId };
}

/**
 * The share row a test writes a link under with the store's own insert, as the
 * lifecycle mints it: this instance as owner, at the test origin. Needs the
 * harness, which creates the identity.
 */
export function testAgentShareRow(agentId: string, shareId: string = randomUUID()): A2aOpenShareRow {
  const owner = readA2aShareOwner(OPEN_TEST_ORIGIN);
  if (!owner.ok) {
    throw new Error(`identity unavailable: ${owner.detail}`);
  }
  return { shareId, name: agentId, agentId, ...owner.owner };
}
