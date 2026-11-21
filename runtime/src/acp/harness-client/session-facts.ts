/**
 * A harness session's own facts, read fresh from the gateway's registries each time the session opens or a turn
 * starts: its endpoint route and key (`seat-keys/harness-session-registry.ts`, the manager decides it), the paths of
 * its key files (`vault/harness-key-file-registry.ts`), and the tag its processes carry. What differs between two reads
 * is what makes the client reopen the session with the new ones (`HarnessLiveSession`).
 */

import { createHash } from "node:crypto";
import { harnessEndpointSpawn } from "../../agents/harnesses/index.js";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import {
  harnessSessionGoesThroughEndpoint,
  readHarnessSessionEndpointAccess,
} from "../../seat-keys/harness-session-registry.js";
import { readHarnessKeyFileEnvironment } from "../../vault/harness-key-file-registry.js";
import type { AcpRuntimeMcpServer } from "../runtime/types.js";
import type { HarnessSessionFacts } from "./delivery.js";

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
}): HarnessSessionRead {
  const endpoint = harnessEndpointSpawn(params.definition.id, readHarnessSessionEndpointAccess(params.sessionKey));
  const keyFiles = Object.entries(readHarnessKeyFileEnvironment(params.sessionKey)).filter(([name]) =>
    KEY_FILE_ENV.test(name),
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
