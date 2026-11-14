import { playerOneStatePath } from "../canon/paths.js";
import { agentFilesEnabled, listAgentEntryFiles } from "../config/agent-files.js";
import { retiredMediaSettingsInConfig } from "../config/retired-media-keys.js";
import { retiredMemorySearchSettingsInConfig } from "../config/retired-memory-search-keys.js";
import { retiredProviderKeySettingsInConfig } from "../config/retired-provider-keys.js";
import { retiredVoiceSettingsInConfig } from "../config/retired-voice-keys.js";
import { retiredWebSearchKeysIn } from "../config/retired-web-search-keys.js";
import { formatErrorMessage } from "../infra/errors.js";
import { readJsonFile, writeJsonAtomic } from "../infra/json-files.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  MAX_ANNOUNCED,
  READD_EXTRA_FEATURES,
  type ReaddFeature,
  type ReaddRecord,
  type RetiredSetting,
} from "./provider-readd-check.js";
import { productionEnvKeysWithoutConnection } from "./provider-readd-env-keys.js";
import { MODEL_PURPOSES } from "./server-methods/model-purposes.js";

/**
 * What the re-add check remembers between boots, in the state directory, and
 * the boot's capture of the retired provider settings the config still carries
 * (plan one-provider-connection, phase 2). The capture runs before the boot's
 * first config writer: the legacy migration removes a retired setting from
 * `1p.json`, and any config write rewrites an agent's file without it, so
 * after that nothing else remembers it. Names only, never a value.
 */

/** Each retired setting's owner, and the feature the setting served. A later phase that retires more adds its reader here. */
const RETIRED_SETTING_READERS: ReadonlyArray<{ purpose: ReaddFeature; inConfig: (raw: unknown) => string[] }> = [
  { purpose: "embedding", inConfig: retiredMemorySearchSettingsInConfig },
  // Phase 4: web search's and web fetch's own key and endpoint settings (config/retired-web-search-keys.ts).
  { purpose: "web-search", inConfig: (raw) => retiredWebSearchKeysIn(raw) },
  // Phase 5: media understanding's and image generation's endpoint and header settings (config/retired-media-keys.ts).
  { purpose: "transcription", inConfig: (raw) => retiredMediaSettingsInConfig(raw, "transcription") },
  { purpose: "image-description", inConfig: (raw) => retiredMediaSettingsInConfig(raw, "image-description") },
  { purpose: "video-description", inConfig: (raw) => retiredMediaSettingsInConfig(raw, "video-description") },
  { purpose: "image-generation", inConfig: (raw) => retiredMediaSettingsInConfig(raw, "image-generation") },
  // Phase 6: voice's own key and endpoint settings (config/retired-voice-keys.ts): spoken replies, Discord's voice,
  // Talk and the telephony plugin's speech under speech, its Realtime transcription key under realtime-transcription.
  { purpose: "speech", inConfig: (raw) => retiredVoiceSettingsInConfig(raw, "speech") },
  { purpose: "realtime-transcription", inConfig: (raw) => retiredVoiceSettingsInConfig(raw, "realtime-transcription") },
  // Phase 7: chat's inline keys and the LLM task tool's defaults, the LanceDB memory's embedding key and endpoint,
  // and the retired sag and openai-whisper-api skills' entries (config/retired-provider-keys.ts).
  { purpose: "chat", inConfig: (raw) => retiredProviderKeySettingsInConfig(raw, "chat") },
  { purpose: "embedding", inConfig: (raw) => retiredProviderKeySettingsInConfig(raw, "embedding") },
  { purpose: "speech", inConfig: (raw) => retiredProviderKeySettingsInConfig(raw, "speech") },
  { purpose: "transcription", inConfig: (raw) => retiredProviderKeySettingsInConfig(raw, "transcription") },
];

/** The retired settings a raw config (`1p.json` as read, before its migration) carries, with the feature each served. */
export function retiredProviderSettingsInConfig(raw: unknown): RetiredSetting[] {
  return RETIRED_SETTING_READERS.flatMap(({ purpose, inConfig }) =>
    inConfig(raw).map((setting) => ({ purpose, setting })),
  );
}

export type ReaddRecordStore = {
  readRecord: () => Promise<ReaddRecord>;
  writeRecord: (record: ReaddRecord) => Promise<void>;
};

const PURPOSES: ReadonlySet<string> = new Set<string>([...MODEL_PURPOSES, ...READD_EXTRA_FEATURES]);

/** A config path as the readers name one: it reaches the agent's prompt, so nothing else is kept from the file. */
const SETTING_PATH = /^[A-Za-z0-9_.[\]-]{1,160}$/;

/** More than any config carries: a file that holds more was not written by the check. */
const MAX_ENTRIES = MAX_ANNOUNCED;

/** The record on disk, read as unknown: a hand-edited or half-written file degrades to an empty one. */
export function parseReaddRecord(value: unknown): ReaddRecord {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const announced = Array.isArray(raw.announced)
    ? raw.announced.filter((key): key is string => typeof key === "string").slice(0, MAX_ENTRIES)
    : [];
  const retired = Array.isArray(raw.retired)
    ? raw.retired
        .flatMap((entry): RetiredSetting[] => {
          const row = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
          return typeof row.setting === "string" &&
            SETTING_PATH.test(row.setting) &&
            typeof row.purpose === "string" &&
            PURPOSES.has(row.purpose)
            ? [{ purpose: row.purpose as ReaddFeature, setting: row.setting }]
            : [];
        })
        .slice(0, MAX_ENTRIES)
    : [];
  const requestId = typeof raw.requestId === "string" && raw.requestId ? raw.requestId : undefined;
  const raisedAt =
    typeof raw.raisedAt === "string" && raw.raisedAt && raw.raisedAt.length <= 64 ? raw.raisedAt : undefined;
  return { version: 1, ...(requestId ? { requestId } : {}), ...(raisedAt ? { raisedAt } : {}), announced, retired };
}

/** The record's reader and writer on one file, replaced whole on each write. */
export function readdRecordFile(filePath: string): ReaddRecordStore {
  return {
    readRecord: async () => parseReaddRecord(await readJsonFile<unknown>(filePath)),
    writeRecord: (record) => writeJsonAtomic(filePath, record, { trailingNewline: true }),
  };
}

/** The record in the state directory, through the resolver: k8s and bare metal put it in different places. */
export function readdRecordStore(): ReaddRecordStore {
  return readdRecordFile(playerOneStatePath("provider-readd-notice.json"));
}

export type CaptureDeps = ReaddRecordStore & {
  /** Retired settings still in an agent's own file (it keeps them until that agent is next written). */
  retiredInAgentFiles: () => RetiredSetting[];
  /** Provider keys in the environment whose provider is not connected (phase 7: never used to call one). */
  envKeysWithoutConnection?: (raw: unknown) => RetiredSetting[];
};

function productionCaptureDeps(): CaptureDeps {
  return {
    ...readdRecordStore(),
    retiredInAgentFiles: () =>
      agentFilesEnabled()
        ? listAgentEntryFiles().retired.map((setting) => ({ purpose: "embedding" as const, setting }))
        : [],
    envKeysWithoutConnection: productionEnvKeysWithoutConnection,
  };
}

const log = createSubsystemLogger("gateway/provider-readd");

/**
 * The retired settings this load finds, in `1p.json` (`raw`, as read) and in
 * the agents' files, added to the record before anything can remove them, so
 * a restart before the check runs loses none. Returns what it found, for the
 * check's "found now". Never throws: a diagnostic must never cost a boot.
 */
export async function captureRetiredProviderSettings(
  raw: unknown,
  deps: CaptureDeps = productionCaptureDeps(),
): Promise<RetiredSetting[]> {
  const found: RetiredSetting[] = [];
  try {
    for (const setting of [
      ...retiredProviderSettingsInConfig(raw),
      ...deps.retiredInAgentFiles(),
      ...(deps.envKeysWithoutConnection?.(raw) ?? []),
    ]) {
      if (!found.some((seen) => seen.setting === setting.setting)) {
        found.push(setting);
      }
    }
  } catch (err) {
    log.warn(`evt=provider_readd_capture_failed step=read error=${formatErrorMessage(err)}`);
    return [];
  }
  if (found.length === 0) {
    return [];
  }
  try {
    const record = await deps.readRecord();
    const fresh = found.filter((setting) => !record.retired.some((held) => held.setting === setting.setting));
    if (fresh.length > 0) {
      await deps.writeRecord({ ...record, retired: [...record.retired, ...fresh] });
    }
  } catch (err) {
    // The check still has them for this boot; only a restart before it runs would lose them.
    log.warn(`evt=provider_readd_capture_failed step=write error=${formatErrorMessage(err)}`);
  }
  return found;
}
