/**
 * The denial table, one case per row, over a real socket.
 *
 * THE CASE THAT BITES is `a peer with no grant is refused before it can name a
 * context`: drop `authorizeA2aRequest` from the route and every stranger who
 * can reach the port talks to a published agent. The regression pins around it
 * are the ways that defect arrives -- an unsigned request, a signature over the
 * wrong body, a key this instance has never seen, a grant a human has not
 * approved, a grant a human ended, a request signed by our OWN key, and a peer
 * that holds a grant for one agent asking after another.
 *
 * THE REAL COLLABORATORS. `authorizeA2aRequest`, the RFC 9421 profile, the
 * store, `resolveA2aRequestUrl` and `gateway/auth-rate-limit.ts` are all the
 * production ones here; only the ingress is injected, because it belongs to
 * another lane. `protocol-route.ingress.test.ts` beside this file drives the
 * real one.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearConfigCache } from "../../config/io.js";
import {
  a2aRpcBody,
  a2aTestEnvelope,
  A2A_TEST_HOST_AGENT,
  startA2aRouteHarness,
  type A2aRouteHarness,
} from "../a2a-route.test-helpers.js";
import { createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_MAX_MESSAGE_TEXT_BYTES, A2A_MAX_RPC_BODY_BYTES, configureA2aProtocolRoute } from "./protocol-route.js";
import { loadA2aInstanceIdentity } from "../identity.js";
import { signA2aRequest } from "../request-auth.js";
import { revokeA2aGrant } from "../store/grants.js";
import { A2A_MAX_CAUSAL_HOPS } from "../conversation/hop-guard.js";
import type { A2aIngressOutcome } from "../conversation/ingress.js";

let harness: A2aRouteHarness;

function tokenOf(reply: { body: string }): string | undefined {
  try {
    return (JSON.parse(reply.body) as { error?: string }).error;
  } catch {
    return undefined;
  }
}

/** The machine-readable cause out of a JSON-RPC refusal. */
function rpcReason(reply: { body: string }): string | undefined {
  try {
    const parsed = JSON.parse(reply.body) as {
      error?: { data?: Array<{ metadata?: Record<string, string> }> };
    };
    return parsed.error?.data?.[0]?.metadata?.easyReason;
  } catch {
    return undefined;
  }
}

function rpcErrorCode(reply: { body: string }): number | undefined {
  try {
    return (JSON.parse(reply.body) as { error?: { code?: number } }).error?.code;
  } catch {
    return undefined;
  }
}

/**
 * Put the instance behind a reverse proxy, as both of the operator's are.
 *
 * The harness listens on loopback, so the socket peer of every request is
 * 127.0.0.1 -- which is exactly the deployment the finding was about: trust
 * that hop, and `x-forwarded-for` is what says who the caller really is.
 */
function trustLoopbackProxy(): void {
  fs.writeFileSync(
    path.join(harness.env.directory, "easy.json"),
    `${JSON.stringify({ agents: { list: [] }, gateway: { trustedProxies: ["127.0.0.1"] } })}\n`,
  );
  clearConfigCache();
}

/** An ingress that accepts everything, so the route's own denials are what is measured. */
function acceptingIngress(): void {
  configureA2aProtocolRoute({
    admitContext: async ({ call, peerContextId }) => ({
      contextKey: `${call.grantId}:${peerContextId}`,
      grantId: call.grantId,
      role: "server",
      peerContextId,
      localSessionKey: `agent:${call.localAgentId}:main`,
      localAgentId: call.localAgentId,
      returnRoute: { delivery: { deliver: false } },
      state: "active",
      createdAtMs: 1,
      updatedAtMs: 1,
    }),
    receiveMessage: async () =>
      ({
        state: { status: "delivered", deliveryId: "d-1" },
        correlation: { kind: "return_input", grantId: "g", peerContextId: "c", messageId: "m" },
        correlationKey: "k",
        contextKey: "ck",
        author: { kind: "agent", displayName: "peer" },
      }) satisfies A2aIngressOutcome,
  });
}

afterEach(async () => {
  configureA2aProtocolRoute({});
  await harness?.dispose();
});

describe("the A2A protocol route refuses before it does anything", () => {
  beforeEach(async () => {
    harness = await startA2aRouteHarness();
    acceptingIngress();
  });

  it("refuses an unsigned request", async () => {
    const reply = await harness.post({ body: a2aRpcBody({}), signer: null });
    expect(reply.status).toBe(401);
    expect(tokenOf(reply)).toBe("missing_signature");
  });

  it("refuses a signature whose digest does not describe the bytes", async () => {
    // The classic way a correct-looking RFC 9421 deployment goes wrong: the
    // signature covers the digest HEADER, so a verifier that never hashes the
    // body accepts a swapped one under a valid signature.
    const signedBody = a2aRpcBody({ text: "one", metadata: a2aTestEnvelope() });
    const headers = await signA2aRequest({
      method: "POST",
      url: harness.agentUrl(),
      body: signedBody,
      keyId: harness.peerKeys.keyId,
      privateKeyPem: harness.peerKeys.privateKeyPem,
      headers: { "content-type": "application/json" },
    });
    const swapped = await fetch(harness.agentUrl(), {
      method: "POST",
      headers,
      body: a2aRpcBody({ text: "two", messageId: "m-2", metadata: a2aTestEnvelope() }),
    });
    expect(swapped.status).toBe(401);
    expect(tokenOf({ body: await swapped.text() })).toBe("digest_mismatch");
  });

  it("refuses a key this instance has never seen", async () => {
    const stranger = createA2aTestKeys();
    const reply = await harness.post({ body: a2aRpcBody({}), signer: stranger });
    expect(reply.status).toBe(401);
    expect(tokenOf(reply)).toBe("unknown_peer");
  });

  it("refuses a request signed by this instance's own key", async () => {
    const identity = loadA2aInstanceIdentity();
    if (!identity.ok) {
      throw new Error("identity unavailable");
    }
    const reply = await harness.post({ body: a2aRpcBody({}), signer: identity.identity });
    expect(reply.status).toBe(403);
    expect(tokenOf(reply)).toBe("self_peer");
  });

  it("refuses an agent this instance does not publish", async () => {
    const reply = await harness.post({ body: a2aRpcBody({}), agentId: "not-published" });
    expect(reply.status).toBe(403);
    expect(tokenOf(reply)).toBe("unknown_publication");
  });

  it("refuses a request addressed at an origin this instance does not answer for", async () => {
    process.env.EASY_GATEWAY_PUBLIC_URL = "https://somewhere-else.example";
    try {
      const reply = await harness.post({ body: a2aRpcBody({}) });
      expect(reply.status).toBe(400);
      expect(tokenOf(reply)).toBe("wrong_origin");
    } finally {
      process.env.EASY_GATEWAY_PUBLIC_URL = harness.origin;
    }
  });

  it("refuses a body over the envelope cap, and the refusal reaches the caller", async () => {
    const reply = await harness.post({ body: a2aRpcBody({ text: "x".repeat(A2A_MAX_RPC_BODY_BYTES + 1024) }) });
    expect(reply.status).toBe(413);
    expect(tokenOf(reply)).toBe("body_too_large");
  });

  it("refuses a message over the inline turn limit with its own token", async () => {
    const reply = await harness.post({
      body: a2aRpcBody({ text: "x".repeat(A2A_MAX_MESSAGE_TEXT_BYTES + 1), metadata: a2aTestEnvelope() }),
    });
    expect(reply.status).toBe(413);
    expect(tokenOf(reply)).toBe("message_too_large");
  });

  it("refuses a body that is not JSON", async () => {
    const reply = await harness.post({ body: "{not json" });
    expect(reply.status).toBe(400);
    expect(tokenOf(reply)).toBe("malformed_body");
  });

  it("refuses a message with no Easy envelope", async () => {
    const reply = await harness.post({ body: a2aRpcBody({}) });
    expect(reply.status).toBe(400);
    expect(tokenOf(reply)).toBe("wire_envelope_absent");
  });

  it("refuses a message whose envelope cannot be read", async () => {
    const reply = await harness.post({ body: a2aRpcBody({ metadata: { "easy.a2a": { v: 1, author: {} } } }) });
    expect(reply.status).toBe(400);
    expect(tokenOf(reply)).toBe("wire_envelope_malformed");
  });

  it("refuses a message from a newer dialect rather than reading half of it", async () => {
    const reply = await harness.post({ body: a2aRpcBody({ metadata: a2aTestEnvelope({ v: 99 }) }) });
    expect(reply.status).toBe(400);
    expect(tokenOf(reply)).toBe("wire_version_unsupported");
  });

  it("refuses an exchange past the causal-chain bound", async () => {
    const reply = await harness.post({
      body: a2aRpcBody({ metadata: a2aTestEnvelope({ chain: { id: "chain-1", hop: A2A_MAX_CAUSAL_HOPS } }) }),
    });
    expect(reply.status).toBe(403);
    expect(tokenOf(reply)).toBe("hop_limit_exceeded");
  });

  it("refuses a verb this route does not serve", async () => {
    const reply = await fetch(harness.agentUrl(), { method: "PUT" });
    expect(reply.status).toBe(405);
    expect(tokenOf({ body: await reply.text() })).toBe("method_not_allowed");
  });

  it("locks out a stranger after ten refusals", async () => {
    const stranger = createA2aTestKeys();
    let lastToken: string | undefined;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const reply = await harness.post({ body: a2aRpcBody({ messageId: `m-${attempt}` }), signer: stranger });
      lastToken = tokenOf(reply);
      if (reply.status === 429) {
        break;
      }
    }
    expect(lastToken).toBe("too_many_requests");
  });

  /**
   * THE CASE THAT BITES FOR THE LIMITER, and it needs two callers.
   *
   * The key was `req.socket.remoteAddress` with no forwarded headers and no
   * trusted-proxy list, so behind a reverse proxy -- which is how both of the
   * operator's instances run -- every caller in the world shared one bucket.
   * Ten deliberately bad requests from anywhere put it into a sixty-second
   * lockout and every authorised peer's message was refused 429 before its
   * signature was looked at, at ten requests a minute from an unauthenticated
   * position. Found by the independent review of chunk B (F2).
   */
  it("keeps a stranger's lockout off another caller behind the same proxy", async () => {
    trustLoopbackProxy();
    const stranger = createA2aTestKeys();
    let strangerLockedOut = false;
    for (let attempt = 0; attempt < 12 && !strangerLockedOut; attempt += 1) {
      const reply = await harness.post({
        body: a2aRpcBody({ messageId: `m-${attempt}` }),
        signer: stranger,
        headers: { "x-forwarded-for": "10.0.0.1" },
      });
      strangerLockedOut = reply.status === 429;
    }
    expect(strangerLockedOut, "the stranger was never locked out, so this proves nothing").toBe(true);

    const paired = await harness.post({
      body: a2aRpcBody({ messageId: "m-paired", metadata: a2aTestEnvelope() }),
      headers: { "x-forwarded-for": "10.0.0.2" },
    });
    expect(paired.status).not.toBe(429);
    expect(tokenOf(paired)).not.toBe("too_many_requests");
  });

  it("never lets an authorised caller clear a counter it did not fill", async () => {
    // `limiter.reset(ip, scope)` on every successful authorization deleted the
    // SHARED bucket, so a legitimate peer's ordinary traffic continuously wiped
    // an attacker's counter and the stranger never accumulated. The reset is
    // keyed on the peer now, so it can only ever clear the peer's own.
    trustLoopbackProxy();
    const stranger = createA2aTestKeys();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await harness.post({
        body: a2aRpcBody({ messageId: `m-${attempt}` }),
        signer: stranger,
        headers: { "x-forwarded-for": "10.0.0.1" },
      });
    }

    const paired = await harness.post({
      body: a2aRpcBody({ messageId: "m-paired", metadata: a2aTestEnvelope() }),
      headers: { "x-forwarded-for": "10.0.0.2" },
    });
    expect(paired.status).not.toBe(429);

    const afterLaundering = await harness.post({
      body: a2aRpcBody({ messageId: "m-again" }),
      signer: stranger,
      headers: { "x-forwarded-for": "10.0.0.1" },
    });
    expect(afterLaundering.status).toBe(429);
    expect(tokenOf(afterLaundering)).toBe("too_many_requests");
  });

  /**
   * THE CASE THAT BITES FOR THE PEER'S OWN BUCKET, and it needs two PEERS.
   *
   * Past the signature and the grant, every refusal is charged to the caller's
   * peer id -- and that key was the plain string `peer:<uuid>`, which the
   * limiter resolved as an address, failed to read, and filed under the literal
   * "unknown". So every paired peer on the instance shared one bucket in both
   * directions. Neither address case above can see it: both use one peer.
   * Found by the independent re-review of chunk B (R1).
   */
  it("keeps one paired peer's lockout off another paired peer", async () => {
    const second = await harness.addPeer();
    let firstLockedOut = false;
    for (let attempt = 0; attempt < 12 && !firstLockedOut; attempt += 1) {
      // Signed by a paired peer, so it is authorised, and unreadable as
      // JSON-RPC, so it is refused AFTER the grant is known and charged to the
      // peer rather than to the address.
      const reply = await harness.post({ body: `not json ${attempt}` });
      firstLockedOut = reply.status === 429;
    }
    expect(firstLockedOut, "the first peer was never locked out, so this proves nothing").toBe(true);

    const other = await harness.post({ body: "not json either", signer: second.keys });

    expect(other.status).not.toBe(429);
    expect(tokenOf(other)).toBe("malformed_body");
  });

  it("never lets one peer's success clear another peer's counter", async () => {
    const second = await harness.addPeer();
    let firstLockedOut = false;
    for (let attempt = 0; attempt < 12 && !firstLockedOut; attempt += 1) {
      const reply = await harness.post({ body: `not json ${attempt}` });
      firstLockedOut = reply.status === 429;
    }
    expect(firstLockedOut, "the first peer was never locked out, so this proves nothing").toBe(true);

    const accepted = await harness.post({
      body: a2aRpcBody({ messageId: "m-second", metadata: a2aTestEnvelope() }),
      signer: second.keys,
    });
    expect(accepted.status).toBe(200);

    const stillLocked = await harness.post({ body: "not json again" });
    expect(stillLocked.status).toBe(429);
    expect(tokenOf(stillLocked)).toBe("too_many_requests");
  });

  /**
   * R2: the peer's bucket was emptied by every request that reached it.
   *
   * `limiter.reset(peerKey)` sat immediately after the authorization and before
   * every refusal that charges the peer, so at most one failure was ever in the
   * bucket and the peer-side check could not refuse with ten attempts. The
   * reset is now the last line of the vetting, once the request has been
   * accepted. Put it back where it was and the case above never locks out.
   */
  it("clears a peer's counter when a request is accepted, and not when one is refused", async () => {
    // Nine refusals, then one ACCEPTED request, then nine more: with the reset
    // in the right place the tenth refusal after the accepted one is still
    // inside the bound, so the peer is not locked out.
    for (let attempt = 0; attempt < 9; attempt += 1) {
      expect((await harness.post({ body: `not json ${attempt}` })).status).toBe(400);
    }
    const accepted = await harness.post({
      body: a2aRpcBody({ messageId: "m-clears", metadata: a2aTestEnvelope() }),
    });
    expect(accepted.status).toBe(200);

    for (let attempt = 0; attempt < 9; attempt += 1) {
      expect(
        (await harness.post({ body: `not json again ${attempt}` })).status,
        `refusal ${attempt} after an accepted request should still be inside the bound`,
      ).toBe(400);
    }
  });

  it("charges an authenticated peer for an id no key can be built from", async () => {
    // F11's own refusal was free: an authenticated peer could send unkeyable
    // ids at line rate for ever, each costing a body read and an Ed25519
    // verification, and neither the limiter nor the grant budget saw it.
    let lockedOut = false;
    for (let attempt = 0; attempt < 12 && !lockedOut; attempt += 1) {
      const reply = await harness.post({
        body: a2aRpcBody({ messageId: `m-${attempt}`, contextId: "  ", metadata: a2aTestEnvelope() }),
      });
      lockedOut = reply.status === 429;
    }
    expect(lockedOut).toBe(true);
  });

  it("answers an unknown JSON-RPC method with the protocol's own refusal", async () => {
    const reply = await harness.post({ body: a2aRpcBody({ method: "DoSomethingElse" }) });
    expect(reply.status).toBe(200);
    expect(rpcErrorCode(reply)).toBe(-32601);
  });

  it("refuses to enumerate tasks or take a push-notification config", async () => {
    for (const method of ["ListTasks", "CreateTaskPushNotificationConfig"]) {
      const reply = await harness.post({ body: a2aRpcBody({ method }) });
      expect(reply.status).toBe(200);
      expect(rpcReason(reply)).toMatch(/unsupported/);
    }
  });
});

describe("the grant is rechecked on every request", () => {
  it("refuses a peer whose grant a human has not approved", async () => {
    harness = await startA2aRouteHarness({ grantState: "pending" });
    acceptingIngress();
    const reply = await harness.post({ body: a2aRpcBody({ metadata: a2aTestEnvelope() }) });
    expect(reply.status).toBe(403);
    expect(tokenOf(reply)).toBe("grant_pending");
  });

  it("refuses a peer whose grant a human ended, mid-conversation", async () => {
    harness = await startA2aRouteHarness();
    acceptingIngress();
    const before = await harness.post({ body: a2aRpcBody({ metadata: a2aTestEnvelope() }) });
    expect(before.status).toBe(200);
    await revokeA2aGrant(harness.grantId);
    const after = await harness.post({ body: a2aRpcBody({ messageId: "m-2", metadata: a2aTestEnvelope() }) });
    expect(after.status).toBe(403);
    expect(tokenOf(after)).toBe("grant_revoked");
  });

  it("refuses a peer asking after an agent its grant does not cover", async () => {
    harness = await startA2aRouteHarness();
    acceptingIngress();
    const reply = await harness.post({ body: a2aRpcBody({ metadata: a2aTestEnvelope() }), agentId: "other-agent" });
    expect(reply.status).toBe(403);
    expect(tokenOf(reply)).toBe("unknown_publication");
  });
});

describe("a context this instance never opened", () => {
  it("is refused, and the peer is not told which of the reasons it was", async () => {
    harness = await startA2aRouteHarness();
    // No admitter: exactly the state of an instance whose native side is not
    // wired, and of one that simply has no row for the id.
    configureA2aProtocolRoute({});
    const reply = await harness.post({
      body: a2aRpcBody({ contextId: "a-context-nobody-opened", metadata: a2aTestEnvelope() }),
    });
    expect(reply.status).toBe(200);
    expect(rpcReason(reply)).toBe("unknown_context");
    expect(reply.body).not.toContain("admission");
  });
});

describe("the agent card", () => {
  beforeEach(async () => {
    harness = await startA2aRouteHarness();
  });

  it("is the same bytes for an agent this instance publishes and one it does not", async () => {
    const published = await harness.get(A2A_TEST_HOST_AGENT);
    const invented = await harness.get("no-such-agent-here");
    expect(published.status).toBe(200);
    expect(invented.status).toBe(200);
    const normalise = (reply: { body: string }, id: string): string => reply.body.split(id).join("<id>");
    expect(normalise(published, A2A_TEST_HOST_AGENT)).toBe(normalise(invented, "no-such-agent-here"));
  });

  it("advertises streaming, the Easy extension, and no push notifications", async () => {
    const reply = await harness.get();
    const card = JSON.parse(reply.body) as {
      capabilities?: { streaming?: boolean; pushNotifications?: boolean; extensions?: Array<{ uri: string }> };
      supportedInterfaces?: Array<{ url: string; protocolBinding: string }>;
      skills?: Array<{ id?: string }>;
    };
    expect(card.capabilities?.streaming).toBe(true);
    expect(card.capabilities?.pushNotifications).toBeFalsy();
    expect(card.capabilities?.extensions?.[0]?.uri).toBe("https://host.example.com/a2a/ext/conversation/v1");
    expect(card.supportedInterfaces?.[0]?.protocolBinding).toBe("JSONRPC");
    expect(card.supportedInterfaces?.[0]?.url).toBe(harness.agentUrl());
    // ONE skill, on the wire as well as in the builder. A2A 1.0 section 5.7
    // forbids an empty required array, and the one entry describes the
    // endpoint, so the bytes are still identical for every id -- which the
    // case above is what proves.
    expect(card.skills ?? []).toHaveLength(1);
    expect(card.skills?.[0]?.id).toBe("conversation");
  });

  it("carries the protocol surface version and no provider, not a build stamp", async () => {
    const reply = await harness.get();
    const card = JSON.parse(reply.body) as { version?: string; provider?: unknown };
    expect(card.version).toBe("1.1.0");
    expect(card.provider ?? null).toBeNull();
  });
});
