/**
 * The other instance is being redeployed, and everything answers `200 text/html`.
 *
 * THE FAULT IS REAL AND WAS MEASURED, not imagined. While a gateway container
 * is recreated behind Traefik the docker provider briefly has no backend for
 * the priority-10 gateway routers, so the priority-1 single-page-app catch-all
 * answers every path: the agent card, `POST /__a2a__/agent/<id>`, its SSE
 * stream, and the pairing POSTs. The second instance in this round hit it on
 * its own `/health` and reported it; its readiness loop had passed on that
 * HTML, because `curl -sf` accepts any 200.
 *
 * ONE RULE, FOUR CALLERS, AND THE POINT IS THAT THEY AGREE. A 2xx whose media
 * type is not what the call asked for is a retryable transport failure and
 * nothing else: never parsed, never a protocol answer, and never the terminal
 * `failed` that tells a person their message did not arrive when it is about
 * to start arriving again. The conversation transport, the reconciliation it
 * drives, the share-card fetch and the pairing POST are all asserted here
 * against ONE real socket, because that is the only instrument that can say
 * what the SDK and the guard really do with such an answer.
 *
 * AND THE SDK IS WHY THIS IS OURS. `@a2a-js/sdk` 1.1.0 does refuse both shapes
 * today -- its JSON-RPC arm throws out of `response.json()` and its SSE arm
 * checks the content type itself -- but neither fact is pinned by
 * `sdk-pin.test.ts`, which pins the version, and the SSE one fails in the worst
 * direction if it relaxes: a reader that tolerated a non-event body would walk
 * an HTML page, find no frames and end cleanly, which the conversation layer
 * reads as the peer having accepted the message.
 */

import http from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { A2A_OUTGOING_GRANT_DIRECTION } from "../canon/a2a-grant-state.js";
import {
  A2A_EVENT_STREAM_ANSWER,
  A2A_JSON_ANSWER,
  A2aWrongAnswerError,
  a2aAnswerMediaTypeIsExpected,
  readA2aAnswerMediaType,
  refuseA2aWrongAnswer,
} from "./answer-media-type.js";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment, type A2aTestKeys } from "./a2a.test-helpers.js";
import { reconcileA2aExchange } from "./conversation/reconcile.js";
import { A2A_PAIRING_WIRE_VERSION } from "./contract.js";
import { createHttpA2aPeerPairingTransport, type A2aPeerTarget } from "./pairing/peer-client.js";
import { fetchA2aShareProfile } from "./profile/fetch.js";
import { ensureSelfA2aPeer } from "./service.js";
import { openA2aContext } from "./store/contexts.js";
import { createA2aGrant } from "./store/grants.js";
import { upsertA2aPeer } from "./store/peers.js";
import { upsertA2aPublishedAgent } from "./store/publications.js";
import type { A2aContext } from "./store/types.js";
import { createA2aSdkTransport, forgetA2aPeerCard } from "./transport/client.js";
import type { A2aTransport } from "./transport/types.js";

/** What a single-page app's index looks like coming back under a 200. */
const SPA_INDEX = '<!doctype html><html><head><title>Easy</title></head><body><div id="root"></div></body></html>';

let server: http.Server;
let origin: string;
/** Every path the redeploying instance was asked for. */
let asked: string[];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    asked.push(req.url ?? "");
    // The catch-all's answer, verbatim in shape: a 200, an HTML media type, and
    // a page. It answers POST and GET alike, which is the whole of the fault.
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(SPA_INDEX) });
    res.end(SPA_INDEX);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("the redeploying peer did not bind a port");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  asked = [];
});

describe("the rule itself", () => {
  it("reads a media type out of a header, whatever it is dressed in", () => {
    expect(readA2aAnswerMediaType("text/html; charset=utf-8")).toBe("text/html");
    expect(readA2aAnswerMediaType("  APPLICATION/JSON  ")).toBe("application/json");
    expect(readA2aAnswerMediaType(null)).toBeNull();
    expect(readA2aAnswerMediaType("")).toBeNull();
  });

  it("bites on a declared type the call did not ask for, and NOT on an absent one", () => {
    // Both halves, because a one-sided case passes against code that is always
    // strict as happily as against code that is always lenient. An absent
    // header is a sloppy peer rather than evidence of a proxy, and refusing it
    // would newly break an instance that works today on a guess.
    expect(a2aAnswerMediaTypeIsExpected("text/html", [A2A_JSON_ANSWER])).toBe(false);
    expect(a2aAnswerMediaTypeIsExpected(null, [A2A_JSON_ANSWER])).toBe(true);
    expect(a2aAnswerMediaTypeIsExpected("application/json", [A2A_JSON_ANSWER, A2A_EVENT_STREAM_ANSWER])).toBe(true);
    expect(a2aAnswerMediaTypeIsExpected("text/event-stream", [A2A_JSON_ANSWER, A2A_EVENT_STREAM_ANSWER])).toBe(true);
  });

  it("judges a 2xx and leaves every other status to its own status", () => {
    // A 4xx is the peer deciding and a 5xx is something breaking after it was
    // asked; on the pairing path the body of a 4xx is the peer's own reason,
    // which is the most useful thing an operator gets.
    const html = { "content-type": "text/html" };
    expect(() => refuseA2aWrongAnswer(new Response("<p>", { status: 200, headers: html }), [A2A_JSON_ANSWER])).toThrow(
      A2aWrongAnswerError,
    );
    expect(() => refuseA2aWrongAnswer(new Response("<p>", { status: 404, headers: html }), [A2A_JSON_ANSWER])).not.toThrow();
    expect(() => refuseA2aWrongAnswer(new Response("<p>", { status: 502, headers: html }), [A2A_JSON_ANSWER])).not.toThrow();
  });

  it("says what came back and never where it came from", () => {
    const error = new A2aWrongAnswerError({ mediaType: "text/html", expected: [A2A_JSON_ANSWER], status: 200 });
    expect(error.message).toContain("text/html");
    expect(error.message).toContain(A2A_JSON_ANSWER);
    // The sentence a person reads carries no address and no page.
    expect(error.message).not.toContain("127.0.0.1");
    expect(error.message).not.toContain("<");
  });
});

describe("the conversation transport against a redeploying peer", () => {
  let env: A2aTestEnvironment;
  let keys: A2aTestKeys;
  let transport: A2aTransport;
  let grantId: string;
  let context: A2aContext;

  const correlation = (messageId: string) => ({
    kind: "initiating_request" as const,
    grantId,
    peerContextId: "ctx-redeploy",
    messageId,
  });

  beforeEach(async () => {
    env = createA2aTestEnvironment("a2a-redeploy-");
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error(`self peer unavailable: ${self.reason}`);
    }
    keys = createA2aTestKeys();
    const peer = await upsertA2aPeer({ publicKey: keys.publicKey, label: "redeploying" });
    const publication = await upsertA2aPublishedAgent({
      hostPeerId: peer.peerId,
      hostAgentId: "general",
      // The address a person pasted, which is the one now answering HTML.
      cardUrl: `${origin}/__a2a__/agent/general`,
    });
    const grant = await createA2aGrant({
      direction: A2A_OUTGOING_GRANT_DIRECTION,
      granteePeerId: peer.peerId,
      publicationId: publication.publicationId,
      state: "active",
    });
    grantId = grant.grantId;
    context = await openA2aContext({
      grantId,
      role: "client",
      peerContextId: "ctx-redeploy",
      localSessionKey: "agent:imported:a2a:chat",
      localAgentId: "imported",
      returnRoute: { delivery: { deliver: false } },
    });
    forgetA2aPeerCard();
    transport = createA2aSdkTransport({
      loadIdentity: () => ({
        ok: true,
        identity: {
          keyId: keys.keyId,
          publicKey: keys.publicKey,
          publicKeyPem: "",
          privateKeyPem: keys.privateKeyPem,
          createdAtMs: 0,
        },
      }),
    });
  });

  afterEach(() => {
    forgetA2aPeerCard();
    env.dispose();
  });

  it("never reads an HTML page as an accepted send", async () => {
    const result = await transport.send({
      correlation: correlation("m-send"),
      text: "are you there",
      author: { kind: "human", displayName: "Ada" },
    });
    // The whole of the danger in one assertion: an HTML page must not become an
    // acceptance. `uncertain` is the retryable class, and it is what the
    // conversation layer chases rather than settles.
    expect(result.status, JSON.stringify(result)).toBe("uncertain");
    if (result.status !== "uncertain") {
      return;
    }
    expect(result.detail).toContain("text/html");
    // Not the SDK's parser error, and not a page: what a person reads has to
    // say what happened.
    expect(result.detail).not.toContain("<!doctype");
    expect(result.detail).not.toContain("is not valid JSON");
  });

  it("never reads an HTML page as a stream that ended, which would read as accepted", async () => {
    // THE CASE THAT WOULD BE WORST. A stream that ends with no frames and no
    // error is `accepted` with no terminal state, and the person's chat would
    // show the exchange starting and nothing else.
    const frames: unknown[] = [];
    const result = await transport.stream(
      { correlation: correlation("m-stream"), text: "a long question", author: { kind: "human", displayName: "Ada" } },
      (event) => frames.push(event),
    );
    expect(result.status, JSON.stringify(result)).toBe("uncertain");
    expect(frames, "an HTML page was walked as if it carried frames").toHaveLength(0);
    // ASSERTED ON OUR OWN SENTENCE, DELIBERATELY. The SDK refuses this shape
    // too, so a case that checked only the status would pass against code that
    // had deleted the rule and would be pinning `@a2a-js/sdk` rather than this
    // repository. The detail is what says the refusal was ours.
    expect(result.status === "uncertain" ? result.detail : "").toContain("text/html");
  });

  it("cannot be asked about a task, rather than answering that there is none", async () => {
    // `absent` is a FACT -- the peer has no such task -- and the reconciliation
    // settles a chat entry on it. A redeploying proxy must never produce one.
    const fetched = await transport.fetchTask({ correlation: correlation("m-fetch"), peerTaskId: "task-1" });
    expect(fetched.status).toBe("unavailable");
    if (fetched.status !== "unavailable") {
      return;
    }
    expect(fetched.reason).toBe("uncertain");
    expect(fetched.detail, "the refusal came from the SDK's parser, not from this repository").toContain("text/html");
  });

  it("reports a cancel it could not place as uncertain, not as the peer refusing", async () => {
    const cancelled = await transport.cancel({ correlation: correlation("m-cancel"), peerTaskId: "task-1" });
    expect(cancelled.status, JSON.stringify(cancelled)).toBe("uncertain");
    expect(cancelled.status === "uncertain" ? cancelled.detail : "").toContain("text/html");
  });

  it("reconciles to unknown, never to failed, while the peer is down for a redeploy", async () => {
    // The end of the sequence the brief cares about: the chat is told the
    // exchange cannot be established, which a later sweep can still move to
    // `recovered`. `failed` would be written once and never revisited.
    const reconciled = await reconcileA2aExchange({
      context,
      peerTaskId: "task-1",
      messageId: "m-reconcile",
      transport,
      publishedAgentName: "general",
      receive: async () => {
        throw new Error("the ingress must not be reached for an answer that never came");
      },
    });
    expect(reconciled.state, JSON.stringify(reconciled)).toBe("unknown");
    expect(reconciled.detail).toContain("could not be asked");
  });

  it("asked the redeploying instance for something, so none of this passed by never calling", async () => {
    // The control every "it refused" case in this file needs: a refusal that
    // happened because no request was made would assert nothing at all.
    await transport.send({
      correlation: correlation("m-control"),
      text: "hello",
      author: { kind: "human", displayName: "Ada" },
    });
    expect(asked.length, "no request reached the peer, so the refusals prove nothing").toBeGreaterThan(0);
  });
});

describe("the other two callers of the same rule", () => {
  it("reads a redeploying peer's share card as unreachable, not as a card it cannot read", async () => {
    // `malformed` is the terminal reading: "the other instance sent a card this
    // build cannot read", about an instance that is merely restarting.
    const result = await fetchA2aShareProfile(
      { origin, shareToken: "t".repeat(43) },
      { personApprovedOrigin: true },
    );
    expect(result).toMatchObject({ ok: false, reason: "unreachable" });
    if (result.ok) {
      return;
    }
    expect(result.detail).toContain("text/html");
  });

  it("reads a redeploying peer's pairing answer as unreachable, and quotes no page at the operator", async () => {
    const target: A2aPeerTarget = { origin, shareToken: "t".repeat(43) };
    const result = await createHttpA2aPeerPairingTransport({
      identity: createA2aTestKeys(),
      personApprovedOrigin: true,
    }).requestPairing(target, {
      v: A2A_PAIRING_WIRE_VERSION,
      publicKey: "pk",
      shareToken: target.shareToken,
      codeSalt: "salt",
      sasCommitment: "commit",
    });
    // `malformed_reply` reads to an operator as "that is not an Easy instance",
    // and it used to arrive with 200 bytes of somebody's HTML attached.
    expect(result).toMatchObject({ ok: false, reason: "unreachable" });
    if (result.ok) {
      return;
    }
    expect(result.detail).not.toContain("<!doctype");
  });
});
