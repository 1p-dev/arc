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
import { type HarnessEndpointSpawn, harnessEndpointSpawn } from "../../agents/harnesses/index.js";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { getPublicBaseUrl } from "../../flowdown/runtime/capabilities.js";
import { PROTOCOL_PROXY_ENDPOINTS } from "../../gateway/protocol-proxy-endpoints.js";
import { readHarnessSessionMcpAccess } from "../../mcp-server/harness-session/credential.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import {
  harnessSessionGoesThroughEndpoint,
  readHarnessSessionEndpointAccess,
} from "../../seat-keys/harness-session-registry.js";
import { readHarnessKeyFileEnvironment } from "../../vault/harness-key-file-registry.js";
import type { AcpRuntimeMcpServer } from "../runtime/types.js";
import { configEnvExceedsLimit, type HarnessSessionFacts } from "./delivery.js";
import { POSIX_PATHS } from "./place/posix.js";
import type { PlacePaths } from "./place/types.js";
import { harnessSessionSecrets } from "./session-secrets.js";

/**
 * The variable every process of a session carries, with a tag of its key, so the session's own processes can be found
 * under an adapter that serves many (`session-processes.ts`). Not a secret.
 */
export const HARNESS_SESSION_TAG_ENV = "PLAYER_ONE_HARNESS_SESSION";

/** The variables of a harness session's key files, which carry a path and nothing else. */
const KEY_FILE_ENV = /^P1_KEY_FILE_[A-Z0-9_]+$/u;

export { REMOTE_ENDPOINT_FOLDER } from "./place/folders.js";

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

/**
 * The variables that turn a harness's reports to its maker off, and its maker's connectors, for a session that has
 * them off: its definition's own switches (`HarnessDefinition.reporting.off.env`, `.connectors.off.env`). Nothing for
 * one that keeps them on, as its maker ships it.
 */
export function harnessOptOutEnv(
  definition: Pick<HarnessDefinition, "reporting" | "connectors">,
  settings: { reporting: boolean; connectors: boolean },
): Record<string, string> {
  const reporting = !settings.reporting && "off" in definition.reporting ? definition.reporting.off.env : undefined;
  const connectors = !settings.connectors ? definition.connectors?.off.env : undefined;
  return { ...reporting, ...connectors };
}

/**
 * The arguments that turn a harness's reports to its maker off (`HarnessDefinition.reporting.off.args`), for a
 * harness Arc starts a process of per session; none for a session that reports.
 */
export function harnessOptOutArgs(definition: Pick<HarnessDefinition, "reporting">, reporting: boolean): string[] {
  return !reporting && "off" in definition.reporting ? [...(definition.reporting.off.args ?? [])] : [];
}

export type HarnessSessionRead = {
  facts: HarnessSessionFacts;
  /** The session calls its models through Arc's endpoint, whether or not it holds a key now. */
  routed: boolean;
  /** It holds its endpoint key now, and its harness is pointed at the endpoint with it. */
  keyed: boolean;
  /**
   * The harness's own settings for the endpoint, written into its settings home before its process starts (Codex's
   * home, Kimi Code's), on whichever machine it runs: the caller writes them there.
   */
  endpointSettings?: NonNullable<HarnessEndpointSpawn["settings"]>;
};

export function readHarnessSessionFacts(params: {
  sessionKey: string;
  definition: HarnessDefinition;
  cwd: string;
  additionalDirectories: readonly string[];
  systemPrompt?: string;
  readOnly: boolean;
  mcpServers: readonly AcpRuntimeMcpServer[];
  /**
   * A session on a paired computer: the public endpoints it calls, its key files' paths there, and the folder there
   * that holds Arc's folders for harnesses (`remote-folder.ts`), its settings homes among them.
   */
  remote?: {
    endpoints: Record<string, string> | undefined;
    keyFiles: Record<string, string>;
    harnessesRoot: string;
    /** The computer's paths (its place's); a POSIX computer's when left out. */
    paths?: PlacePaths;
  };
  /**
   * Whether the session reports to the harness's maker and loads its maker's connectors, as it starts
   * (`gateway/harness-pool/reporting.ts`). Off, the harness's opt-outs from its definition are set here, on any
   * machine, and its endpoint settings turn its reports off (Codex's config, Gemini CLI's settings).
   */
  reporting: { reporting: boolean; connectors: boolean };
}): HarnessSessionRead {
  const access = readHarnessSessionEndpointAccess(params.sessionKey);
  const sessionTag = harnessSessionTag(params.sessionKey);
  const configOverrides =
    params.definition.systemPrompt.via === "config" &&
    params.systemPrompt &&
    configEnvExceedsLimit(params.definition.systemPrompt.key, params.systemPrompt)
      ? { [params.definition.systemPrompt.key]: params.systemPrompt }
      : undefined;
  const remotePaths = params.remote?.paths;
  const endpoint = harnessEndpointSpawn(
    params.definition.id,
    // On a computer every surface is at the public address, or there is none to call (no address: no endpoint).
    access && params.remote ? { ...access, endpoints: params.remote.endpoints ?? {} } : access,
    // And its settings home is Arc's folder for it there.
    params.remote
      ? (remotePaths ?? POSIX_PATHS).endpointHome(params.definition.id, params.remote.harnessesRoot)
      : undefined,
    resolveAgentIdFromSessionKey(params.sessionKey),
    params.reporting.reporting,
    {
      tag: sessionTag,
      ...(configOverrides ? { configOverrides } : {}),
      ...(remotePaths ? { joinPath: (...parts) => remotePaths.join(...parts) } : {}),
    },
  );
  const keyFiles = Object.entries(params.remote?.keyFiles ?? readHarnessKeyFileEnvironment(params.sessionKey)).filter(
    ([name]) => KEY_FILE_ENV.test(name),
  );
  const env: Record<string, string> = {
    ...harnessOptOutEnv(params.definition, params.reporting),
    ...endpoint?.environment,
    ...Object.fromEntries(keyFiles),
    [HARNESS_SESSION_TAG_ENV]: sessionTag,
  };
  return {
    facts: {
      cwd: params.cwd,
      additionalDirectories: params.additionalDirectories,
      ...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
      readOnly: params.readOnly,
      env,
      mcpServers: params.mcpServers,
      ...(endpoint?.sessionSettings ? { settings: endpoint.sessionSettings } : {}),
    },
    routed: endpoint !== undefined || harnessSessionGoesThroughEndpoint(params.sessionKey),
    keyed: endpoint !== undefined,
    ...(endpoint?.settings ? { endpointSettings: endpoint.settings } : {}),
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
