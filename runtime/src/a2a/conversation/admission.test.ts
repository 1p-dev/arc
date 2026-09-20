import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant, revokeA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { a2aContextKey } from "./correlation.js";
import { a2aHostedSessionKey, admitA2aHostedContext, resolveA2aHostedProjectId } from "./admission.js";

/**
 * Where a peer's first message lands on the hosting side.
 *
 * The case that BITES is `gives the conversation a chat of its own`: the
 * published agent's `main` is the local human's chat with that agent, and
 * `docs/access.md` says publishing an agent does not expose existing chats.
 * Landing a stranger's conversation there would put somebody else's operator in
 * the middle of this one's.
 *
 * The pins around it are the ways admission can go wrong quietly: a retry that
 * mints a second chat for one conversation, a project taken from anywhere but
 * the publisher, and a grant that does not authorise the direction being used.
 */

const REMOTE = createA2aTestKeys();

let env: A2aTestEnvironment;

async function published(options?: { direction?: "import" | "export" }) {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: "wanda" });
  const grant = await createA2aGrant({
    direction: options?.direction ?? "export",
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  env.writeAgentsConfig([{ id: "wanda", default: true }]);
  return { grant, publication };
}

/** The chat writes are the platform's; this test is about what is asked of them. */
function chatDoubles() {
  const created: Array<{ sessionKey: string; agentId: string }> = [];
  const projects: Array<[string, string]> = [];
  const sessions = new Map<string, string>();
  return {
    created,
    projects,
    deps: {
      loadSessionEntry: ((sessionKey: string) => ({
        cfg: {},
        entry: sessions.has(sessionKey) ? { sessionId: sessions.get(sessionKey) } : undefined,
        canonicalKey: sessionKey,
        storePath: "",
      })) as never,
      recordExternalUserActivity: (async (input: { sessionKey: string; agentId: string }) => {
        created.push(input);
        return "now";
      }) as never,
      ensureSessionInputTarget: (async (input: { sessionKey: string }) => {
        sessions.set(input.sessionKey, `session-${sessions.size + 1}`);
        return { sessionKey: input.sessionKey, sessionId: sessions.get(input.sessionKey) as string };
      }) as never,
      assignInitialSessionProject: (async (sessionKey: string, projectId: string) => {
        projects.push([sessionKey, projectId]);
        return {} as never;
      }) as never,
    },
  };
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-admission-");
});

afterEach(() => {
  env.dispose();
});

describe("admitting a hosted conversation", () => {
  // THE ONE THAT BITES.
  it("gives the conversation a chat of its own, never the agent's main", async () => {
    const { grant } = await published();
    const chat = chatDoubles();

    const context = await admitA2aHostedContext(
      { call: { grantId: grant.grantId, localAgentId: "wanda" }, peerContextId: "ctx-1" },
      { chatDeps: chat.deps },
    );

    expect(context?.localSessionKey).toBe(
      a2aHostedSessionKey({ localAgentId: "wanda", contextKey: a2aContextKey(grant.grantId, "ctx-1") }),
    );
    expect(context?.localSessionKey).not.toBe("agent:wanda:main");
    expect(context?.role).toBe("server");
    expect(chat.created).toEqual([{ sessionKey: context?.localSessionKey, agentId: "wanda" }]);
    // No peer spelling in a local key: the suffix is a digest of the
    // conversation, not the context id the peer chose.
    expect(context?.localSessionKey).not.toContain("ctx-1");
  });

  it("finds the chat it already made when the first message is retried", async () => {
    const { grant } = await published();
    const chat = chatDoubles();
    const call = { grantId: grant.grantId, localAgentId: "wanda" };

    const first = await admitA2aHostedContext({ call, peerContextId: "ctx-1" }, { chatDeps: chat.deps });
    const retry = await admitA2aHostedContext({ call, peerContextId: "ctx-1" }, { chatDeps: chat.deps });

    expect(retry?.localSessionKey).toBe(first?.localSessionKey);
    expect(retry?.contextKey).toBe(first?.contextKey);
    // One chat, made once. A random key would have made a second.
    expect(chat.created).toHaveLength(1);
  });

  it("gives two of one peer's conversations two chats", async () => {
    const { grant } = await published();
    const chat = chatDoubles();
    const call = { grantId: grant.grantId, localAgentId: "wanda" };

    const one = await admitA2aHostedContext({ call, peerContextId: "ctx-1" }, { chatDeps: chat.deps });
    const two = await admitA2aHostedContext({ call, peerContextId: "ctx-2" }, { chatDeps: chat.deps });

    expect(one?.localSessionKey).not.toBe(two?.localSessionKey);
    expect(chat.created).toHaveLength(2);
  });

  it("stamps the instance's default project while the publication carries none", async () => {
    const { grant } = await published();
    const chat = chatDoubles();

    const context = await admitA2aHostedContext(
      { call: { grantId: grant.grantId, localAgentId: "wanda" }, peerContextId: "ctx-1" },
      { chatDeps: chat.deps },
    );

    // Not hardcoded and not invented: the same answer `projects/store.ts` gives
    // any chat with no assignment of its own.
    expect(chat.projects).toEqual([[context?.localSessionKey, DEFAULT_PROJECT_ID]]);
    expect(context?.localProjectId).toBe(DEFAULT_PROJECT_ID);
  });

  it("prefers the publisher's project the moment a publication carries one", () => {
    // `{01}` is adding a nullable project column to the publication and an
    // optional parameter to `a2a.publish`. Pinned as a pure read of the
    // publication rather than by faking their schema, because a test that
    // invents a column goes green on a guess: the CONTRACT between the lanes is
    // the field name `A2aPublishedAgent.localProjectId`, and this is what reads
    // it. Nothing else here changes when it lands.
    expect(resolveA2aHostedProjectId({ localProjectId: "project-of-the-publisher" })).toBe(
      "project-of-the-publisher",
    );
    expect(resolveA2aHostedProjectId({ localProjectId: "  " })).toBe(DEFAULT_PROJECT_ID);
    expect(resolveA2aHostedProjectId({ localProjectId: null })).toBe(DEFAULT_PROJECT_ID);
    expect(resolveA2aHostedProjectId(undefined)).toBe(DEFAULT_PROJECT_ID);
    expect(resolveA2aHostedProjectId({})).toBe(DEFAULT_PROJECT_ID);
    expect(resolveA2aHostedProjectId(null)).toBe(DEFAULT_PROJECT_ID);
  });

  it("opens nothing on a grant that does not authorise a peer to reach this instance", async () => {
    const { grant } = await published({ direction: "import" });
    const chat = chatDoubles();

    const context = await admitA2aHostedContext(
      { call: { grantId: grant.grantId, localAgentId: "wanda" }, peerContextId: "ctx-1" },
      { chatDeps: chat.deps },
    );

    expect(context).toBeNull();
    expect(chat.created).toEqual([]);
  });

  it("opens nothing once the grant has been revoked", async () => {
    const { grant } = await published();
    await revokeA2aGrant(grant.grantId);
    const chat = chatDoubles();

    const context = await admitA2aHostedContext(
      { call: { grantId: grant.grantId, localAgentId: "wanda" }, peerContextId: "ctx-1" },
      { chatDeps: chat.deps },
    );

    expect(context).toBeNull();
    expect(chat.created).toEqual([]);
  });

  it("opens nothing for a grant this instance has no row for", async () => {
    await published();
    const chat = chatDoubles();
    expect(
      await admitA2aHostedContext(
        { call: { grantId: "not-a-grant", localAgentId: "wanda" }, peerContextId: "ctx-1" },
        { chatDeps: chat.deps },
      ),
    ).toBeNull();
    expect(chat.created).toEqual([]);
  });
});
