import { readConfigFileSnapshot } from "../config/io.js";
import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { appendBootSystemEntry } from "./system-entry.js";

const log = createSubsystemLogger("gateway/provider-config-notices");

// What openclaw.json still says about providers, told to the operator once per
// boot instead of being silently rewritten.
//
// Two boot scrubs used to edit the config file on the operator's behalf: one
// removed the old injector's curated `models[]` rows (mirroring the cloud-ollama
// key into a credentials file first), the other removed provider connection
// blocks once providers.db held them. Both were retired on 2026-08-29. Config is
// the operator's file: a hand-edit that gets undone with no explanation is worse
// than a key we disagree with, and the gateway now says what it sees.
//
// TWO RULES this module is built on, both of which cost something to get wrong.
//
// 1. NEVER THROWS, and never on the way up. Config is the gateway's lifeline; a
//    diagnostic that can crash-loop the instance takes every surface away from
//    its owner. Every step here is caught, and a failure logs and returns.
// 2. Only what an operator can act on. A warning about a harmless key teaches
//    people to ignore warnings, which costs more than the key does. So the
//    legacy `agents.defaults.model` / `agents.list[].model` keys get no notice
//    (schema-accepted, unread, and cleanup-legacy-model-keys still removes
//    them), and neither does an ordinary `models.providers.<id>` connection
//    block: it is read, it works, and dispatch auth has always read an inline
//    config credential as its last source, so retiring the scrub took nothing
//    away from it.
//
// The two findings below are the ones where the config content and the platform
// disagree about something the operator would want to know.

/**
 * Providers whose curated `models[]` rows the retired boot injector owned, and
 * which now resolve through the gateway's per-run registry
 * (catalog/register-curated-providers.ts). Kept as a literal rather than derived
 * from the curated catalogue for the reason the injector kept it: an operator
 * may legitimately hand-write `api` on their OWN provider, and the registry has
 * since grown providers (zai, xai, moonshot, kimi) whose bundled extensions
 * EXPECT an inline config row to win. Reporting those would be wrong.
 */
const INJECTED_CURATED_PROVIDER_IDS: readonly string[] = [
  "anthropic",
  "openai",
  "openai-codex",
  "google",
  "cloud-ollama",
];

/** How many model refs a notice names before it counts the rest. */
const MAX_LISTED_ROWS = 6;

const CLOUD_OLLAMA_KEY_PATH = "models.providers.cloud-ollama.apiKey";

export type ProviderConfigFindings = {
  /** True when the cloud-ollama key sits literally in the config file. */
  cloudOllamaConfigKey: boolean;
  /** `<provider>/<id>` refs of injector-shaped curated rows still in config. */
  injectedCuratedRows: string[];
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * True when a config string is a literal secret rather than a reference to one.
 * `${VAR}` is resolved from the environment at config load (an environment
 * credential source, which is supported and stays supported), and an ALL_CAPS
 * token with no lowercase is an environment variable NAME -- the self-hosted
 * wizard writes one there. Neither is a secret sitting in the file, and telling
 * an operator to move one would be telling them to move nothing.
 */
function isLiteralSecret(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("${")) {
    return false;
  }
  return !/^[A-Z0-9_]+$/.test(trimmed);
}

/**
 * A row the injector wrote: within the curated providers ONLY, a model row
 * carrying a dispatch `api`. Operators configure those bundled providers through
 * auth-profiles, never by hand-writing a row with an `api`, so within this
 * provider set the field is the injector's fingerprint (a withdrawn id still
 * carries it, which is why the check is the field and not the id).
 */
function hasDispatchApi(model: unknown): boolean {
  const row = asRecord(model);
  return typeof row?.api === "string" && (row.api as string).length > 0;
}

/**
 * Inspect a RAW parsed config -- `ConfigFileSnapshot.parsed`, the file as
 * written, before `${ENV}` substitution and before the providers overlay. Both
 * matter: the overlay ADDS store-held providers to a resolved config, so a
 * resolved config would report connections the operator never wrote, and
 * substitution would report an environment credential as a config one.
 *
 * Pure, and total on garbage: a missing, non-object or partial config yields no
 * findings rather than an error.
 */
export function findProviderConfigIssues(parsed: unknown): ProviderConfigFindings {
  const empty: ProviderConfigFindings = { cloudOllamaConfigKey: false, injectedCuratedRows: [] };
  const providers = asRecord(asRecord(asRecord(parsed)?.models)?.providers);
  if (!providers) {
    return empty;
  }

  const cloudOllamaConfigKey = isLiteralSecret(asRecord(providers["cloud-ollama"])?.apiKey);

  const injectedCuratedRows: string[] = [];
  for (const providerId of INJECTED_CURATED_PROVIDER_IDS) {
    const models = asRecord(providers[providerId])?.models;
    if (!Array.isArray(models)) {
      continue;
    }
    for (const model of models) {
      if (!hasDispatchApi(model)) {
        continue;
      }
      const id = asRecord(model)?.id;
      injectedCuratedRows.push(`${providerId}/${typeof id === "string" ? id : "<unknown>"}`);
    }
  }

  return { cloudOllamaConfigKey, injectedCuratedRows };
}

/**
 * The remedy, in the operator's terms. `providers.connect` puts the credential
 * in the vault and stamps the account's auth profile with the cutover marker,
 * after which the config copy is not read for that provider at all -- which is
 * what makes deleting it safe rather than hopeful. Named as the page first
 * because that is where an operator does it; the RPC is for the agent reading
 * the same sentence.
 */
const RECONNECT_REMEDY =
  "Connect it again under Settings > Providers (the providers.connect RPC): " +
  "the key is stored in the encrypted vault and the config copy stops being read, " +
  "so you can then delete it from openclaw.json.";

export function formatCloudOllamaConfigKeyNotice(): string {
  return (
    `Cloud Ollama's API key is stored in plain text in openclaw.json, at ${CLOUD_OLLAMA_KEY_PATH}. ` +
    "It still works -- registration reads it as its last source -- but anything that can read " +
    "the config file can read the key, and the gateway no longer copies it out of there. " +
    RECONNECT_REMEDY
  );
}

export function formatInjectedCuratedRowsNotice(rows: readonly string[]): string {
  const listed = rows.slice(0, MAX_LISTED_ROWS).join(", ");
  const rest = rows.length - MAX_LISTED_ROWS;
  const tail = rest > 0 ? `, and ${rest} more` : "";
  return (
    `openclaw.json defines ${rows.length} model row(s) for providers whose catalogue this ` +
    `build owns: ${listed}${tail}. An inline config row WINS over the gateway's curated ` +
    "registry, so those rows -- not the platform catalogue -- decide each model's context " +
    "window, cost and capabilities, and a row for a withdrawn model keeps it selectable. " +
    "Nothing removes them any more. Delete those entries from models.providers.<id>.models " +
    "in openclaw.json and the ids resolve from the registry again."
  );
}

/**
 * The window this covers is one process: the same finding should speak again
 * after a restart (a second boot still carrying the key is news), but not twice
 * within one boot. Process start is the only identifier with that shape --
 * `store-failure-notices.ts` dedupes the same way.
 */
const PROCESS_START_MS = Math.floor(Date.now() - process.uptime() * 1000);

/**
 * Read the config file and append a boot notice for each finding. Fire-and-
 * forget from gateway startup; awaited only by its tests.
 *
 * Silent on a clean config, which is the case that matters most -- most
 * instances have neither finding, and a notice that always fires is a notice
 * nobody reads.
 */
export async function reportProviderConfigNotices(deps?: {
  append?: typeof appendBootSystemEntry;
  resolveSessionKey?: () => string;
  readParsedConfig?: () => Promise<unknown>;
  now?: () => number;
}): Promise<{ reported: string[] }> {
  const append = deps?.append ?? appendBootSystemEntry;
  const resolveSessionKey = deps?.resolveSessionKey ?? resolveMainSessionKeyFromConfig;
  const processStart = deps?.now ? deps.now() : PROCESS_START_MS;
  const reported: string[] = [];
  try {
    const parsed = deps?.readParsedConfig
      ? await deps.readParsedConfig()
      : (await readConfigFileSnapshot()).parsed;
    const findings = findProviderConfigIssues(parsed);

    const notices: Array<{ finding: string; text: string; data: Record<string, unknown> }> = [];
    if (findings.cloudOllamaConfigKey) {
      notices.push({
        finding: "cloud-ollama-config-key",
        text: formatCloudOllamaConfigKeyNotice(),
        // The PATH, never the value: this entry is durable and reaches the model.
        data: { source: "provider-config", key: CLOUD_OLLAMA_KEY_PATH },
      });
    }
    if (findings.injectedCuratedRows.length > 0) {
      notices.push({
        finding: "curated-config-rows",
        text: formatInjectedCuratedRowsNotice(findings.injectedCuratedRows),
        data: {
          source: "provider-config",
          rows: findings.injectedCuratedRows.length,
          models: findings.injectedCuratedRows.slice(0, MAX_LISTED_ROWS),
        },
      });
    }
    if (notices.length === 0) {
      return { reported };
    }

    const sessionKey = resolveSessionKey();
    for (const notice of notices) {
      try {
        const result = await append({
          sessionKey,
          type: "system-notice",
          severity: "warn",
          text: notice.text,
          rollupKey: `provider-config:${notice.finding}`,
          idempotencyKey: `provider-config:${notice.finding}:${processStart}`,
          data: { ...notice.data, finding: notice.finding },
        });
        if (result.ok) {
          reported.push(notice.finding);
        } else {
          log.warn(`${notice.finding} notice not written: ${result.error ?? "unknown"}`);
        }
      } catch (err) {
        log.warn(`${notice.finding} notice failed: ${String(err)}`);
      }
    }
  } catch (err) {
    // Fail open twice over: an unreadable config is the config layer's problem
    // to report, and a diagnostic about it must never be what stops the boot.
    log.warn(`provider config notices skipped: ${String(err)}`);
  }
  return { reported };
}
