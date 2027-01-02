import HOST_ENV_SECURITY_POLICY_JSON from "./host-env-security-policy.json" with { type: "json" };
import { PROXY_ENV_KEYS } from "./net/proxy-env.js";
import { markPlayerOneExecEnv } from "./player-one-exec-env.js";

const PORTABLE_ENV_VAR_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WINDOWS_COMPAT_OVERRIDE_ENV_VAR_KEY = /^[A-Za-z_][A-Za-z0-9_()]*$/;

type HostEnvSecurityPolicy = {
  blockedKeys: string[];
  blockedOverrideKeys?: string[];
  blockedOverridePrefixes?: string[];
  blockedPrefixes: string[];
};

const HOST_ENV_SECURITY_POLICY = HOST_ENV_SECURITY_POLICY_JSON as HostEnvSecurityPolicy;

export const HOST_DANGEROUS_ENV_KEY_VALUES: readonly string[] = Object.freeze(
  HOST_ENV_SECURITY_POLICY.blockedKeys.map((key) => key.toUpperCase()),
);
export const HOST_DANGEROUS_ENV_PREFIXES: readonly string[] = Object.freeze(
  HOST_ENV_SECURITY_POLICY.blockedPrefixes.map((prefix) => prefix.toUpperCase()),
);
export const HOST_DANGEROUS_OVERRIDE_ENV_KEY_VALUES: readonly string[] = Object.freeze(
  (HOST_ENV_SECURITY_POLICY.blockedOverrideKeys ?? []).map((key) => key.toUpperCase()),
);
export const HOST_DANGEROUS_OVERRIDE_ENV_PREFIXES: readonly string[] = Object.freeze(
  (HOST_ENV_SECURITY_POLICY.blockedOverridePrefixes ?? []).map((prefix) => prefix.toUpperCase()),
);
export const HOST_SHELL_WRAPPER_ALLOWED_OVERRIDE_ENV_KEY_VALUES: readonly string[] = Object.freeze([
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "COLORTERM",
  "NO_COLOR",
  "FORCE_COLOR",
]);
export const HOST_DANGEROUS_ENV_KEYS = new Set<string>(HOST_DANGEROUS_ENV_KEY_VALUES);
export const HOST_DANGEROUS_OVERRIDE_ENV_KEYS = new Set<string>(HOST_DANGEROUS_OVERRIDE_ENV_KEY_VALUES);
export const HOST_SHELL_WRAPPER_ALLOWED_OVERRIDE_ENV_KEYS = new Set<string>(
  HOST_SHELL_WRAPPER_ALLOWED_OVERRIDE_ENV_KEY_VALUES,
);

export type HostExecEnvSanitizationResult = {
  env: Record<string, string>;
  rejectedOverrideBlockedKeys: string[];
  rejectedOverrideInvalidKeys: string[];
};

export type HostExecEnvOverrideDiagnostics = {
  rejectedOverrideBlockedKeys: string[];
  rejectedOverrideInvalidKeys: string[];
};

export function normalizeEnvVarKey(rawKey: string, options?: { portable?: boolean }): string | null {
  const key = rawKey.trim();
  if (!key) {
    return null;
  }
  if (options?.portable && !PORTABLE_ENV_VAR_KEY.test(key)) {
    return null;
  }
  return key;
}

function normalizeHostOverrideEnvVarKey(rawKey: string): string | null {
  const key = normalizeEnvVarKey(rawKey);
  if (!key) {
    return null;
  }
  if (PORTABLE_ENV_VAR_KEY.test(key) || WINDOWS_COMPAT_OVERRIDE_ENV_VAR_KEY.test(key)) {
    return key;
  }
  return null;
}

/**
 * Names that decide where the gateway's own outbound requests go, or whom they
 * trust: certificate checking and extra CAs (Node's own, and the CA-bundle and
 * cert-dir names OpenSSL, curl and the Python requests library read, which
 * programs the gateway runs such as uv honour), the proxy variables undici and
 * child processes read (net/proxy-env.ts owns those), the hosts pi's Kimi Code
 * module sends an OAuth refresh token to, and `PLAYER_ONE_EXTRA_PROXY_HOSTS`
 * (which extends the approved HTTPS host allowlist for Player One provider and
 * trial client keys). Node reads
 * NODE_TLS_REJECT_UNAUTHORIZED from process.env on every new connection, and a
 * proxy dispatcher installed from process.env is process-wide and outlives the
 * run that set it, so neither a config write (config/config-env-vars.ts) nor a
 * skill's env (agents/skills/env-overrides.ts), which both reach the gateway's
 * own process.env, may set them: only the host's environment does (#14
 * security review). Not part of the exec policy above: a command an agent runs
 * may still be given a proxy, which reaches only that child process.
 */
const OUTBOUND_TRUST_ENV_KEYS: ReadonlySet<string> = new Set([
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "NO_PROXY",
  ...PROXY_ENV_KEYS.map((key) => key.toUpperCase()),
  "KIMI_CODE_OAUTH_HOST",
  "KIMI_OAUTH_HOST",
  "PLAYER_ONE_EXTRA_PROXY_HOSTS",
  // Signed updates, model catalogue overrides, hosted-platform identity, and deploy
  // kind: host environment only so neither a config env block nor a skill can
  // redirect feeds, spoof hosted/compose deployment mode, or override refreshes.
  "PLAYER_ONE_UPDATES_URL",
  "PLAYER_ONE_MODEL_CATALOGUE_URL",
  "PLAYER_ONE_MODEL_CATALOGUE_REFRESH",
  "PLAYER_ONE_ADMIN_API_URL",
  "PLAYER_ONE_ADMIN_INSTANCE_TOKEN",
  "SIDECAR__ADMINAPIURL",
  "SIDECAR__INSTANCETOKEN",
  "PLAYER_ONE_DEPLOY",
]);

/**
 * The phone-notification settings and Player One Voice proxy settings: a relay's
 * address (`PLAYER_ONE_APNS_RELAY_BASE_URL`, `PLAYER_ONE_FCM_RELAY_BASE_URL`)
 * receives every notification and the relay's credential with it, a provider key
 * (`PLAYER_ONE_APNS_*`, `PLAYER_ONE_FCM_SERVICE_ACCOUNT_*`) decides who sends
 * them, and `PLAYER_ONE_VOICE_BASE_URL` receives the instance's own
 * `models`-audience token and voice audio. The host's alone, as push's twins
 * under `gateway.push` are the operator's (`push/config-write-guard.ts`).
 */
const PLATFORM_DELIVERY_ENV_PREFIXES = [
  "PLAYER_ONE_APNS_",
  "PLAYER_ONE_FCM_",
  "PLAYER_ONE_PUSH_",
  "PLAYER_ONE_VOICE_",
] as const;

const STATE_DIR_DOTENV_REFUSED_OUTBOUND_TRUST_KEYS: ReadonlySet<string> = new Set([
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "PLAYER_ONE_EXTRA_PROXY_HOSTS",
  "PLAYER_ONE_UPDATES_URL",
  "PLAYER_ONE_MODEL_CATALOGUE_URL",
  "PLAYER_ONE_ADMIN_API_URL",
  "PLAYER_ONE_ADMIN_INSTANCE_TOKEN",
  "SIDECAR__ADMINAPIURL",
  "SIDECAR__INSTANCETOKEN",
  "PLAYER_ONE_DEPLOY",
]);

export function isOutboundTrustEnvVarName(rawKey: string): boolean {
  const key = normalizeEnvVarKey(rawKey);
  if (key === null) {
    return false;
  }
  const upper = key.toUpperCase();
  return (
    OUTBOUND_TRUST_ENV_KEYS.has(upper) || PLATFORM_DELIVERY_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
  );
}

/**
 * Outbound trust settings restricted to the host process or service environment
 * and excluded from state-dir `.env` loading (`PLAYER_ONE_EXTRA_PROXY_HOSTS` and
 * `NODE_TLS_REJECT_UNAUTHORIZED`).
 */
export function isStateDirDotEnvRefusedOutboundTrustVarName(rawKey: string): boolean {
  const key = normalizeEnvVarKey(rawKey);
  if (key === null) {
    return false;
  }
  return STATE_DIR_DOTENV_REFUSED_OUTBOUND_TRUST_KEYS.has(key.toUpperCase());
}

/**
 * Development and test fixture switches (`PLAYER_ONE_DEV_FAKE_*`,
 * `PLAYER_ONE_TEST_*`, `PLAYER_ONE_A2A_TEST_*`): enable loopback fake/harness
 * providers, move their port, configure failure/compaction fixtures, unlock A2A
 * two-instance loopback test mode, or steer a test-only path the runtime reads
 * outside vitest (the routing store file, in-memory stores, the connection test
 * receiver, handshake timeouts). Host or unit environment only: neither a
 * config write (`config/config-env-vars.ts`), a skill's env
 * (`agents/skills/env-overrides.ts`) nor the state dir's `.env`
 * (`infra/dotenv.ts`, `config/state-dir-dotenv.ts`) may set them.
 */
const FIXTURE_PROVIDER_ENV_PREFIXES = ["PLAYER_ONE_DEV_FAKE_", "PLAYER_ONE_TEST_", "PLAYER_ONE_A2A_TEST_"] as const;

export function isFixtureProviderEnvVarName(rawKey: string): boolean {
  const key = normalizeEnvVarKey(rawKey);
  if (key === null) {
    return false;
  }
  const upper = key.toUpperCase();
  return FIXTURE_PROVIDER_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export function isDangerousHostEnvVarName(rawKey: string): boolean {
  const key = normalizeEnvVarKey(rawKey);
  if (!key) {
    return false;
  }
  const upper = key.toUpperCase();
  if (HOST_DANGEROUS_ENV_KEYS.has(upper)) {
    return true;
  }
  return HOST_DANGEROUS_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export function isDangerousHostEnvOverrideVarName(rawKey: string): boolean {
  const key = normalizeEnvVarKey(rawKey);
  if (!key) {
    return false;
  }
  const upper = key.toUpperCase();
  if (HOST_DANGEROUS_OVERRIDE_ENV_KEYS.has(upper)) {
    return true;
  }
  return HOST_DANGEROUS_OVERRIDE_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * Whether a variable set for one command can change what that command runs:
 * `PATH` (which program a name finds) and every variable this policy strips
 * from the host environment or refuses as a request override (`LD_PRELOAD`,
 * `NODE_OPTIONS`, `DYLD_*`, `GIT_SSH_COMMAND` and the rest of
 * `host-env-security-policy.json`). The exec allowlist reads a leading
 * `NAME=value cmd` assignment through it: a variable outside this set leaves
 * `cmd` the program it judges, one inside it makes the command a miss.
 */
export function isExecAffectingEnvVarName(rawKey: string): boolean {
  const key = normalizeEnvVarKey(rawKey);
  if (!key) {
    return false;
  }
  const upper = key.toUpperCase();
  return upper === "PATH" || isDangerousHostEnvVarName(upper) || isDangerousHostEnvOverrideVarName(upper);
}

function listNormalizedEnvEntries(
  source: Record<string, string | undefined>,
  options?: { portable?: boolean },
): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [rawKey, value] of Object.entries(source)) {
    if (typeof value !== "string") {
      continue;
    }
    const key = normalizeEnvVarKey(rawKey, options);
    if (!key) {
      continue;
    }
    entries.push([key, value]);
  }
  return entries;
}

function sortUnique(values: Iterable<string>): string[] {
  return Array.from(new Set(values)).toSorted((a, b) => a.localeCompare(b));
}

function sanitizeHostEnvOverridesWithDiagnostics(params?: {
  overrides?: Record<string, string> | null;
  blockPathOverrides?: boolean;
}): {
  acceptedOverrides?: Record<string, string>;
  rejectedOverrideBlockedKeys: string[];
  rejectedOverrideInvalidKeys: string[];
} {
  const overrides = params?.overrides ?? undefined;
  if (!overrides) {
    return {
      acceptedOverrides: undefined,
      rejectedOverrideBlockedKeys: [],
      rejectedOverrideInvalidKeys: [],
    };
  }

  const blockPathOverrides = params?.blockPathOverrides ?? true;
  const acceptedOverrides: Record<string, string> = {};
  const rejectedBlocked: string[] = [];
  const rejectedInvalid: string[] = [];

  for (const [rawKey, value] of Object.entries(overrides)) {
    if (typeof value !== "string") {
      continue;
    }
    const normalized = normalizeHostOverrideEnvVarKey(rawKey);
    if (!normalized) {
      const candidate = rawKey.trim();
      rejectedInvalid.push(candidate || rawKey);
      continue;
    }
    const upper = normalized.toUpperCase();
    // PATH is part of the security boundary (command resolution + safe-bin checks). Never allow
    // request-scoped PATH overrides from agents/gateways.
    if (blockPathOverrides && upper === "PATH") {
      rejectedBlocked.push(upper);
      continue;
    }
    if (isDangerousHostEnvVarName(upper) || isDangerousHostEnvOverrideVarName(upper)) {
      rejectedBlocked.push(upper);
      continue;
    }
    acceptedOverrides[normalized] = value;
  }

  return {
    acceptedOverrides,
    rejectedOverrideBlockedKeys: sortUnique(rejectedBlocked),
    rejectedOverrideInvalidKeys: sortUnique(rejectedInvalid),
  };
}

export function sanitizeHostExecEnvWithDiagnostics(params?: {
  baseEnv?: Record<string, string | undefined>;
  overrides?: Record<string, string> | null;
  blockPathOverrides?: boolean;
}): HostExecEnvSanitizationResult {
  const baseEnv = params?.baseEnv ?? process.env;

  const merged: Record<string, string> = {};
  for (const [key, value] of listNormalizedEnvEntries(baseEnv)) {
    if (isDangerousHostEnvVarName(key)) {
      continue;
    }
    merged[key] = value;
  }

  const overrideResult = sanitizeHostEnvOverridesWithDiagnostics({
    overrides: params?.overrides ?? undefined,
    blockPathOverrides: params?.blockPathOverrides ?? true,
  });
  if (overrideResult.acceptedOverrides) {
    for (const [key, value] of Object.entries(overrideResult.acceptedOverrides)) {
      merged[key] = value;
    }
  }

  return {
    env: markPlayerOneExecEnv(merged),
    rejectedOverrideBlockedKeys: overrideResult.rejectedOverrideBlockedKeys,
    rejectedOverrideInvalidKeys: overrideResult.rejectedOverrideInvalidKeys,
  };
}

export function inspectHostExecEnvOverrides(params?: {
  overrides?: Record<string, string> | null;
  blockPathOverrides?: boolean;
}): HostExecEnvOverrideDiagnostics {
  const result = sanitizeHostEnvOverridesWithDiagnostics(params);
  return {
    rejectedOverrideBlockedKeys: result.rejectedOverrideBlockedKeys,
    rejectedOverrideInvalidKeys: result.rejectedOverrideInvalidKeys,
  };
}

export function sanitizeHostExecEnv(params?: {
  baseEnv?: Record<string, string | undefined>;
  overrides?: Record<string, string> | null;
  blockPathOverrides?: boolean;
}): Record<string, string> {
  return sanitizeHostExecEnvWithDiagnostics(params).env;
}

export function sanitizeSystemRunEnvOverrides(params?: {
  overrides?: Record<string, string> | null;
  shellWrapper?: boolean;
}): Record<string, string> | undefined {
  const overrides = params?.overrides ?? undefined;
  if (!overrides) {
    return undefined;
  }
  if (!params?.shellWrapper) {
    return overrides;
  }
  const filtered: Record<string, string> = {};
  for (const [key, value] of listNormalizedEnvEntries(overrides, { portable: true })) {
    if (!HOST_SHELL_WRAPPER_ALLOWED_OVERRIDE_ENV_KEYS.has(key.toUpperCase())) {
      continue;
    }
    filtered[key] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}
