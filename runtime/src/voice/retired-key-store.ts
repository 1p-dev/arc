/**
 * The voice key store, retired on 2026-11-12 (plan one-provider-connection,
 * phase 6): a live call, `audio_say` and voice-note transcription take a voice
 * provider's key from its connection, and nothing reads a key from the store
 * any more. Its files stay where they are (no value is moved to the
 * connection, operator, 2026-11-12: "operators simply re-add"), and their
 * Vault items stay in the Vault.
 *
 * Read here for one purpose: the names of the providers it held a key for, so
 * the re-add notice can say which voice providers to connect on the Providers
 * page (gateway/provider-readd-check.ts). Only the `provider` field of each
 * entry is read; never a key, a reference or an endpoint.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { resolvePlayerOneStateDir } from "../canon/paths.js";
import { VOICE_CALL_PROVIDERS } from "../canon/voice-speech-models.js";
import { resolveCredentialLayout } from "../config/credential-paths.js";

/** The store's Vault bindings, in the state directory's credentials folder. */
const VOICE_BINDINGS_FILENAME = "voice-bindings.json";
/** The store's older per-agent file, in each agent's directory. */
const LEGACY_VOICE_CREDENTIALS_FILENAME = "voice-credentials.json";
/** The prefix of a voice credential's id in the older file. */
const VOICE_CREDENTIAL_PREFIX = "voice:";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readJson(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    // Absent or unreadable: it names no provider.
    return undefined;
  }
}

/** The `provider` of each entry in a record of entries, for entries `keep` admits. */
function providersOf(entries: unknown, keep: (id: string) => boolean): string[] {
  if (!isRecord(entries)) {
    return [];
  }
  return Object.entries(entries).flatMap(([id, entry]) =>
    keep(id) && isRecord(entry) && typeof entry.provider === "string" ? [entry.provider.trim().toLowerCase()] : [],
  );
}

function agentDirs(stateDir: string): string[] {
  const agentsRoot = path.join(stateDir, "agents");
  try {
    return fs
      .readdirSync(agentsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(agentsRoot, entry.name, "agent"));
  } catch {
    return [];
  }
}

/**
 * The voice providers (the canon's, in its order) the retired voice key store
 * held a key for, by name. Never throws: an unreadable store names none.
 */
export function retiredVoiceKeyStoreProviders(stateDir: string = resolvePlayerOneStateDir()): string[] {
  const named = new Set<string>();
  try {
    const bindings = readJson(
      path.join(resolveCredentialLayout({ stateDir }).stateCredentialsDir, VOICE_BINDINGS_FILENAME),
    );
    for (const provider of providersOf(isRecord(bindings) ? bindings.credentials : undefined, () => true)) {
      named.add(provider);
    }
    for (const agentDir of agentDirs(stateDir)) {
      const legacy = readJson(path.join(agentDir, LEGACY_VOICE_CREDENTIALS_FILENAME));
      for (const provider of providersOf(isRecord(legacy) ? legacy.profiles : undefined, (id) =>
        id.startsWith(VOICE_CREDENTIAL_PREFIX),
      )) {
        named.add(provider);
      }
    }
  } catch {
    return [];
  }
  return VOICE_CALL_PROVIDERS.filter((provider) => named.has(provider));
}
