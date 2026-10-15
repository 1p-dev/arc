/**
 * A2A's installer builds the ONE component of the process and shares it.
 *
 * A registered consumer is bound to the very component A2A's adapter holds,
 * with this instance's A2A identity as its own; a request carrying the
 * consumer's authentication reaches the consumer; everything else on the route
 * is still A2A's, down to the 401 a stranger gets. A2A's own tests
 * (`a2a/files/*.test.ts`) run untouched beside this file and prove the rest.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import {
  getA2aInstanceTransfer,
  installA2aInstanceTransfer,
  resetA2aInstanceTransferForTests,
} from "../a2a/files/instance-transfer-adapter.js";
import { getSelfA2aPeer } from "../a2a/store/peers.js";
import { MOVE_AUTH_HEADER } from "../canon/wire-headers.js";
import { dispatchInstanceTransfer } from "../instance-transfer/index.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import {
  registerInstanceTransferConsumer,
  resetInstanceTransferConsumersForTests,
  sharedInstanceTransfer,
  type SharedInstanceTransfer,
} from "./consumers.js";

const MOVE_HEADER = MOVE_AUTH_HEADER;

let env: A2aTestEnvironment;
let route: Server;
let routeOrigin: string;
let previousPublicUrl: string | undefined;

beforeEach(async () => {
  env = createA2aTestEnvironment("transfer-host-");
  getPlayerOneDb();
  route = createServer((req, res) => {
    void dispatchInstanceTransfer(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((resolve) => route.listen(0, "127.0.0.1", resolve));
  routeOrigin = `http://127.0.0.1:${(route.address() as AddressInfo).port}`;
  previousPublicUrl = process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = routeOrigin;
});

afterEach(async () => {
  await resetA2aInstanceTransferForTests();
  resetInstanceTransferConsumersForTests();
  await new Promise<void>((resolve) => route.close(() => resolve()));
  if (previousPublicUrl === undefined) {
    delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  } else {
    process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = previousPublicUrl;
  }
  env.dispose();
});

function consumer(bind: (shared: SharedInstanceTransfer) => void) {
  const verifyRequest = vi.fn(async () => ({ ok: true as const, peerId: "code:0123" }));
  const mayServe = vi.fn(async () => false);
  registerInstanceTransferConsumer({
    id: "test-move",
    purposeKind: "test-move",
    peerIdPrefixes: ["code:", "move:"],
    handlePrefix: "test-move:",
    claimsRequest: (req) => typeof req.headers[MOVE_HEADER] === "string",
    ports: {
      verifyRequest,
      mayServe,
      signedFetch: async () => new Response(null, { status: 503 }),
      openSource: async () => ({ ok: false, reason: "content_missing" }),
      admitStorage: async () => ({ ok: false, reason: "storage_refused" }),
      publish: async () => ({ ok: false, reason: "destination_unavailable" }),
      onEvent: () => {},
    },
    bind,
  });
  return { verifyRequest, mayServe };
}

describe("the shared installer", () => {
  it("binds a registered consumer to A2A's component under this instance's identity", async () => {
    const bind = vi.fn();
    consumer(bind);
    expect(sharedInstanceTransfer()).toBeNull();

    installA2aInstanceTransfer();
    const adapter = await getA2aInstanceTransfer();
    if (!adapter) {
      throw new Error("the adapter did not boot");
    }
    adapter.stop();

    expect(bind).toHaveBeenCalledTimes(1);
    const shared = bind.mock.calls[0]?.[0] as SharedInstanceTransfer;
    expect(shared.component).toBe(adapter.component);
    expect(shared.localPeerId).toBe(getSelfA2aPeer()?.peerId);
    expect(sharedInstanceTransfer()?.component).toBe(adapter.component);

    // An in-process restart re-installs nothing and binds nothing twice.
    installA2aInstanceTransfer();
    expect(await getA2aInstanceTransfer()).toBe(adapter);
    expect(bind).toHaveBeenCalledTimes(1);
  });

  it("sends a request carrying the consumer's authentication to the consumer, and every other one to A2A", async () => {
    const { verifyRequest, mayServe } = consumer(() => {});
    const adapter = await getA2aInstanceTransfer();
    adapter?.stop();
    const manifest = `${routeOrigin}/__files__/xfer_${"1".repeat(64)}/manifest`;

    // A stranger with no signature at all: A2A's own refusal, exactly as before.
    expect((await fetch(manifest)).status).toBe(401);
    expect(verifyRequest).not.toHaveBeenCalled();

    // The consumer's header: its verifier answers, and the set nobody offered is unknown.
    const moved = await fetch(manifest, { headers: { [MOVE_HEADER]: "v=1" } });
    expect(moved.status).toBe(403);
    expect(await moved.json()).toEqual({ error: "unknown_set" });
    expect(verifyRequest).toHaveBeenCalledTimes(1);
    expect(mayServe).not.toHaveBeenCalled();
  });

  it("forgets the shared component when A2A's installer is reset", async () => {
    consumer(() => {});
    (await getA2aInstanceTransfer())?.stop();
    expect(sharedInstanceTransfer()).not.toBeNull();
    await resetA2aInstanceTransferForTests();
    expect(sharedInstanceTransfer()).toBeNull();
  });
});
