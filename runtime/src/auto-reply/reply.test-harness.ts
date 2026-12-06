import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { closeRoutingStore, writeRoutingTable } from "../agents/routing/store.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../agents/auth-profiles.js";
import { AUTH_STORE_VERSION } from "../agents/auth-profiles/constants.js";

type HomeEnvSnapshot = {
  HOME: string | undefined;
  USERPROFILE: string | undefined;
  HOMEDRIVE: string | undefined;
  HOMEPATH: string | undefined;
  PLAYER_ONE_STATE_DIR: string | undefined;
  PLAYER_ONE_AGENT_DIR: string | undefined;
  PI_CODING_AGENT_DIR: string | undefined;
  PLAYER_ONE_TEST_ROUTING_DB: string | undefined;
};

function snapshotHomeEnv(): HomeEnvSnapshot {
  return {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    HOMEDRIVE: process.env.HOMEDRIVE,
    HOMEPATH: process.env.HOMEPATH,
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
    PLAYER_ONE_AGENT_DIR: process.env.PLAYER_ONE_AGENT_DIR,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PLAYER_ONE_TEST_ROUTING_DB: process.env.PLAYER_ONE_TEST_ROUTING_DB,
  };
}

function restoreHomeEnv(snapshot: HomeEnvSnapshot) {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

export function createTempHomeHarness(options: { prefix: string; beforeEachCase?: () => void }) {
  let fixtureRoot = "";
  let caseId = 0;

  beforeAll(async () => {
    fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), options.prefix));
  });

  afterAll(async () => {
    if (!fixtureRoot) {
      return;
    }
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
    const home = path.join(fixtureRoot, `case-${++caseId}`);
    await fs.mkdir(path.join(home, ".1p", "agents", "main", "sessions"), { recursive: true });
    const envSnapshot = snapshotHomeEnv();
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.PLAYER_ONE_STATE_DIR = path.join(home, ".1p");
    process.env.PLAYER_ONE_AGENT_DIR = path.join(home, ".1p", "agent");
    process.env.PI_CODING_AGENT_DIR = path.join(home, ".1p", "agent");
    // The routing store makeReplyConfig seeds, one per case.
    process.env.PLAYER_ONE_TEST_ROUTING_DB = path.join(home, "routing.db");

    if (process.platform === "win32") {
      const match = home.match(/^([A-Za-z]:)(.*)$/);
      if (match) {
        process.env.HOMEDRIVE = match[1];
        process.env.HOMEPATH = match[2] || "\\";
      }
    }

    try {
      options.beforeEachCase?.();
      return await fn(home);
    } finally {
      restoreHomeEnv(envSnapshot);
    }
  }

  return { withTempHome };
}

/** The model the reply fixtures run on: a provider's recommended row, read by role. */
export const REPLY_TEST_MODEL = realCatalogue.recommended("anthropic");

/**
 * Point the routing store at a per-case file and seed its default chain (by
 * default the reply test model). The model a reply runs on comes from the
 * Model Router: the legacy agents.defaults.model key is migrated only at
 * gateway boot, and there is no platform default model to fall back on. The
 * store is reached through PLAYER_ONE_TEST_ROUTING_DB because these suites run
 * behind mock graphs that instantiate the store module more than once.
 */
export function seedReplyRouting(home: string, models: string[] = [REPLY_TEST_MODEL.ref]): void {
  process.env.PLAYER_ONE_TEST_ROUTING_DB = path.join(home, "routing.db");
  closeRoutingStore();
  flushRouterCaches();
  writeRoutingTable({ default: { models } });
  // Each model's provider is connected (the router keeps only connected providers' rows): an
  // account in this case's own home, as an install that chats has one.
  const providers = [...new Set(models.map((ref) => ref.slice(0, ref.indexOf("/"))).filter(Boolean))];
  saveAuthProfileStore({
    version: AUTH_STORE_VERSION,
    profiles: Object.fromEntries(
      providers.map((provider) => [`${provider}:default`, { type: "api_key" as const, provider, key: "test-key" }]), // secret-scan-ok
    ),
  });
  clearRuntimeAuthProfileStoreSnapshots();
}

export function makeReplyConfig(home: string) {
  seedReplyRouting(home);
  return {
    agents: {
      defaults: {
        workspace: path.join(home, "player-one"),
      },
    },
    channels: {
      whatsapp: {
        allowFrom: ["*"],
      },
    },
    session: { store: path.join(home, "sessions.json") },
  };
}
