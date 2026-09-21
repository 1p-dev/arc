/**
 * A real open publication, on a real temp `easy.db`, through the real lifecycle.
 *
 * Written once because four test files need the same six things: a temp state
 * dir, an agents config with a jailed agent in it, this instance's identity, a
 * publication, an open proposal and the person's confirmation. A second copy of
 * this fixture would drift, and the copy that drifts is the one where a test
 * quietly stops exercising the path it names.
 *
 * NOTHING HERE IS A STUB OF THE THING UNDER TEST. The store, the resolver, the
 * authorization and the token are all the production ones; the only thing the
 * helper supplies is an operator caller and an origin, which is what a gateway
 * connection supplies in production.
 */

import { invalidateAgentLocalResourcePrincipalCache } from "../../agents/policy/local-resource-principal.js";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { A2A_PAIRING_SCOPE, type A2aPairingCaller } from "../pairing/authz.js";
import { ensureSelfA2aPeer } from "../service.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { confirmOpenPublication, createOpenPublication } from "./lifecycle.js";
import type { A2aOpenProposal } from "./types.js";

export const OPEN_TEST_ORIGIN = "https://acme.example";

/** A person at the Connections page, with the scope the family is classified under. */
export const OPERATOR: A2aPairingCaller = { kind: "human", role: "operator", scopes: [A2A_PAIRING_SCOPE] };

/** A model-driven tool call. Management authority and nothing more. */
export const AGENT_CALLER: A2aPairingCaller = { kind: "agent", agentId: "main" };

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
 * Open one the way an agent does: one call, no person, an address back.
 *
 * The caller is `AGENT_CALLER` deliberately, because that is the path the
 * operator's ruling created and the one every test downstream of it should be
 * exercising. A helper that opened as an operator would pass against a build
 * that had quietly put the human-only gate back.
 */
export async function openTheLink(
  harness: OpenTestHarness,
  options?: { proposal?: A2aOpenProposal },
): Promise<OpenedLink> {
  const created = await createOpenPublication({
    publicationId: harness.publicationId,
    ...(options?.proposal ? { proposal: options.proposal } : {}),
    origin: OPEN_TEST_ORIGIN,
    caller: AGENT_CALLER,
  });
  if (!created.ok) {
    throw new Error(`open refused: ${created.reason}`);
  }
  if (!created.opened) {
    throw new Error("open left a pending proposal: this instance asked for the confirm click");
  }
  return { token: created.token, url: created.url, grantId: created.grant.grantId };
}

/**
 * The OTHER path: an instance that set `a2a.open.requireConfirmation`, where an
 * agent prepares and a person clicks.
 *
 * Kept beside the one above so the pair of them constrains the setting. A test
 * that only ever opened one way would pass against a build that ignored the
 * setting in either direction.
 */
export const CONFIRMATION_REQUIRED_CONFIG = { a2a: { open: { requireConfirmation: true } } };

export async function openTheLinkWithConfirmation(
  harness: OpenTestHarness,
  options?: { proposal?: A2aOpenProposal },
): Promise<OpenedLink> {
  const prepared = await createOpenPublication({
    publicationId: harness.publicationId,
    ...(options?.proposal ? { proposal: options.proposal } : {}),
    origin: OPEN_TEST_ORIGIN,
    caller: AGENT_CALLER,
    config: CONFIRMATION_REQUIRED_CONFIG,
  });
  if (!prepared.ok) {
    throw new Error(`prepare refused: ${prepared.reason}`);
  }
  if (prepared.opened) {
    throw new Error("the confirmation setting was ignored: the link opened without a person");
  }
  const confirmed = await confirmOpenPublication({
    publicationId: harness.publicationId,
    // The stamp the page would have read, which is what the freshness check
    // compares against. A helper that made one up would defeat the check it is
    // meant to exercise, so it reads the row the prepare just wrote.
    expectedUpdatedAtMs: prepared.open.updatedAtMs,
    origin: OPEN_TEST_ORIGIN,
    caller: OPERATOR,
  });
  if (!confirmed.ok) {
    throw new Error(`confirm refused: ${confirmed.reason}`);
  }
  return { token: confirmed.token, url: confirmed.url, grantId: confirmed.grant.grantId };
}
