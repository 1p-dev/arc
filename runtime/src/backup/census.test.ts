import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pendingA2aSharedAvatarKey } from "../a2a/profile/avatar-store.js";
import { a2aPeerAuthorAvatarKey } from "../a2a/profile/peer-picture.js";
import { INSTANCE_BOUND_CONFIG_PATHS, isInstanceBoundConfigPath } from "../canon/instance-bound-config.js";
import { resolvePlayerOneConfigHome, resolvePlayerOneStateDir } from "../canon/paths.js";
import { PlayerOneSchema } from "../config/zod-schema.js";
import { contactAvatarKey, isContactAvatarKey } from "../flowdown/runtime/contact-avatar-key.js";
import { RETIRED_REGISTRY_TABLES } from "../migrations/2026-10-09-ui-cards-recipes.js";
import { PLAYER_ONE_MIGRATIONS } from "../migrations/registry.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { resolveConfigDir } from "../utils.js";
import {
  CENSUS,
  CENSUS_BOOT_DEFAULTS,
  CENSUS_BY_KEY,
  bootDefaultKey,
  censusConfigEntry,
  censusHasEntriesBelow,
  censusTableEntry,
  isCustomerContentArchivePath,
  resolveCensusPathOwner,
  ROW_DUMP_DATABASE_PATHS,
  type CensusPathCandidate,
} from "./census.js";
import {
  censusKey,
  instanceArchivePath,
  rowDumpArchivePath,
  type InstanceBundle,
  type InstanceRoot,
  type RowDumpDatabase,
} from "./full-contracts.js";
import { hasPacker } from "./pack.js";
import { bundleCensusProblems } from "./restore-census.js";
import { isSystemStoreEntry } from "./token-scan.js";

// The census is the allow-list that keeps a full backup complete. These tests
// enumerate the stores a real instance has -- every top-level entry of the
// three roots in each boot-matrix fixture and in a freshly booted tenant, every
// entry under `state/agents/<id>/`, every database the SQLite write census
// knows, every table of the two databases owned table by table, and every
// top-level config key -- and fail when one has no owner. Adding a store is one
// census line; forgetting it is a red build, not a backup that quietly leaves
// the customer's data behind.

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const FIXTURES_SCRIPT = path.join(repoRoot, "scripts", "boot-matrix", "lib", "fixtures.mjs");
const WRITE_CENSUS_TEST = path.join(repoRoot, "runtime", "src", "player-one-db", "sqlite-write-census.test.ts");
const FRESH_TREE = JSON.parse(fs.readFileSync(path.join(here, "census-fresh-tree.json"), "utf8")) as {
  state: string[];
  stateAgentsDir: string[];
  stateAgentEntries: string[];
  home: string[];
  homeAgentEntries: string[];
};

type Roots = Record<InstanceRoot, string>;

let scratch = "";

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "census-test-"));
});

afterAll(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** Every root that is the directory `dir` on this layout, so an entry is looked up under each. */
function rootsAt(roots: Roots, dir: string): InstanceRoot[] {
  const real = (candidate: string) => (fs.existsSync(candidate) ? fs.realpathSync(candidate) : path.resolve(candidate));
  return (["state", "home", "cfg"] as const).filter((root) => real(roots[root]) === real(dir));
}

function ownerOf(roots: InstanceRoot[], relPath: string) {
  return resolveCensusPathOwner(roots.map((root): CensusPathCandidate => ({ root, path: relPath })));
}

/** The top-level entries of each distinct root, and every entry under `<root>/agents/<id>/`, that have no owner. */
function unownedEntries(roots: Roots): string[] {
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const root of ["state", "home", "cfg"] as const) {
    const dir = roots[root];
    if (!fs.existsSync(dir)) {
      continue;
    }
    const real = fs.realpathSync(dir);
    if (seen.has(real)) {
      continue;
    }
    seen.add(real);
    const sharing = rootsAt(roots, dir);
    for (const name of fs.readdirSync(dir)) {
      if (!ownerOf(sharing, name)) {
        missing.push(`${sharing.join("+")}:${name}`);
      }
    }
    const agentsDir = path.join(dir, "agents");
    if (!fs.existsSync(agentsDir)) {
      continue;
    }
    for (const id of fs.readdirSync(agentsDir)) {
      const agentDir = path.join(agentsDir, id);
      if (!fs.statSync(agentDir).isDirectory()) {
        continue;
      }
      for (const name of fs.readdirSync(agentDir)) {
        if (!ownerOf(sharing, `agents/${id}/${name}`)) {
          missing.push(`${sharing.join("+")}:agents/${id}/${name}`);
        }
      }
    }
  }
  return missing;
}

const fixtureCache = new Map<string, Roots>();

/** Builds a boot-matrix fixture (once) and resolves its roots through the canon, as the image would. */
function fixtureRoots(shape: string): Roots {
  const cached = fixtureCache.get(shape);
  if (cached) {
    return cached;
  }
  const fixture = path.join(scratch, shape);
  execFileSync(process.execPath, [FIXTURES_SCRIPT, shape, fixture], { stdio: "ignore" });
  let env: NodeJS.ProcessEnv;
  if (shape === "tenant171" || shape === "tenant-fresh") {
    // The chart mounts the fixture's home at /home/node/.1p and pins the
    // state dir; a link under a synthetic HOME stands in for the mount.
    const nodeHome = path.join(scratch, `${shape}-node-home`);
    fs.mkdirSync(nodeHome, { recursive: true });
    fs.symlinkSync(path.join(fixture, "home"), path.join(nodeHome, ".1p"));
    env = { HOME: nodeHome, PLAYER_ONE_STATE_DIR: path.join(fixture, "state") };
  } else {
    env = { HOME: path.join(fixture, "home") };
  }
  const homedir = () => env.HOME ?? "";
  const roots = {
    state: resolvePlayerOneStateDir(env),
    home: resolvePlayerOneConfigHome(env, homedir),
    cfg: resolveConfigDir(env, homedir),
  };
  fixtureCache.set(shape, roots);
  return roots;
}

/** A name from the fresh-tree listing as a concrete name: `*` stands for any text. */
function concrete(name: string): string {
  return name.replaceAll("*", "x");
}

/** The database labels of the SQLite write census (`SQLITE_CONNECTIONS`), read from its source. */
function writeCensusDatabaseLabels(): string[] {
  const source = fs.readFileSync(WRITE_CENSUS_TEST, "utf8");
  const start = source.indexOf("const SQLITE_CONNECTIONS");
  const end = source.indexOf("const SQLITE_WRITE_MODULES");
  expect(start, "SQLITE_CONNECTIONS moved; the census reads it").toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const block = source.slice(start, end);
  return [...new Set([...block.matchAll(/\bfile:\s*"([^"]+)"/g)].map((match) => match[1]))].toSorted();
}

/**
 * Where each database the write census names lives, as a path the census must
 * own. Null for a private copy that is no store of its own. A new database in
 * the write census fails here until it is placed and owned.
 */
const DATABASE_LOCATIONS: Record<string, CensusPathCandidate | null> = {
  "<auth profile>.lock": { root: "state", path: "agents/main/auth-profiles.json.lock.sqlite" },
  "1p.db": { root: "state", path: "1p.db" },
  "journal.db": { root: "state", path: "journal.db" },
  "orchestration.db": { root: "state", path: "jobs/orchestration.db" },
  "phone-lines.db": { root: "state", path: "phone-lines.db" },
  "providers.db": { root: "state", path: "providers.db" },
  "resource-monitor/history.db": { root: "state", path: "resource-monitor/history.db" },
  "routing.db": { root: "state", path: "routing.db" },
  "sessions.db": { root: "state", path: "sessions.db" },
  "team-chat.db": { root: "state", path: "team-chat.db" },
  "usage.db": { root: "state", path: "usage.db" },
  "vault.db": { root: "state", path: "vault.db" },
  "<any live store> (source)": null,
  "<private snapshot copy>": null,
  // The restore hold's `:memory:` database, which lives and dies inside one call.
  "<private in-memory scratch>": null,
  // The restore's staged snapshot under `.restore/<importId>/`, which the boot
  // step moves into place as phone-lines.db.
  "a full restore's staged copy of phone-lines.db": null,
  // The same for providers.db: `keepTargetProviderMetaKey` puts this install's Player One AI plan marker on it.
  "a full restore's staged copy of providers.db": null,
};

describe("the census names one owner for every store", () => {
  it("has one entry per store", () => {
    const keys = CENSUS.map((entry) => censusKey(entry.store));
    const duplicates = keys.filter((key, index) => keys.indexOf(key) !== index);
    expect(duplicates).toEqual([]);
    expect(CENSUS_BY_KEY.size).toBe(CENSUS.length);
  });

  it("names only registered packers", () => {
    const unregistered = CENSUS.flatMap((entry) =>
      entry.owner === "packer" && !hasPacker(entry.packer) ? [censusKey(entry.store)] : [],
    );
    expect(unregistered).toEqual([]);
  });

  it("gives every entry a reason and a safe path", () => {
    for (const entry of CENSUS) {
      expect(entry.reason.trim(), censusKey(entry.store)).not.toBe("");
      if (entry.store.kind === "path") {
        const segments = entry.store.path.split("/");
        expect(
          segments.every((segment) => segment !== "" && segment !== "." && segment !== ".." && !segment.includes("\\")),
          censusKey(entry.store),
        ).toBe(true);
      }
      if (entry.store.kind === "table") {
        expect(Object.keys(ROW_DUMP_DATABASE_PATHS)).toContain(entry.store.database);
      }
      if (entry.owner === "instance" && entry.snapshot) {
        expect(entry.store.kind, censusKey(entry.store)).toBe("path");
      }
      if (entry.owner === "instance" && entry.filter) {
        expect(entry.store.kind, censusKey(entry.store)).toBe("table");
      }
    }
  });

  it.each(["tenant171", "tenant-fresh", "fresh", "baremetal"])(
    "owns every top-level entry of the %s boot-matrix fixture",
    (shape) => {
      expect(unownedEntries(fixtureRoots(shape))).toEqual([]);
    },
  );

  it("owns every top-level entry of a freshly booted tenant", () => {
    const missing = [
      ...FRESH_TREE.state.filter((name) => !ownerOf(["state", "cfg"], concrete(name))).map((name) => `state:${name}`),
      ...FRESH_TREE.stateAgentsDir
        .filter((name) => !ownerOf(["state", "cfg"], `agents/${concrete(name)}`))
        .map((name) => `state:agents/${name}`),
      ...FRESH_TREE.stateAgentEntries
        .filter((name) => !ownerOf(["state", "cfg"], `agents/main/${concrete(name)}`))
        .map((name) => `state:agents/<id>/${name}`),
      ...FRESH_TREE.home.filter((name) => !ownerOf(["home"], concrete(name))).map((name) => `home:${name}`),
      ...FRESH_TREE.homeAgentEntries
        .filter((name) => !ownerOf(["home"], `agents/default/${concrete(name)}`))
        .map((name) => `home:agents/<id>/${name}`),
    ];
    expect(missing).toEqual([]);
  });

  it("places and owns every database the SQLite write census knows", () => {
    const labels = writeCensusDatabaseLabels();
    expect(labels.filter((label) => !(label in DATABASE_LOCATIONS))).toEqual([]);
    for (const label of labels) {
      const location = DATABASE_LOCATIONS[label];
      if (location) {
        expect(resolveCensusPathOwner([location]), label).not.toBeNull();
      }
    }
  });

  it("owns a row-dump database table by table, and each whole database by its file", () => {
    for (const [database, relPath] of Object.entries(ROW_DUMP_DATABASE_PATHS)) {
      const owner = ownerOf(["state"], relPath);
      expect(owner?.owner, database).toBe("leave");
      expect(CENSUS.some((entry) => entry.store.kind === "table" && entry.store.database === database)).toBe(true);
    }
    for (const entry of CENSUS) {
      if (entry.store.kind === "table" && entry.owner !== "instance") {
        expect("filter" in entry && entry.filter, censusKey(entry.store)).toBeFalsy();
      }
    }
  });

  it("owns every top-level config key the schema or a fixture knows", () => {
    const shape = (PlayerOneSchema as unknown as { shape?: Record<string, unknown> }).shape;
    const schemaKeys = Object.keys(
      shape ??
        (PlayerOneSchema as unknown as { _def: { schema: { shape: Record<string, unknown> } } })._def.schema.shape,
    );
    expect(schemaKeys.length).toBeGreaterThan(20);
    const fixtureKeys = ["tenant171", "baremetal"].flatMap((shapeName) => {
      const config = path.join(fixtureRoots(shapeName).state, "1p.json");
      return fs.existsSync(config) ? Object.keys(JSON.parse(fs.readFileSync(config, "utf8")) as object) : [];
    });
    const seed = Object.keys(JSON.parse(fs.readFileSync(path.join(repoRoot, "deploy", "1p.json"), "utf8")) as object);
    const missing = [...new Set([...schemaKeys, ...fixtureKeys, ...seed])].filter((key) => !censusConfigEntry(key));
    expect(missing).toEqual([]);
  });

  it("keeps on the target exactly the top-level config keys the canon calls instance-bound", () => {
    const keepTarget = CENSUS.flatMap((entry) =>
      entry.store.kind === "configKey" && entry.owner === "keepTarget" ? [entry.store.key] : [],
    ).toSorted();
    const bound = INSTANCE_BOUND_CONFIG_PATHS.filter((configPath) => !configPath.includes(".")).toSorted();
    expect(keepTarget).toEqual(bound);
    for (const entry of CENSUS) {
      if (entry.store.kind === "configKey" && entry.owner === "instance") {
        expect(isInstanceBoundConfigPath(entry.store.key), entry.store.key).toBe(false);
      }
    }
  });
});

describe("the census owns every table of the row-dump databases", () => {
  let dir = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "census-tables-"));
    setOrchestrationDbPathForTests(path.join(dir, "orchestration.db"));
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
  });

  afterEach(() => {
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /**
   * What boot adds to 1p.db beyond player-one-db's own schema: the tables the
   * schema migrations create (the cards' `ui_instances`, and the registry's
   * tables the recipes migration drops). Without them a table made by a migration is never seen here,
   * which is how those six went uncensused.
   */
  function bootSchemaMigrations(database: RowDumpDatabase): void {
    if (database !== "1p.db") {
      return;
    }
    const db = getPlayerOneDb();
    for (const migration of PLAYER_ONE_MIGRATIONS) {
      if (migration.kind === "schema") {
        migration.run({ db, log: { info() {}, warn() {} } });
      }
    }
  }

  function tablesOf(database: RowDumpDatabase): string[] {
    bootSchemaMigrations(database);
    const db = database === "1p.db" ? getPlayerOneDb() : getOrchestrationDb();
    const rows = db
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name",
      )
      .all() as Array<{ name: string; sql: string | null }>;
    // A virtual table's shadow tables (`<name>_data`, `<name>_idx`, ...) are its
    // index's internals: the census names the virtual table, never them.
    const virtual = rows.filter((row) => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql ?? "")).map((row) => row.name);
    return rows
      .filter((row) => !virtual.some((name) => row.name !== name && row.name.startsWith(`${name}_`)))
      .map((row) => row.name);
  }

  it.each(["1p.db", "orchestration.db"] as const)("%s: every table has one entry, every entry a table", (database) => {
    const tables = tablesOf(database);
    expect(tables.length).toBeGreaterThan(10);
    expect(tables.filter((table) => !censusTableEntry(database, table))).toEqual([]);
    // An entry that carries a table must name a real one. A `leave` entry may
    // come before its table does (a lane's registry ahead of its schema); it
    // carries nothing either way.
    const named = CENSUS.flatMap((entry) =>
      entry.store.kind === "table" && entry.store.database === database && entry.owner !== "leave"
        ? [entry.store.table]
        : [],
    );
    expect(named.filter((table) => !tables.includes(table))).toEqual([]);
  });

  it("sees the cards' table the boot migrations make, and none of the registry's tables the recipes migration drops (ui-cards DECISIONS 60)", () => {
    const tables = tablesOf("1p.db");
    expect(tables).toContain("ui_instances");
    expect(censusTableEntry("1p.db", "ui_instances")).toMatchObject({ owner: "rebuild" });
    const retired = new Set<string>(RETIRED_REGISTRY_TABLES);
    expect(tables.filter((table) => retired.has(table))).toEqual([]);
    expect(CENSUS.filter((entry) => entry.store.kind === "table" && retired.has(entry.store.table))).toEqual([]);
  });

  it("names as a boot default every row a new orchestration.db seeds where a packer lists", () => {
    // The fresh check calls an instance in use for anything beyond the boot
    // defaults, so a schema seed missing here makes every instance not fresh.
    const db = getOrchestrationDb();
    const ids = (table: string, column = "id") =>
      (db.prepare(`SELECT ${column} AS id FROM ${table}`).all() as Array<{ id: string }>).map((row) => row.id);
    expect(ids("contact_lists").filter((id) => bootDefaultKey("contactList", id) === null)).toEqual([]);
    expect(ids("contact_lists")).toContain("list_main");
    expect(ids("memory_systems", "slug").filter((id) => bootDefaultKey("memorySystem", id) === null)).toEqual([]);
    for (const table of ["workspaces", "jobs", "flow_providers"]) {
      expect(ids(table), table).toEqual([]);
    }
  });

  it("keeps the hosted-site registry secret: a site's id is its access link", () => {
    expect(ownerOf(["state"], "site-mounts.json")).toMatchObject({ owner: "instance", secret: true });
  });

  it("keeps the secrets config key secret: a secret provider can run a program on the target", () => {
    expect(censusConfigEntry("secrets")).toMatchObject({ owner: "instance", secret: true });
  });

  it("keeps the env config key secret: every value in it is a secret, as in state/.env", () => {
    expect(censusConfigEntry("env")).toMatchObject({ owner: "instance", secret: true });
  });

  it("moves the signed-request destinations only with secrets: each is approval to sign as the instance", () => {
    expect(censusConfigEntry("signedRequests")).toMatchObject({ owner: "instance", secret: true });
  });

  it("keeps the webhook tables secret: a path-mode name or a registration without a signing secret is a credential", () => {
    for (const table of ["webhook_endpoints", "webhook_registrations"]) {
      expect(censusTableEntry("orchestration.db", table), table).toMatchObject({ owner: "instance", secret: true });
    }
  });

  it("filters contacts to those whose list is gone, and the filter is valid SQL", () => {
    const db = getOrchestrationDb();
    for (const table of ["contacts", "contact_channels"]) {
      const entry = censusTableEntry("orchestration.db", table);
      expect(entry?.owner).toBe("instance");
      const filter = entry?.owner === "instance" ? entry.filter : undefined;
      expect(filter).toBeTruthy();
      expect(() => db.prepare(`SELECT count(*) FROM "${table}" WHERE ${filter}`).get()).not.toThrow();
    }
  });
});

describe("the most specific census entry decides", () => {
  it("carries allow-lists from the secret credentials folder", () => {
    expect(ownerOf(["state"], "credentials/telegram-allowFrom.json")).toMatchObject({
      owner: "instance",
      secret: false,
    });
    expect(ownerOf(["state"], "credentials/whatsapp/default/creds.json")).toMatchObject({
      owner: "instance",
      secret: true,
    });
    expect(ownerOf(["state"], "credentials/gateway-cli-token")?.owner).toBe("keepTarget");
  });

  it("keeps every Matrix key store secret, per account and from before per-account storage", () => {
    const account = "matrix/accounts/default/server__user/tokenhash";
    for (const store of [
      `${account}/crypto/store.db`,
      `${account}/crypto-idb-snapshot.json`,
      `${account}/recovery-key.json`,
      "matrix/crypto",
      "matrix/crypto/store.db",
      "matrix/crypto-idb-snapshot.json",
    ]) {
      expect(ownerOf(["state"], store), store).toMatchObject({ owner: "instance", secret: true });
    }
    // Sync state is not a key.
    for (const store of [`${account}/bot-storage.json`, "matrix/bot-storage.json"]) {
      expect(ownerOf(["state"], store), store).toMatchObject({ owner: "instance", secret: false });
    }
  });

  it("leaves outstanding run-notice URL files behind", () => {
    expect(ownerOf(["state"], "run-notices")?.owner).toBe("leave");
    expect(ownerOf(["state"], "run-notices/whk_abc.url")?.owner).toBe("leave");
  });

  it("splits the scheduler's folder between the task packer, the instance and nothing", () => {
    expect(ownerOf(["cfg"], "cron/jobs.json")).toMatchObject({ owner: "packer", packer: "scheduledTask" });
    expect(ownerOf(["cfg"], "cron/runs/abc.jsonl")?.owner).toBe("instance");
    expect(ownerOf(["cfg"], "cron/jobs.json.bak")?.owner).toBe("leave");
    expect(censusHasEntriesBelow([{ root: "cfg", path: "cron" }])).toBe(true);
    expect(censusHasEntriesBelow([{ root: "cfg", path: "cron/runs" }])).toBe(false);
  });

  it("leaves Chromium's caches and downloads behind, and carries a browser profile's own state with secrets", () => {
    const profile = "browser/player-one/user-data";
    for (const kept of [
      "Local State",
      "Default/Cookies",
      "Default/Login Data",
      "Default/Local Storage/leveldb/000003.log",
      "Default/Service Worker/CacheStorage/abc/index",
      "Profile 1/Preferences",
    ]) {
      expect(ownerOf(["cfg"], `${profile}/${kept}`), kept).toMatchObject({ owner: "instance", secret: true });
    }
    for (const left of [
      "OptGuideOnDeviceModel/2025.6.30.1229/weights.bin",
      "component_crx_cache/abc_1.crx3",
      "GrShaderCache/data_0",
      "Default/Cache/Cache_Data/f_000001",
      "Profile 1/Code Cache/js/index",
      "Default/Service Worker/ScriptCache/index",
    ]) {
      expect(ownerOf(["cfg"], `${profile}/${left}`)?.owner, left).toBe("leave");
    }
    // The walk looks inside the profile and each profile folder, so the deeper entries can decide.
    expect(censusHasEntriesBelow([{ root: "cfg", path: profile }])).toBe(true);
    expect(censusHasEntriesBelow([{ root: "cfg", path: `${profile}/Default` }])).toBe(true);
    expect(censusHasEntriesBelow([{ root: "cfg", path: `${profile}/Default/IndexedDB` }])).toBe(false);
  });

  it("on bare metal, where the three roots are one directory, lets the deeper entry win", () => {
    const all: InstanceRoot[] = ["state", "home", "cfg"];
    expect(ownerOf(all, "agents/default/agent/auth-profiles.json")).toMatchObject({ owner: "instance", secret: false });
    expect(ownerOf(all, "agents/default/agent/auth-profiles.arc.json")).toMatchObject({
      owner: "rebuild",
      secret: false,
    });
    expect(ownerOf(all, "agents/main/agent")?.owner).toBe("keepTarget");
    expect(ownerOf(all, "workspaces")).toMatchObject({ owner: "packer", packer: "workspace" });
    expect(ownerOf(all, "extensions")?.owner).toBe("instance");
  });

  it("leaves an unknown top-level entry unowned, so the packer lists it", () => {
    expect(ownerOf(["state"], "a-store-nobody-named")).toBeNull();
  });

  // Operator ruling, 2026-10-27: card pictures travel with backups. One rule
  // (`isContactAvatarKey`) splits the shared picture store, and the census
  // must agree with it file by file.
  it("gives a contact's own picture to its contact list and keeps every cached picture on the target", () => {
    const contact = contactAvatarKey("contact_01JABCDEF");
    for (const name of [`${contact}.png`, `${contact}.jpg`, `${contact}.webp`, `${contact}.version`]) {
      expect(isContactAvatarKey(name), name).toBe(true);
      expect(ownerOf(["state"], `a2a/shared-avatars/${name}`), name).toMatchObject({
        owner: "packer",
        packer: "contactList",
      });
    }
    const caches = [
      `${a2aPeerAuthorAvatarKey("peer-1", "/__a2a__/share/t/picture")}.png`,
      `${pendingA2aSharedAvatarKey("0123456789abcdef")}.png`,
      // An imported agent's copy from before cards, under its local agent id.
      "writer.png",
      "writer.version",
    ];
    for (const name of caches) {
      expect(isContactAvatarKey(name), name).toBe(false);
      expect(ownerOf(["state"], `a2a/shared-avatars/${name}`)?.owner, name).toBe("keepTarget");
    }
    expect(ownerOf(["state"], "a2a/shared-avatars")?.owner).toBe("keepTarget");
    // The walk looks inside the store, so each file's own entry decides.
    expect(censusHasEntriesBelow([{ root: "state", path: "a2a/shared-avatars" }])).toBe(true);
  });

  it("gives a chat's own picture store to the chat packer, never to the instance part", () => {
    expect(ownerOf(["state"], "chat-pictures")).toMatchObject({ owner: "packer", packer: "chat" });
    expect(ownerOf(["state"], `chat-pictures/${"a".repeat(48)}.webp`)).toMatchObject({
      owner: "packer",
      packer: "chat",
    });
  });
});

describe("the customer's own content in the instance part", () => {
  // A credential's shape in a system store fails a secrets-off backup; in the
  // customer's own content it is a warning (ruled 2026-10-01). Which is which
  // is read from the archive path, so a path that is not exactly what the
  // packer writes must read as a system store.
  it("names hosted sites and plugins' and hooks' vendored packages, and no store the runtime writes", () => {
    const content = CENSUS.filter((entry) => entry.owner === "instance" && entry.customerContent === true)
      .map((entry) => censusKey(entry.store))
      .toSorted();
    expect(content).toEqual([
      "path:cfg:extensions/*/node_modules",
      "path:cfg:hooks/*/node_modules",
      "path:state:canvas",
    ]);
    for (const entry of CENSUS) {
      if (entry.owner === "instance" && entry.customerContent) {
        // Content is never also a secret store or a database snapshot.
        expect(entry.secret, censusKey(entry.store)).toBe(false);
        expect(entry.snapshot ?? false, censusKey(entry.store)).toBe(false);
      }
    }
  });

  it("reads a hosted site's files and vendored packages as the customer's, at any depth, once the packer vouches for the file", () => {
    for (const archivePath of [
      "instance/files/state/canvas/assets/index-0D45E3IL.js",
      "instance/files/state/canvas/index.html",
      "instance/files/cfg/extensions/acme/node_modules/left-pad/index.js",
      "instance/files/cfg/extensions/acme/node_modules/@scope/pkg/dist/x.js",
      "instance/files/cfg/hooks/greeter/node_modules/dep/index.js",
    ]) {
      expect(isCustomerContentArchivePath(archivePath), archivePath).toBe(true);
      expect(isSystemStoreEntry(archivePath, "verified"), archivePath).toBe(false);
      // The name alone is not enough: a file the packer did not vouch for is a system store.
      expect(isSystemStoreEntry(archivePath), archivePath).toBe(true);
    }
  });

  it("reads every other instance path as a system store, hostile and malformed paths included", () => {
    for (const archivePath of [
      // System stores beside the content, and the other kinds of entry.
      "instance/files/state/telegram/notes.txt",
      "instance/files/state/dynamic-tools/fetcher/definition.json",
      // A plugin's and a hook's own code and state, beside their vendored packages.
      "instance/files/cfg/extensions/acme/index.js",
      "instance/files/cfg/extensions/acme/plugin-state.json",
      "instance/files/cfg/extensions/acme/dist/node_modules.js",
      "instance/files/cfg/hooks/greeter/handler.ts",
      "instance/files/cfg/hooks/greeter/HOOK.md",
      "instance/files/cfg/hooks/node_modules/dep/index.js",
      "instance/files/state/branding/manifest.json",
      "instance/files/cfg/cron/runs/job.jsonl",
      "instance/config.json",
      "instance/instance.json",
      "instance/rows/1p.db/ui_preferences.jsonl",
      "instance/databases/state/usage.db",
      "instance/vault/items.jsonl",
      // The same names under the secrets folder, another root, or the wrong case.
      "instance/secrets/files/state/canvas/index.js",
      "instance/files/home/canvas/index.js", // identity-scan-ok: backup archive root path, not a Linux user home
      "instance/files/state/Canvas/index.js",
      "instance/files/state/canvas-old/index.js",
      "instance/files/state/extensions/acme/index.js",
      // Traversal, empty and dot segments, separators and a root the census does not know.
      "instance/files/state/canvas/../telegram/notes.txt",
      "instance/files/state/canvas/./index.js",
      "instance/files/state//canvas/index.js",
      "instance/files/state/canvas\\..\\telegram\\notes.txt",
      "instance/files/state/canvas/index.js\0",
      "instance/files//state/canvas/index.js",
      "instance/files/../files/state/canvas/index.js",
      "instance/files/nowhere/canvas/index.js",
      "instance/files/state",
      "instance/files/",
    ]) {
      expect(isCustomerContentArchivePath(archivePath), archivePath).toBe(false);
      expect(isSystemStoreEntry(archivePath, "verified"), archivePath).toBe(true);
    }
    // Outside the instance part, everything is the customer's own.
    expect(isSystemStoreEntry("workspaces/ws1/files/notes.md")).toBe(false);
    expect(isSystemStoreEntry("/instance/files/state/telegram/notes.txt")).toBe(false);
  });
});

describe("boot defaults", () => {
  it("key one boot default the same on two instances, whatever id each gave it", () => {
    const general = (id: string) => bootDefaultKey("workspace", id, { slug: id, agentId: "general", kind: "agent" });
    expect(general("ws_on_alpha")).toBe("workspace:ownerAgent:general");
    expect(general("ws_on_beta")).toBe(general("ws_on_alpha"));
    expect(bootDefaultKey("workspace", "ws_x", { slug: "default", agentId: null, kind: "workspace" })).toBe(
      "workspace:slug:default",
    );
    // An agent's Workspace that is not its own is no boot default, nor is an operator's.
    expect(bootDefaultKey("workspace", "ws_y", { slug: "notes", agentId: "general", kind: "workspace" })).toBeNull();
    expect(bootDefaultKey("agent", "eira")).toBeNull();
  });

  // The battery at c0c884312e (22 Nov 2026): every new instance seeds Claude Code and Codex, and the fresh check
  // counted them and their homes as the operator's, so a full restore into a fresh instance was refused.
  it("take the seeded harness agents and their homes, and no other harness agent", () => {
    expect(bootDefaultKey("agent", "claude")).toBe("agent:id:claude");
    expect(bootDefaultKey("agent", "codex")).toBe("agent:id:codex");
    expect(bootDefaultKey("workspace", "ws_c", { slug: "claude", agentId: "claude", kind: "agent" })).toBe(
      "workspace:ownerAgent:claude",
    );
    expect(bootDefaultKey("workspace", "ws_x", { slug: "codex", agentId: "codex", kind: "agent" })).toBe(
      "workspace:ownerAgent:codex",
    );
    // A harness agent the operator made is theirs.
    expect(bootDefaultKey("agent", "robin")).toBeNull();
    expect(bootDefaultKey("workspace", "ws_r", { slug: "robin", agentId: "robin", kind: "agent" })).toBeNull();
  });

  it("name agents, their workspaces and the core Memory Spaces", () => {
    const agents = CENSUS_BOOT_DEFAULTS.filter((item) => item.entityType === "agent").map((item) => item.id);
    expect(agents).toEqual(expect.arrayContaining(["main", "general", "coordinator", "engram", "passthrough"]));
    expect(CENSUS_BOOT_DEFAULTS).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entityType: "workspace", by: "slug", id: "default" }),
        expect.objectContaining({ entityType: "workspace", by: "ownerAgent", id: "main" }),
        expect.objectContaining({ entityType: "memorySystem", by: "slug", id: "main-mem" }),
        expect.objectContaining({ entityType: "contactList", by: "id", id: "list_main" }),
      ]),
    );
    for (const item of CENSUS_BOOT_DEFAULTS) {
      expect(hasPacker(item.entityType), item.entityType).toBe(true);
      expect(item.reason.trim()).not.toBe("");
    }
  });
});

describe("a restore writes only what the census gives the instance part", () => {
  const k8s = { state: "/data/state", home: "/home/node/.1p", cfg: "state" as const };

  function file(root: InstanceRoot, relPath: string, secret = false): InstanceBundle["files"][number] {
    const entry = resolveCensusPathOwner([{ root, path: relPath }]);
    return {
      censusKey: entry ? censusKey(entry.store) : "none",
      root,
      path: relPath,
      archivePath: instanceArchivePath("files", root, relPath, secret),
      bytes: 1,
      sha256: "x",
      mode: null,
      secret,
    };
  }

  function bundle(edit: (value: InstanceBundle) => void = () => {}): InstanceBundle {
    const value: InstanceBundle = {
      bundleVersion: 1,
      sourceRuntimeVersion: "0.3.300",
      sourceRoots: { state: "/data/state", home: "/home/node/.1p", cfg: "state" },
      includesSecrets: false,
      configKeys: ["ui", "channels"],
      files: [file("state", "branding/logo.png"), file("cfg", "hooks/notify/handler.js")],
      databases: [
        {
          censusKey: "path:state:usage.db",
          root: "state",
          path: "usage.db",
          archivePath: instanceArchivePath("databases", "state", "usage.db", false),
          bytes: 1,
          sha256: "x",
          userVersion: 0,
        },
      ],
      rows: [
        {
          censusKey: "table:1p.db:ui_preferences",
          database: "1p.db",
          table: "ui_preferences",
          archivePath: rowDumpArchivePath("1p.db", "ui_preferences", false),
          columns: [],
          rowCount: 0,
          sha256: "x",
          filter: null,
          secret: false,
        },
      ],
      vault: null,
      omitted: { vaultItems: [], secretStores: [] },
      unclassified: [],
      sourceA2aOrigin: null,
    };
    edit(value);
    return value;
  }

  it("accepts a bundle of carried stores", () => {
    expect(bundleCensusProblems(bundle(), k8s)).toEqual([]);
  });

  it.each([
    ["the device pairings", "state", "devices/paired.json"],
    ["the gateway's own CLI token", "state", "credentials/gateway-cli-token"],
    ["the peers' pictures the target keeps", "state", "a2a/shared-avatars/peer.png"],
    [
      "a contact's picture, which travels only with its contact",
      "state",
      `a2a/shared-avatars/${contactAvatarKey("contact_01JABCDEF")}.png`,
    ],
    ["the vault key ring", "state", "vault-keys/ring.json"],
    ["the vault store as a file", "state", "vault.db"],
    ["the live config", "state", "1p.json"],
    ["a store nobody named", "state", "mystery/data.json"],
    ["a database as a file", "state", "usage.db"],
    ["the gateway's TLS", "cfg", "gateway/tls/key.pem"],
    ["the retired runtime principals' keys", "state", "runtime-principals/keys/p1"],
  ] as const)("refuses %s", (_label, root, relPath) => {
    const problems = bundleCensusProblems(
      bundle((value) => {
        value.files.push(file(root, relPath));
      }),
      k8s,
    );
    expect(problems.join("\n")).toContain(relPath);
  });

  it("the A2A identity and the share link secret restore only from a backup with secrets (sharing ruling 7)", () => {
    const keys = [file("state", "a2a/identity.json", true), file("state", "sharing/link-secret", true)];
    expect(keys.map((carried) => carried.censusKey)).toEqual([
      "path:state:a2a/identity.json",
      "path:state:sharing/link-secret",
    ]);
    const unticked = bundleCensusProblems(
      bundle((value) => {
        value.files.push(...keys);
      }),
      k8s,
    );
    expect(unticked).toHaveLength(2);
    expect(unticked.join("\n")).toContain("secrets were not included");
    const ticked = bundle((value) => {
      value.includesSecrets = true;
      value.files.push(...keys);
    });
    expect(bundleCensusProblems(ticked, k8s)).toEqual([]);
  });

  it("refuses a secret store, a secret table and vault items when the backup says secrets were not included", () => {
    const problems = bundleCensusProblems(
      bundle((value) => {
        value.files.push(file("state", "credentials/whatsapp/creds.json", true));
        value.rows.push({
          censusKey: "table:1p.db:api_keys",
          database: "1p.db",
          table: "api_keys",
          archivePath: rowDumpArchivePath("1p.db", "api_keys", true),
          columns: [],
          rowCount: 1,
          sha256: "x",
          filter: null,
          secret: true,
        });
        value.vault = { archivePath: "instance/vault/items.jsonl", itemCount: 1, sha256: "x" };
      }),
      k8s,
    );
    expect(problems).toHaveLength(3);
    const ticked = bundle((value) => {
      value.includesSecrets = true;
      value.files.push(file("state", "credentials/whatsapp/creds.json", true));
    });
    expect(bundleCensusProblems(ticked, k8s)).toEqual([]);
  });

  it("refuses rows for a table it keeps, a database no dump reads, and a snapshot it does not take", () => {
    const problems = bundleCensusProblems(
      bundle((value) => {
        value.rows.push({ ...value.rows[0], censusKey: "table:1p.db:player_one_meta", table: "player_one_meta" });
        value.rows.push({ ...value.rows[0], database: "sessions.db" as RowDumpDatabase });
        value.databases.push({ ...value.databases[0], censusKey: "path:state:1p.db", path: "1p.db" });
      }),
      k8s,
    );
    expect(problems).toHaveLength(3);
  });

  it("refuses the secrets config key and the hosted-site registry when the backup says secrets were not included", () => {
    const problems = bundleCensusProblems(
      bundle((value) => {
        value.configKeys.push("secrets");
        value.files.push(file("state", "site-mounts.json", true));
      }),
      k8s,
    );
    expect(problems).toEqual([
      expect.stringContaining("site-mounts.json is a secret store"),
      "config: secrets is secret: it travels only in a backup with secrets, and the backup says secrets were not included",
    ]);
    const ticked = bundle((value) => {
      value.includesSecrets = true;
      value.configKeys.push("secrets");
      value.files.push(file("state", "site-mounts.json", true));
    });
    expect(bundleCensusProblems(ticked, k8s)).toEqual([]);
  });

  it("refuses the env config key from a backup without secrets, naming why", () => {
    const problems = bundleCensusProblems(
      bundle((value) => {
        value.configKeys.push("env");
      }),
      k8s,
    );
    expect(problems).toEqual([
      "config: env is secret: it travels only in a backup with secrets, and the backup says secrets were not included",
    ]);
    const ticked = bundle((value) => {
      value.includesSecrets = true;
      value.configKeys.push("env");
    });
    expect(bundleCensusProblems(ticked, k8s)).toEqual([]);
  });

  it("names the reason plainly, once per store, for an earlier backup that carried a browser's caches", () => {
    const profile = "browser/player-one/user-data";
    const problems = bundleCensusProblems(
      bundle((value) => {
        value.includesSecrets = true;
        // The profile's own state is restored as before.
        value.files.push(file("cfg", `${profile}/Default/Cookies`, true));
        for (const name of ["weights.bin", "manifest.json", "adapter.bin"]) {
          value.files.push(file("cfg", `${profile}/OptGuideOnDeviceModel/2025.6.30.1229/${name}`, true));
        }
        value.files.push(file("cfg", `${profile}/Default/Cache/Cache_Data/f_000001`, true));
      }),
      k8s,
    );
    expect(problems).toEqual([
      `file: this backup holds 3 files under cfg:browser/*/user-data/OptGuideOnDeviceModel (cfg:${profile}/OptGuideOnDeviceModel/2025.6.30.1229/weights.bin), which Arc no longer backs up or restores: A model or component Chromium downloads again by itself when it needs it. The backup was made by an earlier version of Arc; make a new backup on the old instance and restore that one.`,
      `file: this backup holds a file under cfg:browser/*/user-data/*/Cache (cfg:${profile}/Default/Cache/Cache_Data/f_000001), which Arc no longer backs up or restores: A profile's HTTP, script and GPU caches, which pages fill again as they load. The backup was made by an earlier version of Arc; make a new backup on the old instance and restore that one.`,
    ]);
  });

  it("refuses config keys the census keeps or that reach a prototype", () => {
    const problems = bundleCensusProblems(
      bundle((value) => {
        value.configKeys.push("gateway", "__proto__", "constructor", "wizard", "unknown-key");
      }),
      k8s,
    );
    expect(problems).toHaveLength(5);
  });

  it("refuses an entry read from an archive path it was not packed at, or listed under another store", () => {
    const problems = bundleCensusProblems(
      bundle((value) => {
        value.files[0] = { ...value.files[0], archivePath: "workspaces/w1/secret.txt" };
        value.files[1] = { ...value.files[1], censusKey: "path:state:branding" };
      }),
      k8s,
    );
    expect(problems).toHaveLength(2);
  });
});
