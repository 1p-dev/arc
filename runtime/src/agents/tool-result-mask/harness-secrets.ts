/**
 * The exact values masked out of what a harness session writes into a chat (`harness-text.ts`): every stored secret
 * the tool-result mask knows (`secrets.ts`: the Vault's maskable values and the gateway's credential environment), and
 * the session's own credentials, which its processes hold and a shell of its can print: its Player One MCP credential
 * (`eh_`), its endpoint key, and its adapter's loopback server password.
 */

import { harnessSessionSecrets } from "../../acp/harness-client/session-secrets.js";
import { readHarnessSessionMcpAccess } from "../../mcp-server/harness-session/credential.js";
import { readHarnessSessionEndpointAccess } from "../../seat-keys/harness-session-registry.js";
import { scrubHarnessText } from "./harness-text.js";
import { maskableSecrets } from "./secrets.js";

export type HarnessSecretValuesDeps = {
  stored: () => Promise<readonly { value: string }[]>;
  own: (sessionKey: string) => Array<string | undefined>;
};

const DEFAULT_DEPS: HarnessSecretValuesDeps = {
  stored: () => maskableSecrets(),
  own: (sessionKey) => [
    readHarnessSessionMcpAccess(sessionKey)?.token,
    readHarnessSessionEndpointAccess(sessionKey)?.token,
    ...harnessSessionSecrets(sessionKey),
  ],
};

export async function harnessSecretValues(
  sessionKey: string,
  deps: Partial<HarnessSecretValuesDeps> = {},
): Promise<string[]> {
  const stored = await (deps.stored ?? DEFAULT_DEPS.stored)().catch(() => []);
  const own = (deps.own ?? DEFAULT_DEPS.own)(sessionKey).filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  return [...stored.map((secret) => secret.value), ...own];
}

/**
 * `text` masked of every stored secret and `sessionKey`'s own credentials, exact values first and then shapes
 * (`harness-text.ts`): the one call a route makes for a string a harness wrote that leaves its session.
 */
export async function scrubHarnessTextFor(
  sessionKey: string,
  text: string,
  read: (sessionKey: string) => Promise<readonly string[]> = harnessSecretValues,
): Promise<string> {
  return scrubHarnessText(text, await read(sessionKey));
}

/**
 * The prose a harness sends another session through its MCP (a `teammate` message, a report to its starter, a journal
 * note), masked as its reply is: its model has seen what its files held and can quote it (security re-read of lane J,
 * G3). Only the named string fields are touched.
 */
export async function scrubHarnessArgsFor(
  sessionKey: string,
  args: Record<string, unknown>,
  fields: readonly string[],
  read: (sessionKey: string) => Promise<readonly string[]> = harnessSecretValues,
): Promise<Record<string, unknown>> {
  if (!fields.some((field) => typeof args[field] === "string")) {
    return args;
  }
  const values = await read(sessionKey);
  const out: Record<string, unknown> = { ...args };
  for (const field of fields) {
    const value = out[field];
    if (typeof value === "string") {
      out[field] = scrubHarnessText(value, values);
    }
  }
  return out;
}
