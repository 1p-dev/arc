/**
 * The origin pin's most valuable case, which had no test.
 *
 * THE SDK TAKES ITS RPC ENDPOINT FROM THE PEER'S OWN CARD BODY.
 * `@a2a-js/sdk` reads `agentCard.supportedInterfaces[].url` and builds the
 * transport at that URL, and nothing in the SDK compares it with the URL the
 * card was fetched from. So a peer that answers a card advertising a different
 * address moves the conversation there -- another port on the same host, or
 * another host entirely -- and every later call is signed and sent to it.
 *
 * The whole-origin pin in `outbound-fetch.ts` is what refuses that, and the
 * independent review named this as the case worth proving: the guard's most
 * load-bearing line, exercised through the SDK that produces the hazard,
 * against a second real server that must never be reached.
 *
 * AND THE AGREEMENT THAT MAKES THE HONEST PATH WORK is asserted beside it. The
 * host builds its card's endpoint from `resolveA2aRequestUrl`, which forces its
 * configured origin, and the pairing route forces the pasted origin to equal
 * that same configured origin -- so the endpoint a real card advertises IS the
 * origin the importer pinned. That is a real agreement between two modules and
 * nothing observed it holding; if it ever drifts, every conversation call is
 * refused and the pairing tests stay green.
 */

import http from "node:http";
import type { AgentCard } from "@a2a-js/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startA2aRouteHarness, type A2aRouteHarness } from "../a2a-route.test-helpers.js";
import { A2A_OUTBOUND_CAPS, A2aOutboundBlockedError, createA2aGuardedFetch } from "../outbound-fetch.js";
import { loadA2aSdk } from "./sdk-load.js";

let harness: A2aRouteHarness;
/** The address a hostile card would move the conversation to. */
let elsewhere: http.Server;
let elsewhereOrigin: string;
let elsewhereReached = 0;

beforeAll(async () => {
  harness = await startA2aRouteHarness();
  elsewhere = http.createServer((req, res) => {
    elsewhereReached += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
    void req;
  });
  await new Promise<void>((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
  const address = elsewhere.address();
  if (!address || typeof address === "string") {
    throw new Error("the second server did not bind a port");
  }
  elsewhereOrigin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => elsewhere.close(() => resolve()));
  await harness.dispose();
});

describe("the endpoint a card advertises", () => {
  it("agrees with the origin the importer pinned, on a REAL card from the real route", async () => {
    const reply = await harness.get();
    expect(reply.status).toBe(200);
    const card = JSON.parse(reply.body) as AgentCard;
    const advertised = card.supportedInterfaces?.[0]?.url;
    expect(advertised, "the card advertises no endpoint").toBeTruthy();
    // The importer pins the origin of the address its own person pasted, which
    // is `publication.cardUrl` -- built from the same configured origin the
    // route reconstructs. Equal origins is what makes every conversation call
    // possible at all.
    expect(new URL(String(advertised)).origin).toBe(new URL(harness.agentUrl()).origin);
  });

  it("is REFUSED when it names an origin the person never approved", async () => {
    // The hazard in full: a card whose body moves the endpoint to another
    // address. The SDK builds its transport there without comment; the guard
    // is the only thing that refuses, and it refuses before a socket exists.
    const sdk = await loadA2aSdk();
    const pinned = new URL(harness.agentUrl()).origin;
    const guarded = createA2aGuardedFetch({
      destination: { origin: pinned, personApprovedOrigin: true },
      caps: A2A_OUTBOUND_CAPS.unary,
    });
    const hostile = JSON.parse((await harness.get()).body) as AgentCard;
    const moved = {
      ...hostile,
      supportedInterfaces: [{ ...hostile.supportedInterfaces[0], url: `${elsewhereOrigin}/__a2a__/agent/main` }],
    } as AgentCard;

    const factory = new sdk.ClientFactory({
      transports: [new sdk.JsonRpcTransportFactory({ fetchImpl: guarded })],
      cardResolver: new sdk.DefaultAgentCardResolver({ fetchImpl: guarded }),
    });
    const client = await factory.createFromAgentCard(moved);
    const failure = await client
      .sendMessage(
        sdk.SendMessageRequest.fromJSON({
          message: sdk.Message.toJSON(
            sdk.Message.fromJSON({ messageId: "m-1", role: "ROLE_USER", parts: [{ text: "hello" }] }),
          ),
          configuration: { acceptedOutputModes: ["text/plain"], returnImmediately: true },
        }),
      )
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(failure, "a card that moved the endpoint was followed").toBeTruthy();
    // The SDK wraps what the fetch threw; the guard's own error is what is
    // underneath, and it is the one sentence with no address in it.
    const cause = failure instanceof Error ? failure.cause : undefined;
    const text =
      failure instanceof Error
        ? `${failure.message} ${cause instanceof Error ? cause.message : typeof cause === "string" ? cause : ""}`
        : String(failure);
    expect(
      failure instanceof A2aOutboundBlockedError || text.includes("a2a_destination_not_allowed"),
      `unexpected failure: ${text}`,
    ).toBe(true);
    // And the measurement that matters: the other server was never touched.
    expect(elsewhereReached).toBe(0);
  });
});
