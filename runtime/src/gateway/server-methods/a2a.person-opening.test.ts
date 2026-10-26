/**
 * The two lines the private-network opening turns on, through the REAL dispatch.
 *
 * WHY THIS FILE EXISTS. `peerTransport` and the `a2a.share.preview` arm are the
 * only places in the running system that produce a TRUE opening from a live
 * caller, and the independent review found that nothing tested either: a
 * mutation replacing `personDrivenConnection(client)` with `true` at either
 * line shipped green through the whole ladder. The transport-level tests build
 * the transport themselves with the flag, and both pairing e2e files paste
 * through a `mode: "ui"` client, so they pass whatever the gateway passes.
 *
 * WHAT IT ASSERTS IS THE SOCKET, not a reason string. A real `node:http` server
 * on loopback counts connections, and the claim is that a person's page reaches
 * it and a `mode: "cli"` connection does not -- which is the difference the
 * opening actually makes, and the one a wording change cannot fake.
 *
 * THE PAIR IS THE TEST. One side alone passes against a gateway that is always
 * open or always shut.
 */

import http from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { A2A_CONNECTIONS_PAGE_LABEL } from "../../a2a/contract.js";
import { startOpenTestHarness, type OpenTestHarness } from "../../a2a/open/open.test-helpers.js";
import { GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import { a2aHandlers } from "./a2a.js";

let harness: OpenTestHarness;
let server: http.Server;
let origin: string;
let connections = 0;

const TOKEN = "t".repeat(43);

beforeAll(async () => {
  server = http.createServer((req, res) => {
    // A share card, so the person's path has something real to bring back.
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ v: 1, displayName: "Rae", picture: false }));
    void req;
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

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(async () => {
  harness = await startOpenTestHarness({ prefix: "a2a-person-opening-" });
  connections = 0;
});

afterEach(() => {
  harness.dispose();
});

async function call(method: string, params: Record<string, unknown>, mode: string) {
  const respond = vi.fn();
  const handler = a2aHandlers[method];
  expect(handler, `${method} has no handler`).toBeTruthy();
  await handler?.({
    params,
    respond,
    client: { connect: { role: "operator", scopes: ["operator.pairing", "operator.admin"], client: { mode } } },
  } as never);
  const [ok, result, error] = respond.mock.calls[0] ?? [];
  // The same extraction the sibling gateway test uses: a refusal carries its
  // reason on `error.details`, not on `error.data`.
  return {
    ok: ok === true,
    result: result as Record<string, unknown> | undefined,
    reason: ok === false ? (error?.details?.reason as string | undefined) : undefined,
    detail: ok === false ? (error?.details?.detail as string | undefined) : undefined,
  };
}

function shareUrl(): string {
  return `${origin}/__a2a__/share/${TOKEN}`;
}

describe("a2a.share.preview and the private-network opening", () => {
  it("reaches a loopback peer for the person at the page", async () => {
    const answer = await call("a2a.share.preview", { url: shareUrl() }, GATEWAY_CLIENT_MODES.UI);
    expect(answer.ok).toBe(true);
    // The card came back, which can only happen through a socket.
    expect((answer.result?.card as { fetched?: boolean } | undefined)?.fetched).toBe(true);
    expect(connections).toBeGreaterThan(0);
  });

  it("does NOT reach it for a connection that is not a person's page", async () => {
    // Same URL, same server, one thing different. A preview still answers --
    // it is deliberately not a refusal, because a link that cannot be
    // previewed is still a link -- but it answers the neutral card, and no
    // socket was opened to find that out.
    const answer = await call("a2a.share.preview", { url: shareUrl() }, GATEWAY_CLIENT_MODES.CLI);
    expect(answer.ok).toBe(true);
    expect((answer.result?.card as { fetched?: boolean } | undefined)?.fetched).toBe(false);
    expect(connections).toBe(0);
  });
});

describe("a2a.pair.request and the private-network opening", () => {
  it("refuses a loopback destination for a connection that is not a person's page", async () => {
    const answer = await call("a2a.pair.request", { url: shareUrl(), label: "peer" }, GATEWAY_CLIENT_MODES.CLI);
    expect(answer.ok).toBe(false);
    expect(answer.reason).toBe("destination_not_allowed");
    // And the operator is told where to go rather than handed a token.
    expect(answer.detail).toContain(`${A2A_CONNECTIONS_PAGE_LABEL} page`);
    expect(connections).toBe(0);
  });

  it("makes the call for the person at the page", async () => {
    // It does not complete a pairing -- the server here answers a card, not a
    // pairing reply -- and that is not what is being asked. What is asked is
    // whether the socket was opened at all, which is the whole of what the
    // flag decides.
    const answer = await call("a2a.pair.request", { url: shareUrl(), label: "peer" }, GATEWAY_CLIENT_MODES.UI);
    expect(answer.reason, "a person's paste must not be refused by the address guard").not.toBe(
      "destination_not_allowed",
    );
    expect(connections).toBeGreaterThan(0);
  });
});
