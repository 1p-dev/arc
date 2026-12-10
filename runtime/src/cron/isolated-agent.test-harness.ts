import fs from "node:fs/promises";
import path from "node:path";
import { realCatalogue } from "../../test/helpers/models.js";
import { withTempHome as withTempHomeBase } from "../../test/helpers/temp-home.js";
import { setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { buildMigratedRoutingTable } from "../agents/routing/migrate.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { writeRoutingTable } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { type SessionEntry, SessionStore } from "../config/sessions.js";
import type { CronJob } from "./types.js";

export async function withTempCronHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  return withTempHomeBase(fn, { prefix: "player-one-cron-" });
}

export async function writeSessionStore(
  home: string,
  session: { lastProvider: string; lastTo: string; lastChannel?: string },
): Promise<string> {
  return writeSessionStoreEntries(home, {
    "agent:main:main": {
      sessionId: "main-session",
      updatedAt: Date.now(),
      ...session,
    },
  });
}

export async function writeSessionStoreEntries(
  home: string,
  entries: Record<string, Record<string, unknown>>,
): Promise<string> {
  const dir = path.join(home, ".1p", "sessions");
  await fs.mkdir(dir, { recursive: true });
  const storePath = path.join(dir, "sessions.json");
  // Seed through the SessionStore API so entries land in the authoritative
  // SQLite backend. Writing sessions.json directly no longer works: the store
  // imports the legacy JSON once, renames it to .premigration.bak, and ignores
  // later raw writes (sessions.json -> SQLite migration).
  for (const [key, entry] of Object.entries(entries)) {
    await SessionStore.upsert(storePath, key, entry as unknown as SessionEntry);
  }
  return storePath;
}

/** The model the cron fixtures run on: a connected provider's recommended row, read by role. */
const CRON_TEST_MODEL = realCatalogue.recommended("anthropic");
export const CRON_TEST_MODEL_REF = CRON_TEST_MODEL.ref;

export function makeCfg(home: string, storePath: string, overrides: Partial<PlayerOneConfig> = {}): PlayerOneConfig {
  const base: PlayerOneConfig = {
    agents: {
      defaults: {
        model: CRON_TEST_MODEL_REF,
        workspace: path.join(home, "player-one"),
      },
    },
    // The router keeps only connected providers' rows (#1000): a declared
    // profile connects the test model's provider, as an instance that runs it
    // has. A case that passes its own `auth` replaces this.
    auth: {
      profiles: {
        [`${CRON_TEST_MODEL.provider}:default`]: { provider: CRON_TEST_MODEL.provider, mode: "api_key" },
      },
    },
    session: { store: storePath, mainKey: "main" },
  } as PlayerOneConfig;
  const cfg = { ...base, ...overrides };
  // The router reads the chain from its store, and the legacy
  // agents.defaults.model key is migrated only at gateway boot: replay that
  // migration for the fixture. A fixture that names no model routes to the
  // test model, as an instance with that provider connected would; there is
  // no platform default model to fall back on.
  const table = buildMigratedRoutingTable(cfg);
  setProvidersDbPathForTests(path.join(home, "providers.db"));
  const connectedProviders = new Set<string>([
    CRON_TEST_MODEL.provider,
    ...Object.values(cfg.auth?.profiles ?? {})
      .map((profile) => profile?.provider?.trim() ?? "")
      .filter(Boolean),
  ]);
  for (const provider of connectedProviders) {
    upsertProvider({ id: provider, type: provider, enabled: true, discovery: false }, "operator");
  }
  flushRouterCaches();
  writeRoutingTable(table.default ? table : { ...table, default: { models: [CRON_TEST_MODEL_REF] } });
  return cfg;
}

export function makeJob(payload: CronJob["payload"]): CronJob {
  const now = Date.now();
  return {
    id: "job-1",
    name: "job-1",
    enabled: true,
    createdAtMs: now,
    updatedAtMs: now,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload,
    state: {},
  };
}
