import { createSubsystemLogger } from "../../logging/subsystem.js";

export const AUTH_STORE_VERSION = 1;
export const AUTH_STORE_ARC_FORMAT = 1;
export const AUTH_PROFILE_FILENAME = "auth-profiles.json";
export const AUTH_PROFILE_SIDECAR_FILENAME = "auth-profiles.arc.json";
export const LEGACY_AUTH_FILENAME = "auth.json";

export const CLAUDE_CLI_PROFILE_ID = "anthropic:claude-cli";
export const CODEX_CLI_PROFILE_ID = "openai-codex:codex-cli";
export const MINIMAX_CLI_PROFILE_ID = "minimax-portal:minimax-cli";

export const AUTH_STORE_LOCK_OPTIONS = {
  retries: {
    retries: 10,
    factor: 2,
    minTimeout: 100,
    maxTimeout: 10_000,
    randomize: true,
  },
} as const;

export const EXTERNAL_CLI_SYNC_TTL_MS = 15 * 60 * 1000;
export const EXTERNAL_CLI_NEAR_EXPIRY_MS = 10 * 60 * 1000;

/**
 * How long an auth-store stage has to take before it is worth an info line
 * under the ingress timing flag. The external CLI sync runs on every credential
 * resolution and does nothing almost every time (its readers are TTL-cached),
 * so a line per run reports only that the store was read again.
 */
export const AUTH_STORE_STAGE_SLOW_MS = 25;

export const log = createSubsystemLogger("agents/auth-profiles");
