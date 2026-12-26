// providers.retarget (router plan B-7): the real stores behind the passes in
// `retarget.ts`. Each one is the store's own reader and writer; nothing here
// writes a store another way.

import fs from "node:fs/promises";
import { BILLING_PHRASE_LABELS } from "../../../canon/billing-phrase.js";
import { resolvePlayerOneConfigPath } from "../../../canon/paths.js";
import { loadConfig } from "../../../config/config.js";
import { composeAgentsIntoConfig, mutateConfigFile, SKIP_WRITE } from "../../../config/mutate.js";
import { forEachSessionEntry, mutateSessionStoreEntry } from "../../../config/sessions/store.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { loadCronStore, resolveCronStorePath } from "../../../cron/store.js";
import { loadGatewayModelCatalog } from "../../../gateway/server-model-catalog.js";
import { resolveLineageBackfillStorePaths } from "../../../sessions/session-lineage-backfill.js";
import { parseJsonWithJson5Fallback } from "../../../utils/parse-json-compat.js";
import { listAgentHarnesses } from "../../agent-harness/store.js";
import { listProfilesForProvider } from "../../auth-profiles/profiles.js";
import { billingPhraseOfStoredProfile, isPlaceStepOpen, readAccountPlace } from "../../auth-profiles/routability.js";
import { loadAuthProfileStore } from "../../auth-profiles/store.js";
import { retargetRoutingReferences } from "../../routing/store.js";
import { readProviders } from "../store.js";
import { sameProvider } from "./refs.js";
import type { RetargetStores } from "./retarget.js";
import { chatPlaceOf } from "./types.js";

async function readRawConfig(): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await fs.readFile(resolvePlayerOneConfigPath(), "utf-8");
  } catch (err) {
    // An install with no 1p.json yet has no settings that name anything; any other read failure is the caller's.
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return composeAgentsIntoConfig({});
    }
    throw err;
  }
  // Read as config io reads it: 1p.json may be JSON5 (comments, trailing commas).
  return composeAgentsIntoConfig(parseJsonWithJson5Fallback(raw) as Record<string, unknown>);
}

function configProviders(): string[] {
  return Object.keys(loadConfig().models?.providers ?? {});
}

export function liveRetargetStores(): RetargetStores {
  return {
    targetAccounts: (to) => {
      const store = loadAuthProfileStore();
      return listProfilesForProvider(store, to).map((profileId) => ({
        profileId,
        billing: BILLING_PHRASE_LABELS[billingPhraseOfStoredProfile(store, profileId)],
        chatPlace: chatPlaceOf(readAccountPlace(store, profileId, "chat")),
        held: isPlaceStepOpen(store, profileId),
      }));
    },
    hasConnection: (id) =>
      readProviders().some((row) => sameProvider(row.id, id)) ||
      configProviders().some((key) => sameProvider(key, id)) ||
      listProfilesForProvider(loadAuthProfileStore(), id).length > 0,
    targetModels: async (to) => {
      try {
        const catalog = await loadGatewayModelCatalog();
        return catalog.filter((row) => sameProvider(row.provider, to)).map((row) => row.id);
      } catch {
        return undefined;
      }
    },
    routing: (rewrite, opts) => retargetRoutingReferences(rewrite, opts),
    readConfig: readRawConfig,
    writeConfig: async (mutate) => {
      await mutateConfigFile(
        (config) => {
          const moved = mutate(config);
          if (!moved) {
            return SKIP_WRITE;
          }
          for (const key of Object.keys(config)) {
            delete config[key];
          }
          Object.assign(config, moved);
          return true as const;
        },
        { label: "providers-retarget" },
      );
    },
    storedAccounts: () => new Set(Object.keys(loadAuthProfileStore().profiles)),
    sessions: function* () {
      for (const storePath of resolveLineageBackfillStorePaths(loadConfig())) {
        const rows: Array<{ sessionKey: string; entry: SessionEntry }> = [];
        forEachSessionEntry(storePath, (row) => {
          rows.push(row);
        });
        for (const row of rows) {
          yield { storePath, ...row };
        }
      }
    },
    writeSession: async (storePath, sessionKey, mutate) => {
      await mutateSessionStoreEntry({
        storePath,
        sessionKey,
        mutate: (existing) => (existing ? mutate(existing) : undefined),
      });
    },
    harnessAgents: () => listAgentHarnesses().map(({ agentId, model, models }) => ({ agentId, model, models })),
    cronJobs: async () => {
      try {
        const store = await loadCronStore(resolveCronStorePath(loadConfig().cron?.store));
        return store.jobs.map((job) => {
          const payload = job.payload as { model?: unknown; fallbacks?: unknown };
          return {
            id: job.id,
            name: job.name,
            ...(typeof payload?.model === "string" ? { model: payload.model } : {}),
            ...(Array.isArray(payload?.fallbacks)
              ? { fallbacks: payload.fallbacks.filter((ref): ref is string => typeof ref === "string") }
              : {}),
          };
        });
      } catch (err) {
        // A cron store that cannot be read is not "no cron jobs": the check would pass a job that names what goes.
        // A missing store already reads as empty in `loadCronStore`.
        throw new Error(`the cron store cannot be read: ${err instanceof Error ? err.message : String(err)}`, {
          cause: err,
        });
      }
    },
  };
}
