/**
 * A real socket in front of the two share routes, in one process: this
 * process is the owner (or the member), the test's own keys are the strangers
 * and members that sign. The A2A test environment holds the state dir and
 * 1p.db; the public URL is the socket's, so a signature covers the same
 * authority the route reconstructs.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createA2aTestEnvironment,
  createA2aTestKeys,
  type A2aTestEnvironment,
  type A2aTestKeys,
} from "../../a2a/a2a.test-helpers.js";
import { resetA2aPeerRateLimitsForTests } from "../../a2a/http/peer-rate-limit.js";
import { signA2aRequest } from "../../a2a/request-auth.js";
import { shareJoinHttpHandler } from "./join-route.js";
import { shareMemberHttpHandler } from "./member-route.js";

export type ShareRouteReply = { status: number; headers: Record<string, string>; body: string; ms: number };

export type ShareRouteHarness = {
  env: A2aTestEnvironment;
  origin: string;
  get: (path: string) => Promise<ShareRouteReply>;
  post: (params: {
    path: string;
    body: string;
    signer?: A2aTestKeys | null;
    keyId?: string;
    nonce?: string;
    method?: string;
  }) => Promise<ShareRouteReply>;
  newKeys: () => A2aTestKeys;
  dispose: () => Promise<void>;
};

export async function startShareRouteHarness(): Promise<ShareRouteHarness> {
  const env = createA2aTestEnvironment("share-route-");
  resetA2aPeerRateLimitsForTests();
  const previousPublicUrl = process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  const server: Server = createServer((req, res) => {
    void (async () => {
      const handled = (await shareJoinHttpHandler(req, res)) || (await shareMemberHttpHandler(req, res));
      if (!handled && !res.headersSent) {
        res.writeHead(404);
        res.end();
      }
    })().catch(() => {
      // A handler that throws answers 500, as the gateway's plugin route does
      // ("plugin http route failed"), so a test sees the live symptom at once
      // instead of a request that never ends.
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = origin;

  const read = async (response: Response, startedAt: number): Promise<ShareRouteReply> => ({
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: await response.text(),
    ms: performance.now() - startedAt,
  });

  return {
    env,
    origin,
    get: async (path) => {
      const startedAt = performance.now();
      return await read(await fetch(`${origin}${path}`), startedAt);
    },
    post: async ({ path, body, signer, keyId, nonce, method }) => {
      const url = `${origin}${path}`;
      const base = { "content-type": "application/json" };
      const headers = signer
        ? await signA2aRequest({
            method: method ?? "POST",
            url,
            body,
            keyId: keyId ?? signer.keyId,
            privateKeyPem: signer.privateKeyPem,
            headers: base,
            ...(nonce ? { nonce } : {}),
          })
        : base;
      const startedAt = performance.now();
      return await read(await fetch(url, { method: method ?? "POST", headers, body }), startedAt);
    },
    newKeys: createA2aTestKeys,
    dispose: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      resetA2aPeerRateLimitsForTests();
      if (previousPublicUrl === undefined) {
        delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
      } else {
        process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = previousPublicUrl;
      }
      env.dispose();
    },
  };
}
