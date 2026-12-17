/**
 * `GET /api/push/gateway-key`: the gateway's Ed25519 public key, for the
 * platform's push relay.
 *
 * Every relayed phone notification is signed with the gateway's device key and
 * names the key by its device id (`x-openclaw-gateway-device-id`, the hex
 * SHA-256 of the raw key, `infra/device-identity.ts`). The relay reads the key
 * here, at an origin the platform knows this instance by, and takes it only
 * when it hashes to that id, rather than trust the first key a sender shows
 * (the platform repo decision D-7f83c16205ea). The answer is
 * `{ "publicKey": "<raw 32 bytes, base64url>" }`.
 *
 * Unauthenticated, as a public key is: it says nothing a signed send does not,
 * and the relay holds no credential of this instance's. Under `/api/` because
 * that is the prefix an instance's edge routes to the runtime. Never cached by
 * a proxy, so a key that changed is read as it is now.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  type DeviceIdentity,
} from "../infra/device-identity.js";
import { sendJson, sendMethodNotAllowed } from "./http-common.js";

export const PUSH_GATEWAY_KEY_HTTP_PATH = "/api/push/gateway-key";

export type PushGatewayKeyHttpDeps = {
  identity: () => Pick<DeviceIdentity, "publicKeyPem">;
};

const defaultDeps: PushGatewayKeyHttpDeps = { identity: () => loadOrCreateDeviceIdentity() };

/** True when the request was this route's, answered or refused. */
export function handlePushGatewayKeyHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: PushGatewayKeyHttpDeps = defaultDeps,
): boolean {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  if (pathname !== PUSH_GATEWAY_KEY_HTTP_PATH) {
    return false;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendMethodNotAllowed(res, "GET, HEAD");
    return true;
  }
  res.setHeader("Cache-Control", "no-store");
  sendJson(res, 200, { publicKey: publicKeyRawBase64UrlFromPem(deps.identity().publicKeyPem) });
  return true;
}
