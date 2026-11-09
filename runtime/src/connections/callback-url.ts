/**
 * The public OAuth callback every connection adapter registers with its
 * provider: `<this instance's public https URL>/oauth/<adapter>/callback`.
 * `connections/http.ts` serves that path for any registered adapter, so a new
 * adapter needs no route of its own.
 */

import { readConfiguredPublicUrl } from "../gateway/public-url.js";

export function canonicalHttpsUrl(value: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid HTTPS URL`);
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(`${label} must be a valid HTTPS URL`);
  }
  return parsed.toString();
}

export function connectionCallbackPath(adapterId: string): string {
  return `/oauth/${adapterId}/callback`;
}

export function resolveConnectionCallbackUrl(adapterId: string, env: NodeJS.ProcessEnv = process.env): string {
  const raw =
    env.PLAYER_ONE_GATEWAY_PUBLIC_URL?.trim() ||
    env.PLAYER_ONE_PUBLIC_URL?.trim() ||
    readConfiguredPublicUrl() ||
    env.PLAYER_ONE_GATEWAY_LISTEN_URL?.trim();
  if (!raw) {
    throw new Error("This Player One instance has no public gateway URL configured for OAuth callbacks");
  }
  const base = canonicalHttpsUrl(raw.replace(/\/+$/u, ""), "public gateway URL");
  return new URL(connectionCallbackPath(adapterId), base).toString();
}
