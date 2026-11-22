/**
 * A harness session's own facts, read fresh from the gateway's registries each time the session opens or a turn
 * starts: its endpoint route and key (`seat-keys/harness-session-registry.ts`, the manager decides it), the paths of
 * its key files (`vault/harness-key-file-registry.ts`), and the tag its processes carry. What differs between two reads
 * is what makes the client reopen the session with the new ones (`HarnessLiveSession`).
 *
 * A session on a paired computer (`remote`) calls its models at this installation's public address, with the same
 * key, and its key files are the paths its stream wrote on that computer (`remote-key-files.ts`).
 */

import { createHash } from "node:crypto";
import { isLoopbackMcpUrl } from "../../agents/harness-permissions/index.js";
import { harnessEndpointSpawn } from "../../agents/harnesses/index.js";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { getPublicBaseUrl } from "../../flowdown/runtime/capabilities.js";
import { PROTOCOL_PROXY_ENDPOINTS } from "../../gateway/protocol-proxy-endpoints.js";
import { readHarnessSessionMcpAccess } from "../../mcp-server/harness-session/credential.js";
import {
  harnessSessionGoesThroughEndpoint,
  readHarnessSessionEndpointAccess,
} from "../../seat-keys/harness-session-registry.js";
import { readHarnessKeyFileEnvironment } from "../../vault/harness-key-file-registry.js";
import type { AcpRuntimeMcpServer } from "../runtime/types.js";
import type { HarnessSessionFacts } from "./delivery.js";
import { harnessSessionSecrets } from "./session-secrets.js";

/**
 * The variable every process of a session carries, with a tag of its key, so the session's own processes can be found
 * under an adapter that serves many (`session-processes.ts`). Not a secret.
 */
export const HARNESS_SESSION_TAG_ENV = "PLAYER_ONE_HARNESS_SESSION";

/** The variables of a harness session's key files, which carry a path and nothing else. */
const KEY_FILE_ENV = /^P1_KEY_FILE_[A-Z0-9_]+$/u;

/** A short tag of a session key, the same for every read. */
export function harnessSessionTag(sessionKey: string): string {
  return createHash("sha256").update(sessionKey).digest("hex").slice(0, 24);
}

/** Every endpoint surface at this installation's public address, or none when it has no public address. */
export function publicHarnessEndpoints(base: string | null = getPublicBaseUrl()): Record<string, string> | undefined {
  return base
    ? Object.fromEntries(PROTOCOL_PROXY_ENDPOINTS.map((endpoint) => [endpoint.id, `${base}${endpoint.basePath}`]))
    : undefined;
}

export type HarnessSessionRead = {
  facts: HarnessSessionFacts;
  /** The session calls its models through Arc's endpoint, whether or not it holds a key now. */
  routed: boolean;
  /** Writes the harness's own settings for the endpoint, before its process starts (Codex's home, OpenCode's config). */
  installEndpointSettings?: () => Promise<void>;
};

export function readHarnessSessionFacts(params: {
  sessionKey: string;
  definition: HarnessDefinition;
  cwd: string;
  additionalDirectories: readonly string[];
  systemPrompt?: string;
  readOnly: boolean;
  mcpServers: readonly AcpRuntimeMcpServer[];
  /** A session on a paired computer: the public endpoints it calls, and its key files' paths there. */
  remote?: { endpoints: Record<string, string> | undefined; keyFiles: Record<string, string> };
}): HarnessSessionRead {
  const access = readHarnessSessionEndpointAccess(params.sessionKey);
  // A harness that reads Arc's MCP from Arc's settings home has it named there: on this installation, with a credential
  // whose address is this machine's loopback, the only place `/mcp` takes one from.
  const mcpUrl =
    params.definition.mcp.arcMcp === "settings-home" && !params.remote
      ? readHarnessSessionMcpAccess(params.sessionKey)?.url
      : undefined;
  const arcMcpUrl = mcpUrl && isLoopbackMcpUrl(mcpUrl) ? mcpUrl : undefined;
  const endpoint = harnessEndpointSpawn(
    params.definition.id,
    // On a computer every surface is at the public address, or there is none to call (no address: no endpoint).
    access && params.remote ? { ...access, endpoints: params.remote.endpoints ?? {} } : access,
    arcMcpUrl,
  );
  const keyFiles = Object.entries(params.remote?.keyFiles ?? readHarnessKeyFileEnvironment(params.sessionKey)).filter(
    ([name]) => KEY_FILE_ENV.test(name),
  );
  const env: Record<string, string> = {
    ...endpoint?.environment,
    ...Object.fromEntries(keyFiles),
    [HARNESS_SESSION_TAG_ENV]: harnessSessionTag(params.sessionKey),
  };
  return {
    facts: {
      cwd: params.cwd,
      additionalDirectories: params.additionalDirectories,
      ...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
      readOnly: params.readOnly,
      env,
      mcpServers: params.mcpServers,
    },
    routed: endpoint !== undefined || harnessSessionGoesThroughEndpoint(params.sessionKey),
    ...(endpoint?.install ? { installEndpointSettings: endpoint.install } : {}),
  };
}

/**
 * `text` with the session's own secrets taken out, its MCP credential, its endpoint key and the secrets it holds
 * (`session-secrets.ts`: its adapter's server password, its own sign-in token): for an adapter's answer
 * to an open, which may quote what it was sent (a schema error naming a header's value), before it reaches a log, the
 * person or the transcript. Every other credential shape is the log redactor's.
 */
export function withoutHarnessSessionSecrets(sessionKey: string, text: string): string {
  const secrets = [
    readHarnessSessionMcpAccess(sessionKey)?.token,
    readHarnessSessionEndpointAccess(sessionKey)?.token,
    ...harnessSessionSecrets(sessionKey),
  ].filter((secret): secret is string => typeof secret === "string" && secret.length >= 8);
  return secrets.reduce((out, secret) => out.split(secret).join("[redacted]"), text);
}
