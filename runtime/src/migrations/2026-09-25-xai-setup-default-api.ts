/**
 * Let an xAI connection follow the catalogue's API when the API it names is
 * the one setup wrote as the default, once (#867; operator ruling 2026-09-25:
 * Grok moves to xAI's Responses API for every user).
 *
 * WHY. Until this release, connecting xAI wrote the default API into the
 * connection, in one of two places:
 *
 * - the config file's `models.providers.xai.api`, written by onboarding
 *   (`applyXaiConfig` in the xAI extension);
 * - the providers store's `xai` record, written by Settings > Providers
 *   connect (which filled it from the KNOWN_PROVIDERS entry) or copied from
 *   the config by the store's first seed.
 *
 * The providers overlay turns the store record into `models.providers.xai`
 * for a config without one, and a configured API wins over the catalogue's at
 * dispatch. So an install connected before this release would stay on Chat
 * Completions after the catalogue moved xAI to Responses. Neither writer puts
 * the default there any more, so the next change of default needs no
 * migration.
 *
 * WHAT. An explicit "openai-completions" is deleted from both places, and the
 * install then follows the catalogue exactly as one connected today does. Any
 * other value is left as it is: "openai-responses" is someone's choice. An
 * operator who chose Chat Completions on purpose wrote the same value setup
 * wrote, so the two cannot be told apart and both are cleared. An account
 * xAI refuses on Responses is moved back to Chat Completions by the run's
 * 403 fallback (`xai-responses-fallback.ts`).
 *
 * TWO HALVES.
 *
 * - The store record is cleared in `run`. The store is its own database
 *   (providers.db), outside the runner's transaction, and clearing a value
 *   that is already clear writes nothing, so the step is safe to repeat.
 * - The config file cannot be written from `run`: every config writer is
 *   asynchronous and holds the config lease, and `run` is synchronous inside
 *   the runner's transaction. So `clearXaiSetupDefaultApiFromConfig` runs at
 *   boot beside the agent-files migration, before the config is loaded
 *   (`gateway/server.impl.ts`), through the same raw structural transaction,
 *   which keeps `${VAR}` and `$include` literal. It runs only while this
 *   migration has no marker, so a value set after the migration stays.
 *
 * `prepare` reads the config's root document once the boot step has run.
 * `verify` answers from both halves: the root no longer names the default,
 * and neither does the store record. The config half edits the root document
 * only: a value held in an `$include`d file was written by hand, and is left
 * as it is.
 */

import { getProvider, providersStoreAvailable, upsertProvider } from "../agents/providers/store.js";
import { readConfigFileSnapshot, writeRawConfigStructuralTransaction } from "../config/io.js";
import { isConfigWriteConflictError } from "../config/write-transaction.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { isGatewayProcess } from "../infra/gateway-process-context.js";
import { playerOneMigrationMarkerKey } from "./marker-key.js";
import type { PlayerOneMigration, PlayerOneMigrationContext } from "./types.js";

export const XAI_SETUP_DEFAULT_API_MIGRATION_ID = "2026-09-25-xai-setup-default-api";

/** The API xAI setup wrote into every connection it made before this release. */
const XAI_SETUP_DEFAULT_API = "openai-completions";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Whether an xAI connection's `api` is the default setup wrote. The one test
 * both halves use.
 */
export function isXaiSetupDefaultApi(api: unknown): boolean {
  return api === XAI_SETUP_DEFAULT_API;
}

/** The `xai` provider block of a config root document, when it has one. */
function xaiProviderBlock(root: unknown): Record<string, unknown> | undefined {
  if (!isRecord(root) || !isRecord(root.models) || !isRecord(root.models.providers)) {
    return undefined;
  }
  const xai = root.models.providers.xai;
  return isRecord(xai) ? xai : undefined;
}

/** Whether a config root document names the setup default as xAI's API. */
export function configRootCarriesXaiSetupDefault(root: unknown): boolean {
  return isXaiSetupDefaultApi(xaiProviderBlock(root)?.api);
}

function hasMarker(): boolean {
  const row = getPlayerOneDb()
    .prepare("SELECT 1 FROM player_one_meta WHERE key = ?")
    .get(playerOneMigrationMarkerKey(XAI_SETUP_DEFAULT_API_MIGRATION_ID));
  return row !== undefined;
}

export type XaiSetupDefaultConfigOutcome = "absent" | "migrated-before" | "cleared" | "unchanged" | "failed";

/**
 * The config half, at boot before the config is loaded: delete
 * `models.providers.xai.api` from the root document when it is the setup
 * default and this migration has not run. `bootRoot` is the root the boot
 * already read, so an install without the default costs nothing more; the
 * transaction reads the file again under the lease before it writes.
 * Fail-open: any failure is logged and the next boot tries again.
 */
export async function clearXaiSetupDefaultApiFromConfig(params: {
  configPath: string;
  bootRoot: unknown;
  logger: { info: (message: string) => void; warn: (message: string) => void };
  env?: NodeJS.ProcessEnv;
}): Promise<XaiSetupDefaultConfigOutcome> {
  if (!isGatewayProcess() || !configRootCarriesXaiSetupDefault(params.bootRoot)) {
    return "absent";
  }
  try {
    if (hasMarker()) {
      return "migrated-before";
    }
    const cleared = await writeRawConfigStructuralTransaction({
      configPath: params.configPath,
      env: params.env,
      label: "xai-setup-default-api",
      mutate: (snapshot) => {
        const root: unknown = structuredClone(snapshot.parsed);
        const xai = xaiProviderBlock(root);
        if (!xai || !isXaiSetupDefaultApi(xai.api)) {
          return { raw: snapshot.raw ?? "", result: false };
        }
        delete xai.api;
        return { raw: `${JSON.stringify(root, null, 2)}\n`, result: true };
      },
    });
    if (cleared) {
      params.logger.info(
        `gateway: xAI follows the catalogue's API now: removed models.providers.xai.api "${XAI_SETUP_DEFAULT_API}", the default setup wrote (#867)`,
      );
    }
    return cleared ? "cleared" : "unchanged";
  } catch (error) {
    const persisted = (error as { persisted?: unknown } | null)?.persisted === true;
    if (persisted) {
      params.logger.warn(
        `gateway: xAI API default cleared from the config, but the runtime refresh failed: ${String(error)}`,
      );
      return "cleared";
    }
    const why = isConfigWriteConflictError(error) ? "the config changed under it" : String(error);
    params.logger.warn(`gateway: could not clear xAI's setup-default API from the config; retrying next boot: ${why}`);
    return "failed";
  }
}

type Prepared = { configCarriesDefault: boolean };

function readPrepared(context: PlayerOneMigrationContext): Prepared | undefined {
  const prepared = context.prepared as Partial<Prepared> | undefined;
  return typeof prepared?.configCarriesDefault === "boolean"
    ? { configCarriesDefault: prepared.configCarriesDefault }
    : undefined;
}

function storeCarriesDefault(): boolean {
  return isXaiSetupDefaultApi(getProvider("xai")?.api);
}

export function createXaiSetupDefaultApiMigration(
  deps: { readConfigRoot?: () => Promise<unknown> } = {},
): PlayerOneMigration {
  const readConfigRoot =
    deps.readConfigRoot ??
    (async () => {
      const snapshot = await readConfigFileSnapshot();
      return snapshot.exists ? snapshot.parsed : undefined;
    });
  return {
    id: XAI_SETUP_DEFAULT_API_MIGRATION_ID,
    introducedIn: "0.3.257",
    kind: "boot-once",
    prepare: async () => ({ configCarriesDefault: configRootCarriesXaiSetupDefault(await readConfigRoot()) }),
    deferral: (context) => {
      if (!readPrepared(context)) {
        return "its config read did not answer on this boot";
      }
      // A store that did not open reads as empty, and marking over a record
      // the migration never saw would leave it pinned.
      return providersStoreAvailable() ? undefined : "waits for the providers store, which did not open on this boot";
    },
    run: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        throw new Error("the config was not read on this boot; the next boot tries again");
      }
      const record = getProvider("xai");
      if (record && isXaiSetupDefaultApi(record.api)) {
        // Every field but the API, as it was: `enabled` is the operator's.
        upsertProvider(
          {
            id: record.id,
            type: record.type,
            baseUrl: record.baseUrl,
            enabled: record.enabled,
            discovery: record.discovery,
            meta: record.meta,
            position: record.position,
          },
          "migration",
        );
        context.log.info(
          `xAI follows the catalogue's API now: removed the providers store's "${XAI_SETUP_DEFAULT_API}"`,
        );
      }
      if (prepared.configCarriesDefault) {
        throw new Error(
          `the config file still names models.providers.xai.api "${XAI_SETUP_DEFAULT_API}"; the boot step clears it on the next boot`,
        );
      }
    },
    verify: (context) => {
      const prepared = readPrepared(context);
      return (
        prepared !== undefined && !prepared.configCarriesDefault && providersStoreAvailable() && !storeCarriesDefault()
      );
    },
  };
}

export const migration: PlayerOneMigration = createXaiSetupDefaultApiMigration();
