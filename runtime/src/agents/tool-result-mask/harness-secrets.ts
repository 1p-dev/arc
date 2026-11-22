/**
 * The exact values masked out of what a harness session writes into a chat (`harness-text.ts`): every stored secret
 * the tool-result mask knows (`secrets.ts`: the Vault's maskable values and the gateway's credential environment), and
 * the session's own credentials, which its processes hold and a shell of its can print: its Player One MCP credential
 * (`eh_`), its endpoint key, and its adapter's loopback server password.
 */

import { harnessSessionSecrets } from "../../acp/harness-client/session-secrets.js";
import { readHarnessSessionMcpAccess } from "../../mcp-server/harness-session/credential.js";
import { readHarnessSessionEndpointAccess } from "../../seat-keys/harness-session-registry.js";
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
