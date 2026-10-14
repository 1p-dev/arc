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
import { A2A_MAX_CAUSAL_HOPS } from "../conversation/hop-guard.js";
import type { A2aIngressOutcome } from "../conversation/ingress.js";
import { loadA2aInstanceIdentity } from "../identity.js";
import { signA2aRequest } from "../request-auth.js";
import { revokeA2aGrant } from "../store/grants.js";
import { writeA2aWireReceipt } from "../wire/receipt.js";
import {
  A2A_MAX_MESSAGE_TEXT_BYTES,
  A2A_MAX_RPC_BODY_BYTES,
  a2aPeerLimiterVerdict,
  configureA2aProtocolRoute,
} from "./protocol-route.js";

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
    return parsed.error?.data?.[0]?.metadata?.playerOneReason;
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
    path.join(harness.env.directory, "1p.json"),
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
    process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://somewhere-else.example";
    try {
      const reply = await harness.post({ body: a2aRpcBody({}) });
      expect(reply.status).toBe(400);
      expect(tokenOf(reply)).toBe("wrong_origin");
    } finally {
      process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = harness.origin;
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

  it("refuses a message with no Player One envelope", async () => {
    const reply = await harness.post({ body: a2aRpcBody({}) });
    expect(reply.status).toBe(400);
    expect(tokenOf(reply)).toBe("wire_envelope_absent");
  });

  it("refuses a message whose envelope cannot be read", async () => {
    const reply = await harness.post({ body: a2aRpcBody({ metadata: { "player-one.a2a": { v: 1, author: {} } } }) });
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

  /**
   * E2: every refusal decided INSIDE the request handler was free, and the
   * request that carried it had already cleared the peer's counter.
   *
   * The reset was the last line of the vetting, which is still before the
   * handler runs. So an unknown context, a grant over its budget, a task that is
   * not the caller's and an operation this instance does not offer all cost a
   * peer nothing, and each one wiped whatever that peer had accumulated. The
   * counter now moves once the handler has ANSWERED. Found by the independent
   * review of B1.
   */
  it("charges a refusal the handler decides, until the peer is locked out", async () => {
    // `ListTasks` is vetted cleanly and refused by the handler with a token: the
    // shape every handler refusal has. Before, this loop never locked out.
    let lockedOut = false;
    for (let attempt = 0; attempt < 12 && !lockedOut; attempt += 1) {
      const reply = await harness.post({ body: a2aRpcBody({ method: "ListTasks", id: attempt + 1 }) });
      if (reply.status === 200) {
        expect(rpcReason(reply), "the control: this really is a handler refusal").toMatch(/unsupported/);
      }
      lockedOut = reply.status === 429;
    }
    expect(lockedOut).toBe(true);
  });

  it("does not let a refused request clear what the peer had accumulated", async () => {
    // Nine charged refusals, then a request the handler refuses. Before, that
    // tenth request passed the vetting and RESET the counter, so the eleventh
    // was inside the bound again and a peer could alternate for ever.
    for (let attempt = 0; attempt < 9; attempt += 1) {
      expect((await harness.post({ body: `not json ${attempt}` })).status).toBe(400);
    }
    const refused = await harness.post({ body: a2aRpcBody({ method: "ListTasks" }) });
    expect(refused.status).toBe(200);
    expect(rpcReason(refused)).toMatch(/unsupported/);

    expect((await harness.post({ body: "not json, one more" })).status).toBe(429);
  });

  it("charges an SDK refusal that carries no Player One token, which is what a task probe gets", async () => {
    // `GetTask` for an id nobody has answers the SDK's own `TaskNotFoundError`,
    // with no `playerOneReason` on it. It is also exactly what naming somebody
    // else's task answers (B1), so keying the charge on the token alone would
    // have made that probe the one free reset.
    let lockedOut = false;
    for (let attempt = 0; attempt < 12 && !lockedOut; attempt += 1) {
      const reply = await harness.post({
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: attempt + 1,
          method: "GetTask",
          params: { id: `nobody-${attempt}` },
        }),
      });
      if (reply.status === 200) {
        expect(JSON.parse(reply.body).error, "the control: the probe is refused").toBeDefined();
        expect(rpcReason(reply), "the control: and carries no Player One token").toBeUndefined();
      }
      lockedOut = reply.status === 429;
    }
    expect(lockedOut).toBe(true);
  });

  it("charges a refusal decided inside a STREAM, which has no status left to change", async () => {
    // The streaming arm refuses by throwing inside the generator, after the 200
    // and the SSE headers have gone out, so nothing about the HTTP answer says
    // refused. It is settled from the token the thrown error carries.
    configureA2aProtocolRoute({ admitContext: async () => null });
    let lockedOut = false;
    let refusedOnTheStream = 0;
    for (let attempt = 0; attempt < 12 && !lockedOut; attempt += 1) {
      const reply = await harness.post({
        body: a2aRpcBody({
          method: "SendStreamingMessage",
          id: attempt + 1,
          messageId: `m-stream-${attempt}`,
          contextId: `ctx-nobody-${attempt}`,
          metadata: a2aTestEnvelope(),
        }),
      });
      if (reply.status === 200 && reply.body.includes("unknown_context")) {
        refusedOnTheStream += 1;
      }
      lockedOut = reply.status === 429;
    }
    expect(refusedOnTheStream, "the control: these were refused on the stream, not before it").toBeGreaterThan(0);
    expect(lockedOut).toBe(true);
  });

  it("charges a receipt that named nothing, though the peer is answered success", async () => {
    // A receipt answers success whatever it did, so the reply cannot be what
    // the limiter reads: the handler leaves its effect on the call's state bag
    // and this route reads it back. A receipt for a share this instance never
    // offered is a guess like any other.
    const guess = (attempt: number): string =>
      a2aRpcBody({
        id: attempt + 1,
        messageId: `m-receipt-${attempt}`,
        text: "",
        metadata: {
          "player-one.a2a": {
            v: 1,
            author: { kind: "agent", displayName: "the other instance" },
            receipt: writeA2aWireReceipt({
              contentGrantId: "a2a_AAAABBBBCCCCDDDD-_",
              sha256: "b".repeat(64),
              verified: true,
            }),
          },
        },
      });
    let lockedOut = false;
    let answeredSuccess = 0;
    for (let attempt = 0; attempt < 12 && !lockedOut; attempt += 1) {
      const reply = await harness.post({ body: guess(attempt) });
      if (reply.status === 200 && JSON.parse(reply.body).error === undefined) {
        answeredSuccess += 1;
      }
      lockedOut = reply.status === 429;
    }
    expect(
      answeredSuccess,
      "the control: an ignored receipt is answered success, so only the marker can charge it",
    ).toBeGreaterThan(0);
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

  it("advertises streaming, the Player One extension, and push notifications for a late reply", async () => {
    const reply = await harness.get();
    const card = JSON.parse(reply.body) as {
      capabilities?: { streaming?: boolean; pushNotifications?: boolean; extensions?: Array<{ uri: string }> };
      supportedInterfaces?: Array<{ url: string; protocolBinding: string }>;
      skills?: Array<{ id?: string }>;
    };
    expect(card.capabilities?.streaming).toBe(true);
    expect(card.capabilities?.pushNotifications).toBe(true);
    expect(card.capabilities?.extensions?.[0]?.uri).toBe("https://1p.dev/a2a/ext/conversation/v1");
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

describe("what one answered request does to the peer's counter", () => {
  // The table, without a socket. The route cases above show it wired for a
  // refusal and for an ignored receipt; `recorded` and `already_known` need a
  // real offered share to produce, which is the files lane's fixture, so their
  // rows are pinned here.
  it.each([
    [{ refused: true, receipt: null }, "charge"],
    [{ refused: false, receipt: null }, "clear"],
    [{ refused: false, faulted: true, receipt: null }, "leave"],
    [{ refused: false, receipt: "ignored" }, "charge"],
    [{ refused: false, receipt: "recorded" }, "clear"],
    [{ refused: false, receipt: "already_known" }, "leave"],
    // A refusal wins over whatever a receipt did on the way to it.
    [{ refused: true, receipt: "recorded" }, "charge"],
    [{ refused: true, receipt: "already_known" }, "charge"],
  ] as const)("%j is %s", (params, verdict) => {
    expect(a2aPeerLimiterVerdict(params)).toBe(verdict);
  });
});
