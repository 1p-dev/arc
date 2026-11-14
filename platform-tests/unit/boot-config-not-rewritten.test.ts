import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mutateConfigFile } from "../../runtime/src/config/mutate.js";
import { readConfigFileSnapshotForWrite, writeConfigFile } from "../../runtime/src/config/io.js";
import { migrateLegacyConfig } from "../../runtime/src/config/legacy-migrate.js";
import { cleanupLegacyModelKeys } from "../../runtime/src/catalog/cleanup-legacy-model-keys.js";
import { reconcileDevFakeProvider } from "../../runtime/src/dev-fake/index.js";
import { checkAndFixModelRouting } from "../../runtime/src/catalog/model-routing-check.js";
import { ensureCoreAgents } from "../../runtime/src/agents/registry/provision.js";
import { removedModelRowsSidecarPath } from "../../runtime/src/catalog/model-routing-check.js";
import { realCatalogue } from "../../runtime/test/helpers/models.js";



/**
 * The POSITIVE pin for "the runtime rewrites an operator's config only through
 * listed, gated boot writers".
 *
 * Two boot scrubs used to edit `1p.json` on every start: the curated-model
 * scrub (which deleted the old injector's `models[]` rows and mirrored the
 * cloud-ollama key into a credentials file) and the provider-connection scrub
 * with its credential migration, which moved an inline credential into the auth
 * store and then removed the whole block. Both were deleted on 2026-08-29.
 *
 * ONE narrow part of the first came back on 2026-09-24, by operator ruling, as a
 * pass in the listed `checkAndFixModelRouting` writer: a curated provider's
 * `models[]` row that the catalogue itself defines is a frozen copy (an inline
 * row wins resolution, so it would pin the old price and window against every
 * refresh), and it is removed. Only such rows: a row the catalogue does not name
 * is the operator's own and stays. Before the config is written, every removed
 * row is copied, exactly as written, into
 * `<state dir>/player-one.removed-model-rows.<date>.json`. With nothing to remove
 * nothing is written at all.
 *
 * A provider's inline key and a credential-named header on a provider (or one
 * of its models) were retired on 2026-11-13 (`config/retired-provider-keys.ts`):
 * the schema refuses them, so a config that still carries one is a LEGACY
 * config, and the boot's legacy migration (`gateway/server.impl.ts`) removes
 * them once, before any writer below runs. No boot writer reads or writes a
 * credential. The last case of that is pinned here by running the same
 * migration over a legacy fixture: the keys go, a behaviour header stays,
 * and a second pass over the result writes nothing.
 *
 * The boundary test that lists which plugin files may write config is a
 * statement about SOURCE. This is the statement about BEHAVIOUR: a config
 * carrying every shape the retired scrubs existed to remove goes through the boot
 * chain and comes out with exactly the catalogue's row gone, a dated copy of it
 * beside the config, and every other byte as written; a config with no such row
 * comes out with the same bytes and the same mtime.
 *
 * The boot chain still has five config writers. Each is named here with the gate
 * that makes it a no-op on this fixture, so this test says "nothing wrote"
 * rather than "nothing ran":
 *
 *  - `reconcileDevFakeProvider` -- env-gated dev fixture (PLAYER_ONE_DEV_FAKE_PROVIDER,
 *    deleted below). With the flag off it only removes dev-fake entries, and
 *    this fixture has none, so it declines. That is ALL this file says about
 *    it. It is not an inert writer: with the flag ON -- which is mai, and no
 *    tenant -- it is a live config writer, and it was the only
 *    `writer=dev-fake-provider-reconcile` overwrite on every mai boot across
 *    deploys #23-#25 because its change gate was key-order sensitive. The
 *    enabled path, both agent-files modes and the key-order case are pinned in
 *    `dev-fake-boot-idempotency.test.ts`; read that before concluding anything
 *    about this writer from the line above.
 *  - `cleanupLegacyModelKeys` -- gated on the routing store's `migratedFrom`
 *    marker, and there is no routing.db in a throwaway state dir. Its keys
 *    (`agents.defaults.model`, `agents.list[].model`) are deliberately absent
 *    from the fixture: it is the one boot writer that still removes config keys
 *    and the design says it keeps doing so, so this test must not accidentally
 *    pin it as inert.
 *  - `checkAndFixModelRouting` -- rewrites stale curated pins (the fixture pins
 *    no models at all) and removes a curated provider's config copy of a
 *    catalogue row (the fixture carries one), keeping a dated copy first. That
 *    removal is the one write the full fixture below is expected to cause.
 *    Runtime-owned since chunk 11 (`runtime/src/catalog/model-routing-check.ts`);
 *    the boot chain still reaches it through the `player-one-model-routing-check` seam.
 *  - `ensureCoreAgents` -- the agent provisioning sweep, named here on
 *    2026-08-29. It is the one writer in the chain that is SUPPOSED to write:
 *    it registers the core agents, resolves every agent's tool policy and
 *    repairs identities, so on a fresh state dir it writes plenty and the
 *    fixture below (which has no `agents` block at all) would be provisioned
 *    rather than left alone. It is therefore not in the byte-identical run; it
 *    has its own case at the bottom of this file, holding it to the weaker but
 *    correct rule -- write once, then converge. That rule is what it broke:
 *    until 2026-08-29 its `mutateConfigFile` mutator returned `true`
 *    unconditionally, so a repair that turned out to be a no-op against the
 *    fresh config still moved the file's bytes and mtime, and verify-09
 *    measured two writes with three distinct hashes in one boot on mai. The
 *    mutator now compares the fresh config before and after its own edits and
 *    returns SKIP_WRITE when they match. The shapes that made it write for ever
 *    -- an Engram key outside the canonical seven, an unknown key on any entry
 *    -- are in `agent-provision-boot-idempotency.test.ts`.
 *  - the `plugin-data-migration` pass (`runtime/src/gateway/player-one-boot.ts`) -- NOT
 *    EXERCISABLE IN ISOLATION: it is written inline in the boot body rather than
 *    in a module this test can import, so the list is complete but the run below
 *    is five of six. It is SKIP_WRITE unless `pluginData` exists (it does not
 *    here), it moves `preloadSkills` into `plugin-state.json` and deletes
 *    `pluginData`, and it never reads or writes `models.providers` -- so it
 *    cannot touch a key the retired scrubs took even when it does write.
 *
 * A further writer appearing in the chain does not fail this test by itself,
 * which is what `config-writer-boundary.test.ts` is for. What fails here is any
 * of them touching a key the retired scrubs used to take beyond that one gated
 * removal, or moving the file's mtime with nothing to say.
 */

// Shaped like a row the retired injector wrote, for a model the catalogue
// defines (found by what it is, never by id), and schema-valid (`name` is
// required on a model entry) so a write is accepted.
const CATALOGUE_MODEL = realCatalogue.recommended("anthropic");
const CURATED_ROW = {
  id: CATALOGUE_MODEL.id,
  name: CATALOGUE_MODEL.row.name,
  api: "anthropic-messages",
  contextWindow: 200_000,
};
// A row the catalogue does not name: the operator's own, which stays.
const OPERATOR_ROW = {
  id: "player-one-operator-model",
  name: "Operator Model",
  api: "anthropic-messages",
  contextWindow: 100_000,
};
const CLOUD_OLLAMA_KEY = "cloud-ollama-key-fixture-not-a-real-value"; // secret-scan-ok -- fixture, not a real value
const INLINE_CREDENTIAL = "acme-key-fixture-not-a-real-value"; // secret-scan-ok -- fixture, not a real value
// A header that is behaviour, not a credential: the migration leaves it alone.
const BEHAVIOUR_HEADER = { "X-Acme-Region": "eu" };

/** The providers block as the boot chain sees it: valid under today's schema,
 *  with an injector row and an operator's own row, and no retired key. */
const FIXTURE = {
  models: {
    providers: {
      // `baseUrl`, `api` and `models` are not decoration: the config schema
      // requires all three on a provider block (and `id` + `name` on a model
      // row), and `mutateConfigFile` validates before it writes.
      // Without them every writer below would be REFUSED rather than declining,
      // and the assertions would pass for a reason that has nothing to do with
      // the retired scrubs. The CONTROL case is what caught that.
      anthropic: {
        baseUrl: "https://api.anthropic.com",
        api: "anthropic-messages",
        models: [CURATED_ROW, OPERATOR_ROW],
      },
      "cloud-ollama": {
        baseUrl: "https://ollama.com",
        api: "ollama",
        models: [],
      },
      acme: {
        baseUrl: "https://api.acme.test/v1",
        api: "openai-completions",
        headers: { ...BEHAVIOUR_HEADER },
        models: [],
      },
    },
  },
};

/** The same file as an install that predates the retirement wrote it: the
 *  cloud-ollama key, an inline provider credential and an auth header (the
 *  shapes `stripCredentialFields` took before it was deleted). The schema
 *  refuses this file, so only the legacy migration can make it valid. */
const LEGACY_FIXTURE = structuredClone(FIXTURE) as typeof FIXTURE & {
  models: { providers: Record<string, Record<string, unknown>> };
};
// The fixture's own provider rows are typed by the current schema, which has no
// key or auth header, so the legacy fields go on through an untyped view.
const legacyProviders = LEGACY_FIXTURE.models.providers as Record<string, Record<string, unknown>>;
legacyProviders["cloud-ollama"].apiKey = CLOUD_OLLAMA_KEY; // secret-scan-ok -- fixture
legacyProviders.acme.apiKey = INLINE_CREDENTIAL; // secret-scan-ok -- fixture
legacyProviders.acme.headers = {
  ...BEHAVIOUR_HEADER,
  Authorization: `Bearer ${INLINE_CREDENTIAL}`,
};

/** The same file with nothing left for the boot chain to remove. */
const NO_COPIES_FIXTURE = structuredClone(FIXTURE);
NO_COPIES_FIXTURE.models.providers.anthropic.models = [OPERATOR_ROW];

/** Backdated so a rewrite of byte-identical content still moves the mtime. */
const FIXED_MTIME = new Date("2026-01-01T00:00:00.000Z");

interface Snapshot {
  bytes: string;
  mtimeMs: number;
}

let tmpDir: string;
let stateDir: string;
let configPath: string;
const savedEnv = new Map<string, string | undefined>();

function writeFixture(fixture: object = FIXTURE): Snapshot {
  fs.writeFileSync(configPath, `${JSON.stringify(fixture, null, 2)}\n`, "utf-8");
  fs.utimesSync(configPath, FIXED_MTIME, FIXED_MTIME);
  return snapshot();
}

function snapshot(): Snapshot {
  return {
    bytes: fs.readFileSync(configPath, "utf-8"),
    mtimeMs: fs.statSync(configPath).mtimeMs,
  };
}

function makeLogger() {
  const lines: string[] = [];
  return { lines, info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) };
}

/** The boot chain's config writers, in boot order (runtime/src/gateway/player-one-boot.ts).
 *  Errors are captured rather than thrown for the same reason boot captures
 *  them -- and asserted on, so a step that blew up cannot read as a no-op. */
async function runBootConfigWriters(): Promise<{
  errors: Record<string, unknown>;
  results: Record<string, unknown>;
}> {
  const logger = makeLogger();
  const errors: Record<string, unknown> = {};
  const results: Record<string, unknown> = {};
  for (const [name, run] of [
    ["dev-fake-provider", () => reconcileDevFakeProvider(logger)],
    ["cleanup-legacy-model-keys", () => cleanupLegacyModelKeys({ logger })],
    ["model-routing-check", () => checkAndFixModelRouting({ stateDir, logger, apply: true })],
  ] as const) {
    try {
      results[name] = await run();
    } catch (err) {
      errors[name] = err;
    }
  }
  return { errors, results };
}

/** The boot's first config write, as `gateway/server.impl.ts` makes it: read
 *  the snapshot, and when it carries legacy entries migrate and write once.
 *  Returns whether it wrote. A config the migration cannot make valid is left
 *  alone, as at boot. */
async function runBootLegacyMigration(): Promise<{ wrote: boolean; changes: string[] }> {
  const read = await readConfigFileSnapshotForWrite();
  if (read.snapshot.legacyIssues.length === 0) {
    return { wrote: false, changes: [] };
  }
  const { config, changes } = migrateLegacyConfig(read.snapshot.parsed);
  if (!config) {
    return { wrote: false, changes };
  }
  await writeConfigFile(config, read.writeOptions);
  return { wrote: true, changes };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "boot-config-untouched-"));
  stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  configPath = path.join(stateDir, "1p.json");
  for (const key of [
    "PLAYER_ONE_CONFIG_PATH",
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_DEV_FAKE_PROVIDER",
    "HOME",
    "USERPROFILE",
  ]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;
  delete process.env.PLAYER_ONE_DEV_FAKE_PROVIDER;
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("the boot chain does not rewrite 1p.json", () => {
  it("removes only the catalogue's own row, keeps a dated copy, and leaves every other byte as written", async () => {
    writeFixture();
    const { errors } = await runBootConfigWriters();

    // A writer that threw did not write either, and would make the assertions
    // below pass for a reason that has nothing to do with the gated removal.
    expect(Object.keys(errors)).toEqual([]);

    // Every config write stamps its own `meta`; everything else must be the
    // fixture, byte for byte, minus the one row the catalogue defines.
    const after = snapshot();
    const written = JSON.parse(after.bytes);
    expect(after.bytes).toBe(`${JSON.stringify({ ...NO_COPIES_FIXTURE, meta: written.meta }, null, 2)}\n`);

    // Named, so a future reader knows which keys this file is protecting and
    // not merely that two strings matched.
    expect(written.models.providers.anthropic.models).toEqual([OPERATOR_ROW]);
    expect(written.models.providers["cloud-ollama"]).toEqual(FIXTURE.models.providers["cloud-ollama"]);
    expect(written.models.providers.acme).toEqual(FIXTURE.models.providers.acme);

    // The removed row, exactly as written, in the day's sidecar under the state dir.
    const sidecar = JSON.parse(fs.readFileSync(removedModelRowsSidecarPath(stateDir), "utf-8"));
    expect(sidecar.rows).toEqual([{ provider: "anthropic", row: CURATED_ROW }]);
  });

  it("migrates a legacy config's retired credentials once, keeps behaviour headers, and converges", async () => {
    // The shapes the retired scrubs took are now refused by the schema, so an
    // install that still has them is migrated at boot, once, by the legacy
    // migration -- not rewritten by the boot writers below.
    writeFixture(LEGACY_FIXTURE);
    const first = await runBootLegacyMigration();
    expect(first.wrote).toBe(true);
    // Paths only: a change line never carries a value.
    expect(first.changes.join("\n")).not.toContain(INLINE_CREDENTIAL);
    expect(first.changes.join("\n")).not.toContain(CLOUD_OLLAMA_KEY);
    expect(first.changes.join("\n")).toContain("models.providers.acme.apiKey");

    const migrated = snapshot();
    expect(migrated.bytes).not.toContain(INLINE_CREDENTIAL);
    expect(migrated.bytes).not.toContain(CLOUD_OLLAMA_KEY);
    const written = JSON.parse(migrated.bytes);
    expect(written.models.providers["cloud-ollama"]).toEqual(FIXTURE.models.providers["cloud-ollama"]);
    expect(written.models.providers.acme).toEqual(FIXTURE.models.providers.acme);
    expect(written.models.providers.acme.headers).toEqual(BEHAVIOUR_HEADER);

    // Converged: the next boot finds nothing legacy and writes nothing.
    fs.utimesSync(configPath, FIXED_MTIME, FIXED_MTIME);
    const settled = snapshot();
    const second = await runBootLegacyMigration();
    expect(second.wrote).toBe(false);
    const again = snapshot();
    expect(again.bytes).toBe(settled.bytes);
    expect(again.mtimeMs).toBe(settled.mtimeMs);

    // And the boot writers then do only their one gated removal.
    const { errors } = await runBootConfigWriters();
    expect(Object.keys(errors)).toEqual([]);
    const final = JSON.parse(snapshot().bytes);
    expect(final.models.providers.anthropic.models).toEqual([OPERATOR_ROW]);
    expect(final.models.providers.acme).toEqual(FIXTURE.models.providers.acme);
  });

  it("writes nothing at all when there is nothing to remove, and converges after a removal", async () => {
    const before = writeFixture(NO_COPIES_FIXTURE);
    const { errors } = await runBootConfigWriters();
    expect(Object.keys(errors)).toEqual([]);
    const after = snapshot();
    expect(after.bytes).toBe(before.bytes);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(fs.existsSync(removedModelRowsSidecarPath(stateDir))).toBe(false);

    // A second boot over the first boot's output writes nothing either.
    writeFixture();
    await runBootConfigWriters();
    fs.utimesSync(configPath, FIXED_MTIME, FIXED_MTIME);
    const settled = snapshot();
    await runBootConfigWriters();
    const again = snapshot();
    expect(again.bytes).toBe(settled.bytes);
    expect(again.mtimeMs).toBe(settled.mtimeMs);
  });

  it("writes no pre-scrub config snapshot beside the config", async () => {
    // Both retired scrubs kept a bounded ring of `player-one.pre-scrub.*` /
    // `player-one.pre-conn-scrub.*` copies under `config-backups`, so their
    // absence is a second, independent signal that neither pass ran.
    writeFixture();
    await runBootConfigWriters();
    const backups = path.join(stateDir, "config-backups");
    const entries = fs.existsSync(backups) ? fs.readdirSync(backups) : [];
    expect(entries.filter((name) => /pre-(conn-)?scrub/.test(name))).toEqual([]);
  });

  it("each remaining boot writer skipped on its own gate, not on an error", async () => {
    writeFixture(NO_COPIES_FIXTURE);
    const { results } = await runBootConfigWriters();
    // The reasons are the point: "nothing wrote" is only worth something if
    // each writer reached its own decision to write nothing.
    expect(results["cleanup-legacy-model-keys"]).toEqual({
      changed: false,
      reason: expect.stringContaining("routing store not migrated"),
    });
    expect(results["model-routing-check"]).toMatchObject({ edits: [] });
  });

  it("the provisioning sweep writes once and then converges", async () => {
    // `ensureCoreAgents` is the boot writer that is MEANT to write, so the rule
    // it is held to here is the weaker one: having done its work, a second run
    // over its own output must leave the file alone. It failed that rule until
    // 2026-08-29 (verify-09 on mai: two writes, three hashes, one boot).
    //
    // The fixture is deliberately the models-only one the rest of this file
    // uses: no `agents` block, so the first pass has the full registration to
    // do and the second has none. The retired scrubs' keys are checked again
    // afterwards, because this writer rewrites the whole file when it writes at
    // all -- it must carry `models.providers` through untouched.
    writeFixture();
    const log = makeLogger();
    await ensureCoreAgents(log);
    expect(log.lines.join("\n")).toContain("agent-provision: updated 1p.json");

    const before = snapshot();
    fs.utimesSync(configPath, FIXED_MTIME, FIXED_MTIME);
    const backdated = snapshot();
    const second = makeLogger();
    await ensureCoreAgents(second);
    const after = snapshot();

    expect(after.bytes).toBe(backdated.bytes);
    expect(after.mtimeMs).toBe(backdated.mtimeMs);
    expect(second.lines.join("\n")).not.toContain("failed to write 1p.json");

    const config = JSON.parse(before.bytes);
    expect(config.models.providers.anthropic.models).toEqual([CURATED_ROW, OPERATOR_ROW]);
    expect(config.models.providers["cloud-ollama"]).toEqual(FIXTURE.models.providers["cloud-ollama"]);
    expect(config.models.providers.acme).toEqual(FIXTURE.models.providers.acme);
  });

  it("names its writer on the Config overwrite line", async () => {
    // Three attempts to attribute an unexpected boot write on mai went by log
    // ADJACENCY -- "it happened half a second after this other line" -- and two
    // of them named code that cannot write config at all (an avatar copy and a
    // workspace cleanup). The line now carries `writer=<label>`, so the next
    // one is read rather than guessed. `writer=unlabelled` is the honest answer
    // for a caller that did not say.
    // The line goes out through the config/io subsystem logger, whose console
    // output is silent under vitest unless PLAYER_ONE_TEST_CONSOLE asks for it.
    const lines: string[] = [];
    const restore = console.warn;
    console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    try {
      writeFixture();
      process.env.PLAYER_ONE_TEST_CONFIG_OVERWRITE_LOG = "1";
      process.env.PLAYER_ONE_TEST_CONSOLE = "1";
      await mutateConfigFile(
        (config: Record<string, unknown>) => {
          const models = config.models as { providers: Record<string, unknown> };
          delete models.providers.acme;
          return true;
        },
        { label: "lane13-attribution-probe" },
      );
    } finally {
      console.warn = restore;
      delete process.env.PLAYER_ONE_TEST_CONFIG_OVERWRITE_LOG;
      delete process.env.PLAYER_ONE_TEST_CONSOLE;
    }
    const overwrite = lines.find((line) => line.includes("Config overwrite:"));
    expect(overwrite, `no Config overwrite line in: ${lines.join(" | ")}`).toBeDefined();
    expect(overwrite).toContain("writer=lane13-attribution-probe");
    expect(overwrite).toContain("[config/io]");
  });

  it("CONTROL: the same comparison notices a write of one key", async () => {
    // Without this the test above could pass on a harness that cannot see a
    // change at all -- an mtime that never moves, a path nothing writes to, or
    // a fixture the config schema refuses so that nothing could have been
    // written anyway. It caught the third of those on the first run.
    const before = writeFixture();
    await mutateConfigFile((config: Record<string, unknown>) => {
      const models = config.models as { providers: Record<string, unknown> };
      delete models.providers.acme;
      return true;
    });
    const after = snapshot();
    expect(after.bytes).not.toBe(before.bytes);
    expect(after.mtimeMs).not.toBe(before.mtimeMs);
    expect(JSON.parse(after.bytes).models.providers.acme).toBeUndefined();
  });
});
