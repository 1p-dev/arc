/**
 * The instance's public address, when it lives in the config rather than in
 * the environment: `gateway.publicUrl`.
 *
 * The environment names (`PLAYER_ONE_GATEWAY_PUBLIC_URL`, `PLAYER_ONE_PUBLIC_URL`)
 * still win wherever a reader already looked at them. The config entry is
 * what a reader falls back to when none is set, so an instance can be given
 * its address after it has started: a warm gateway from the platform's pool
 * boots with no address, and the platform writes this entry when it hands the
 * gateway to its owner (`public-url-http.ts`). A `gateway.*` change restarts
 * the gateway in-process, so every reader that took the address at start-up
 * takes it again.
 *
 * The value is checked when it is read as well as when it is written: a
 * hand-edited entry that is not a usable origin reads as no address, never as
 * a broken one, so it cannot stop a boot.
 */

import { loadConfig, type PlayerOneConfig } from "../config/config.js";

/** Where the address is kept in `1p.json`. */
export const PUBLIC_URL_CONFIG_PATH = "gateway.publicUrl";

/**
 * Every environment name that says where this instance is reached from
 * outside, in the order the runtime looks. This module owns the list: the
 * sign-in service reads all of it, and a second list would be a second answer.
 */
export const PUBLIC_GATEWAY_URL_ENV_NAMES = [
  "PLAYER_ONE_GATEWAY_PUBLIC_URL",
  "PLAYER_ONE_GATEWAY_LISTEN_URL",
  "PLAYER_ONE_PUBLIC_URL",
] as const;

/**
 * The environment names that set an address a browser or a peer can be sent
 * to, and take precedence over the config entry: the list above minus the
 * listen URL. That one is where the process binds, which behind an ingress is
 * no address anybody can use and on a default install is
 * `http://0.0.0.0:18789`. The sign-in callback (`resolvePublicOriginForSignIn`)
 * and the A2A expected origin (`resolveA2aExpectedOrigin`) read this list, so
 * a stray default never counts as configured.
 */
export const PUBLIC_URL_ENV_NAMES = PUBLIC_GATEWAY_URL_ENV_NAMES.filter(
  (name: string) => name !== "PLAYER_ONE_GATEWAY_LISTEN_URL",
);

const MAX_PUBLIC_URL_LENGTH = 2048;

/** Hosts a process binds to and no browser or peer can dial, as `URL.hostname` spells them. */
const UNROUTABLE_BIND_HOSTS = new Set(["0.0.0.0", "[::]"]);

export type PublicUrlParse = { ok: true; url: string } | { ok: false; reason: string };

/**
 * An address the instance can be reached at, as an origin with no trailing
 * slash: http(s), no credentials, no path, query or fragment, and not a bind
 * address. Loopback is allowed, a developer's machine is one.
 */
export function parsePublicUrl(value: unknown): PublicUrlParse {
  if (typeof value !== "string") {
    return { ok: false, reason: "the public URL must be a string" };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: false, reason: "the public URL is empty" };
  }
  if (trimmed.length > MAX_PUBLIC_URL_LENGTH) {
    return { ok: false, reason: `the public URL is longer than ${MAX_PUBLIC_URL_LENGTH} characters` };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "the public URL is not a URL" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, reason: "the public URL must be http or https" };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "the public URL must not carry credentials" };
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    return { ok: false, reason: "the public URL must be an origin, with no path, query or fragment" };
  }
  if (UNROUTABLE_BIND_HOSTS.has(url.hostname)) {
    return { ok: false, reason: `${url.hostname} is a bind address, not one anybody can reach` };
  }
  return { ok: true, url: url.origin };
}

/** `gateway.publicUrl` as a usable origin, or undefined when it is unset, unusable or the config cannot be read. */
export function readConfiguredPublicUrl(read: () => PlayerOneConfig = loadConfig): string | undefined {
  let raw: unknown;
  try {
    raw = read().gateway?.publicUrl;
  } catch {
    return undefined;
  }
  if (raw === undefined) {
    return undefined;
  }
  const parsed = parsePublicUrl(raw);
  return parsed.ok ? parsed.url : undefined;
}

/** The first environment name that sets an address, or undefined when the environment sets none. */
export function readEnvironmentPublicUrlName(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return PUBLIC_URL_ENV_NAMES.find((name) => Boolean(env[name]?.trim()));
}

/**
 * The origin this instance says it is reached at: the first environment name
 * that holds a usable origin, else the config entry. For a check that must
 * recognise the instance's own address whichever place gave it, such as the
 * browser origin check.
 */
export function resolvePublicOrigin(
  env: NodeJS.ProcessEnv = process.env,
  read: () => PlayerOneConfig = loadConfig,
): string | undefined {
  for (const name of PUBLIC_URL_ENV_NAMES) {
    const value = env[name]?.trim();
    if (!value) {
      continue;
    }
    // An environment value may carry a path (a base URL) or a WebSocket
    // scheme (container-bootstrap reads both); its http origin is what a
    // browser sends.
    let origin: string;
    try {
      const url = new URL(value);
      const scheme = url.protocol === "wss:" ? "https:" : url.protocol === "ws:" ? "http:" : url.protocol;
      origin = `${scheme}//${url.host}`;
    } catch {
      continue;
    }
    const parsed = parsePublicUrl(origin);
    if (parsed.ok) {
      return parsed.url;
    }
  }
  return readConfiguredPublicUrl(read);
}
