import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { ensureSelfA2aPeer } from "../service.js";
import { markA2aContextDeleted } from "../store/contexts.js";
import { createA2aGrant, revokeA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { admitA2aServerContext, openA2aClientContext } from "./context-service.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "./return-route.js";

/**
 * The two ways a conversation may begin.
 *
 * The case that BITES is `refuses to open a client conversation on an export
 * grant`. Transport direction is not authorization direction: an export grant
 * says a peer may call US, and opening a client conversation on it would have
 * this instance initiating under an approval nobody gave for that.
 *
 * The pins around it are the lifecycle rules a late message would otherwise
 * break: a deleted conversation is not recreated, a revoked one is not reopened,
 * and a retried first message finds its row rather than minting a second chat.
 */

const REMOTE = createA2aTestKeys();

let env: A2aTestEnvironment;

async function grants() {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  // Admission creates the published agent's chat, so the agent has to be
  // registered here the way it is on a real instance.
  env.writeAgentsConfig([
    { id: "wanda", default: true },
    { id: "acme-researcher", runtime: { type: "a2a" } },
  ]);
  const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
  const theirs = await upsertA2aPublishedAgent({ hostPeerId: peer.peerId, hostAgentId: "researcher" });
  const ours = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: "wanda" });
  const importGrant = await createA2aGrant({
    direction: "import",
    granteePeerId: self.peer.peerId,
    publicationId: theirs.publicationId,
    state: "active",
  });
  const exportGrant = await createA2aGrant({
    direction: "export",
    granteePeerId: peer.peerId,
    publicationId: ours.publicationId,
    state: "active",
  });
  return { importGrant, exportGrant };
}

const CLIENT = {
  localSessionKey: "agent:acme-researcher:main",
  localAgentId: "acme-researcher",
  returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
};

const SERVER = {
  localSessionKey: "agent:wanda:main",
  localAgentId: "wanda",
  returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
};

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-context-service-");
});

afterEach(() => {
  env.dispose();
});

describe("opening a conversation", () => {
  // THE ONE THAT BITES.
  it("refuses to open a client conversation on an export grant, and the reverse", async () => {
    const { importGrant, exportGrant } = await grants();
    expect(await openA2aClientContext({ grantId: exportGrant.grantId, ...CLIENT })).toMatchObject({
      ok: false,
      reason: "unknown_grant",
    });
    expect(
      await admitA2aServerContext({ grantId: importGrant.grantId, peerContextId: "ctx-1", ...SERVER }),
    ).toMatchObject({ ok: false, reason: "unknown_grant" });
  });

  it("derives the role from the grant and mints a context id when none is offered", async () => {
    const { importGrant, exportGrant } = await grants();
    const client = await openA2aClientContext({ grantId: importGrant.grantId, ...CLIENT });
    const server = await admitA2aServerContext({ grantId: exportGrant.grantId, peerContextId: "ctx-1", ...SERVER });
    expect(client).toMatchObject({ ok: true, created: true });
    expect(server).toMatchObject({ ok: true, created: true });
    expect(client.ok ? client.context.role : null).toBe("client");
    expect(server.ok ? server.context.role : null).toBe("server");
    expect(client.ok ? client.context.peerContextId.length : 0).toBeGreaterThan(10);
  });

  it("gives a deliberate second chat its own conversation", async () => {
    const { importGrant } = await grants();
    const first = await openA2aClientContext({ grantId: importGrant.grantId, ...CLIENT });
    const second = await openA2aClientContext({
      grantId: importGrant.grantId,
      ...CLIENT,
      localSessionKey: "agent:acme-researcher:subagent:second",
    });
    expect(first.ok && second.ok && first.context.contextKey).not.toBe(second.ok ? second.context.contextKey : "");
    expect(second.ok ? second.context.localSessionKey : "").toBe("agent:acme-researcher:subagent:second");
  });

  it("finds the row on a retried first message rather than minting a second chat", async () => {
    const { exportGrant } = await grants();
    const first = await admitA2aServerContext({ grantId: exportGrant.grantId, peerContextId: "ctx-1", ...SERVER });
    const retry = await admitA2aServerContext({
      grantId: exportGrant.grantId,
      peerContextId: "ctx-1",
      ...SERVER,
      localSessionKey: "agent:wanda:subagent:somewhere-else",
    });
    expect(retry).toMatchObject({ ok: true, created: false });
    expect(retry.ok ? retry.context.localSessionKey : "").toBe("agent:wanda:main");
    expect(retry.ok && first.ok ? retry.context.contextKey : "").toBe(first.ok ? first.context.contextKey : "");
  });

  it("does not recreate a deleted conversation, and does not reopen a revoked one", async () => {
    const { exportGrant, importGrant } = await grants();
    const opened = await admitA2aServerContext({ grantId: exportGrant.grantId, peerContextId: "ctx-1", ...SERVER });
    await markA2aContextDeleted(opened.ok ? opened.context.contextKey : "");
    expect(
      await admitA2aServerContext({ grantId: exportGrant.grantId, peerContextId: "ctx-1", ...SERVER }),
    ).toMatchObject({ ok: false, reason: "chat_deleted" });

    await revokeA2aGrant(importGrant.grantId);
    expect(await openA2aClientContext({ grantId: importGrant.grantId, ...CLIENT })).toMatchObject({
      ok: false,
      reason: "grant_revoked",
    });
  });

  it("refuses a grant nobody has approved yet", async () => {
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error("self peer unavailable");
    }
    const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey });
    const publication = await upsertA2aPublishedAgent({ hostPeerId: peer.peerId, hostAgentId: "researcher" });
    const pending = await createA2aGrant({
      direction: "import",
      granteePeerId: self.peer.peerId,
      publicationId: publication.publicationId,
      state: "pending",
    });
    expect(await openA2aClientContext({ grantId: pending.grantId, ...CLIENT })).toMatchObject({
      ok: false,
      reason: "grant_pending",
    });
    expect(await openA2aClientContext({ grantId: "no-such-grant", ...CLIENT })).toMatchObject({
      ok: false,
      reason: "unknown_grant",
    });
  });

  /**
   * The hosting side's first message.
   *
   * A published agent's chat does not exist until somebody talks to it. The
   * durable queue refuses a target with no session record, and the ingress read
   * that refusal as the chat having been deleted, so hosting a conversation
   * used to end it on the first message.
   */
  it("gives the published agent a chat when a peer's first message is admitted", async () => {
    const { exportGrant } = await grants();
    expect(loadSessionEntry("agent:wanda:main").entry?.sessionId).toBeFalsy();

    const first = await admitA2aServerContext({ grantId: exportGrant.grantId, peerContextId: "ctx-1", ...SERVER });

    expect(first).toMatchObject({ ok: true, created: true });
    const sessionId = loadSessionEntry("agent:wanda:main").entry?.sessionId;
    expect(sessionId).toBeTruthy();

    // A retried first message finds the chat rather than minting a second.
    const retry = await admitA2aServerContext({ grantId: exportGrant.grantId, peerContextId: "ctx-1", ...SERVER });
    expect(retry).toMatchObject({ ok: true, created: false });
    expect(loadSessionEntry("agent:wanda:main").entry?.sessionId).toBe(sessionId);
  });

  it("stamps the chat with the project the publisher chose, never one a caller supplied", async () => {
    const { exportGrant } = await grants();
    const assignInitialSessionProject = vi.fn(async () => ({}) as never);

    await admitA2aServerContext({
      grantId: exportGrant.grantId,
      peerContextId: "ctx-project",
      ...SERVER,
      localProjectId: "project-of-the-publisher",
      chatDeps: { assignInitialSessionProject },
    });

    expect(assignInitialSessionProject).toHaveBeenCalledWith("agent:wanda:main", "project-of-the-publisher");
  });

  it("stamps no project when the publisher chose none", async () => {
    const { exportGrant } = await grants();
    const assignInitialSessionProject = vi.fn(async () => ({}) as never);

    await admitA2aServerContext({
      grantId: exportGrant.grantId,
      peerContextId: "ctx-no-project",
      ...SERVER,
      chatDeps: { assignInitialSessionProject },
    });

    expect(assignInitialSessionProject).not.toHaveBeenCalled();
  });
});
