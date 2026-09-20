/**
 * The pairing transport with the address guard on it, over a real socket.
 *
 * THE PAIR IS THE WHOLE TEST. A loopback link is reached when a PERSON is
 * driving and refused when the caller is the `a2a_connections` tool, and the
 * two cases are identical in every other respect -- same target, same body,
 * same server. One of them alone would pass against a transport that always
 * allows or always refuses, which is how a flag stops being load-bearing
 * without anything going red.
 *
 * And the refusal is measured as "no socket was opened", not as "an error came
 * back". Against a metadata endpoint those are different products: a refusal
 * after the handshake has already answered the question that was being asked.
 */

import http from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_PAIRING_WIRE_VERSION } from "../contract.js";
import { createHttpA2aPeerPairingTransport, type A2aPeerTarget } from "./peer-client.js";

const keys = createA2aTestKeys();
const TOKEN = "t".repeat(43);

let server: http.Server;
let origin: string;
let connections = 0;
let received: Array<{ url: string; body: string }> = [];
/** What the peer answers next. A case replaces it to misbehave. */
let answer: { status: number; body: string | Buffer } = {
  status: 200,
  body: JSON.stringify({
    v: A2A_PAIRING_WIRE_VERSION,
    requestId: "req-1",
    expiresAtMs: Date.now() + 600_000,
    peerPublicKey: "k",
    hostAgentId: "researcher",
    ephemeralPublicKey: "e",
  }),
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(answer.body);
    });
  });
  server.on("connection", () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("the peer server did not bind a port");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterEach(() => {
  connections = 0;
  received = [];
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function transportFor(personApprovedOrigin: boolean) {
  return createHttpA2aPeerPairingTransport({ identity: keys, personApprovedOrigin });
}

function request(target: A2aPeerTarget) {
  return {
    v: A2A_PAIRING_WIRE_VERSION,
    publicKey: "pk",
    shareToken: target.shareToken,
    codeSalt: "salt",
    sasCommitment: "commit",
  };
}

describe("a pairing call to a loopback peer", () => {
  it("is made when a PERSON is driving, and the signed request arrives whole", async () => {
    const target: A2aPeerTarget = { origin, shareToken: TOKEN };
    const result = await transportFor(true).requestPairing(target, request(target));
    expect(result).toMatchObject({ ok: true });
    expect(connections).toBe(1);
    expect(received[0]?.url).toBe("/__a2a__/pair/request");
    expect(JSON.parse(received[0]?.body ?? "{}")).toMatchObject({ shareToken: TOKEN, sasCommitment: "commit" });
  });

  it("is refused for the agent tool, and no socket is opened", async () => {
    // The same call, one flag different. `a2a_connections`'s `request` action
    // takes its URL from the model, so this is the case that stops a steered
    // agent making three signed POSTs to anything this box can route to.
    const target: A2aPeerTarget = { origin, shareToken: TOKEN };
    const result = await transportFor(false).requestPairing(target, request(target));
    expect(result).toMatchObject({ ok: false, reason: "destination_not_allowed" });
    expect(connections).toBe(0);
    expect(received).toEqual([]);
  });

  it("refuses a metadata endpoint even for a person, and tells them nothing about it", async () => {
    // The person opening is for a private or loopback address somebody pairs
    // over. 169.254.169.254 is not that, on any machine this runs on.
    const target: A2aPeerTarget = { origin: "http://169.254.169.254", shareToken: TOKEN };
    const result = await transportFor(true).requestPairing(target, request(target));
    expect(result).toMatchObject({ ok: false, reason: "destination_not_allowed" });
    if (result.ok) {
      return;
    }
    expect(result.detail).toBe("a2a_destination_not_allowed");
  });

  it("reports an answer that breaks the cap as the PEER's doing, not as unreachable", async () => {
    // 64 KiB is two orders above a pairing reply. A peer that sends more has
    // answered and said too much, which an operator acts on differently from a
    // peer that is down.
    const target: A2aPeerTarget = { origin, shareToken: TOKEN };
    answer = { status: 200, body: Buffer.alloc(256 * 1024, 0x20) };
    try {
      const result = await transportFor(true).requestPairing(target, request(target));
      expect(result).toMatchObject({ ok: false, reason: "refused", detail: "a2a_answer_too_large" });
    } finally {
      answer = {
        status: 200,
        body: JSON.stringify({
          v: A2A_PAIRING_WIRE_VERSION,
          requestId: "req-1",
          expiresAtMs: Date.now() + 600_000,
          peerPublicKey: "k",
          hostAgentId: "researcher",
          ephemeralPublicKey: "e",
        }),
      };
    }
  });

  it("refuses all three calls of a pairing, not only the first", async () => {
    // `reveal` and `status` are separate calls on separate URLs, and a guard
    // wired into one of the three would look exactly like a guard wired into
    // all of them until somebody got as far as the second.
    const target: A2aPeerTarget = { origin: "http://10.0.0.7:8080", shareToken: TOKEN };
    const tool = transportFor(false);
    expect(await tool.requestPairing(target, request(target))).toMatchObject({
      ok: false,
      reason: "destination_not_allowed",
    });
    expect(
      await tool.revealPairing(target, {
        v: A2A_PAIRING_WIRE_VERSION,
        publicKey: "pk",
        requestId: "req-1",
        shareToken: TOKEN,
        ephemeralPublicKey: "e",
      }),
    ).toMatchObject({ ok: false, reason: "destination_not_allowed" });
    expect(
      await tool.pollPairing(target, {
        v: A2A_PAIRING_WIRE_VERSION,
        publicKey: "pk",
        requestId: "req-1",
        shareToken: TOKEN,
      }),
    ).toMatchObject({ ok: false, reason: "destination_not_allowed" });
    expect(connections).toBe(0);
  });
});
