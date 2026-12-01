import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  fixtureCatalogue,
  fixtureModel,
  fixtureRemoved,
  installFixtureCatalogue,
  realCatalogue,
} from "../../test/helpers/models.js";
import { withConfigWriteLease } from "../config/write-transaction.js";
import { buildPublishedCatalogue } from "./catalogue-format.js";
import {
  buildCatalogueSnapshot,
  bundledCatalogue,
  catalogueSourceDir,
  readCatalogueSources,
  replaceCatalogue,
} from "./catalogue-holder.js";
import { curatedRowsForProvider, listSupersededModels } from "./curated-models.js";
import { checkAndFixModelRouting, removedModelRowsSidecarPath } from "./model-routing-check.js";

// These cases run on the shipped catalogue, naming rows by role through the
// test helper, never by id. Flagships are each provider's `recommended: true`
// row (NOT array[0], which is presentation-ordered) -- the exact value a stale
// pin is rewritten to.
const ANTHROPIC_FLAGSHIP = realCatalogue.recommended("anthropic").id;
const OPENAI_FLAGSHIP = realCatalogue.recommended("openai").id;
const CODEX_FLAGSHIP = realCatalogue.recommended("openai-codex").id;
// Every provider with a chat row is scanned (the catalogue in hand says which).
// A provider with only speech, transcription or embedding models has none, and
// its pins are not the scanner's.
const SCANNED = new Set(realCatalogue.providers().filter((provider) => curatedRowsForProvider(provider).length > 0));
const realCatalogueProviders = () => [...SCANNED];

/** A provider's flagship as the scanner reads it: its recommended row, else its first. */
function flagshipOf(provider: string): string {
  const rows = curatedRowsForProvider(provider);
  return (rows.find((row) => row.recommended === true) ?? rows[0])?.id ?? "";
}

// An id no catalogue row has ever carried: stale on any curated provider, and
// with no named successor, so the scanner falls back to the flagship.
const STALE = "retired-model";

/** A superseded id on a scanned provider whose successor is NOT that provider's flagship (a same-tier move). */
function sameTierSuperseded() {
  const entry = listSupersededModels().find(
    (candidate) =>
      SCANNED.has(candidate.provider) && candidate.successor !== realCatalogue.recommended(candidate.provider).id,
  );
  if (!entry) {
    throw new Error("no superseded id on a scanned provider moves to a same-tier row");
  }
  return entry;
}

/** Two superseded ids on one scanned provider that move to the same successor. */
function supersededPair() {
  for (const a of listSupersededModels()) {
    const b = listSupersededModels().find(
      (candidate) =>
        SCANNED.has(a.provider) &&
        candidate.provider === a.provider &&
        candidate.successor === a.successor &&
        candidate.id !== a.id,
    );
    if (b) {
      return [a, b] as const;
    }
  }
  throw new Error("no two superseded ids share a successor on a scanned provider");
}

/** Two superseded ids on scanned providers with different successors. */
function supersededWithDifferentSuccessors() {
  const scanned = listSupersededModels().filter((entry) => SCANNED.has(entry.provider));
  const a = scanned[0];
  const b = scanned.find((entry) => `${entry.provider}/${entry.successor}` !== `${a?.provider}/${a?.successor}`);
  if (!a || !b) {
    throw new Error("no two superseded ids on scanned providers have different successors");
  }
  return [a, b] as const;
}

interface CapturedLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  infos: string[];
  warns: string[];
}

function makeLogger(): CapturedLogger {
  const infos: string[] = [];
  const warns: string[] = [];
  return {
    info: (msg) => infos.push(msg),
    warn: (msg) => warns.push(msg),
    infos,
    warns,
  };
}

let tmpDir: string;
let configPath: string;
let previousConfigPath: string | undefined;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "model-routing-check-"));
  configPath = nodePath.join(tmpDir, "1p.json");
  // checkAndFixModelRouting resolves 1p.json via getConfigPath() from the runtime
  // canon, which prefers PLAYER_ONE_CONFIG_PATH over <stateDir>/1p.json. The test's
  // `stateDir` param is retained for logging only; we point the resolver at the
  // per-test tmp file by setting the env var here.
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
});

afterEach(() => {
  if (previousConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  }
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function writeConfig(value: unknown): void {
  nodeFs.writeFileSync(configPath, JSON.stringify(value, null, 2), "utf-8");
}

function readConfig(): any {
  return JSON.parse(nodeFs.readFileSync(configPath, "utf-8"));
}

describe("checkAndFixModelRouting", () => {
  describe("guards", () => {
    it("returns scanned:false when config does not exist", async () => {
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.scanned).toBe(false);
      expect(result.edits).toEqual([]);
      expect(result.written).toBe(false);
    });

    it("returns scanned:false on invalid JSON and logs a warning", async () => {
      nodeFs.writeFileSync(configPath, "{ not json", "utf-8");
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.scanned).toBe(false);
      expect(logger.warns.some((m) => m.includes("could not parse"))).toBe(true);
    });

    it("is a no-op when every reference is fresh", async () => {
      writeConfig({
        agents: {
          defaults: { model: { primary: `anthropic/${ANTHROPIC_FLAGSHIP}` } },
        },
      });
      const before = nodeFs.readFileSync(configPath, "utf-8");
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.scanned).toBe(true);
      expect(result.edits).toEqual([]);
      expect(result.written).toBe(false);
      // File unchanged byte-for-byte
      expect(nodeFs.readFileSync(configPath, "utf-8")).toBe(before);
    });
  });

  describe("the config write lock (#879)", () => {
    // The passes run on an unlocked read; the lock is taken only to write,
    // and a config another writer changed in between is planned again.

    it("never takes the lock for a config with nothing to fix", async () => {
      writeConfig({ agents: { defaults: { model: { primary: `anthropic/${ANTHROPIC_FLAGSHIP}` } } } });
      let releaseHolder!: () => void;
      const holding = new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
      let holderEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        holderEntered = resolve;
      });
      const holder = withConfigWriteLease({ configPath, label: "slow-boot-writer" }, async () => {
        holderEntered();
        await holding;
      });
      await entered;
      try {
        // Resolves while another writer holds the lock: it never queued for it.
        const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
        expect(result).toEqual({ scanned: true, edits: [], written: false });
      } finally {
        releaseHolder();
        await holder;
      }
    });

    it("plans again under the lock when another writer changed the config meanwhile", async () => {
      writeConfig({ agents: { defaults: { model: { primary: `anthropic/${STALE}` } } } });
      let releaseHolder!: () => void;
      const holding = new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
      let holderEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        holderEntered = resolve;
      });
      // A writer holds the lock, and under it adds a second stale pin.
      const holder = withConfigWriteLease({ configPath, label: "other-writer" }, async () => {
        holderEntered();
        await holding;
        const cfg = readConfig();
        cfg.agents.list = [{ id: "writer", model: { primary: `openai/${STALE}` } }];
        writeConfig(cfg);
      });
      await entered;
      const check = checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      // Let the check plan on its unlocked read and queue for the lock.
      await new Promise((resolve) => setTimeout(resolve, 50));
      releaseHolder();
      await holder;
      const result = await check;

      expect(result.written).toBe(true);
      // Both pins: the plan made before the other write would have missed one.
      expect(result.edits.map((edit) => edit.path).toSorted()).toEqual([
        "agents.defaults.model.primary",
        "agents.list[0].model.primary",
      ]);
      const cfg = readConfig();
      expect(cfg.agents.defaults.model.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}`);
      expect(cfg.agents.list[0].model.primary).toBe(`openai/${OPENAI_FLAGSHIP}`);
    });
  });

  describe("scalar replacement", () => {
    it("replaces a stale anthropic primary with the flagship", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: `anthropic/${STALE}` } } },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.written).toBe(true);
      expect(result.edits).toHaveLength(1);
      expect(result.edits[0]).toMatchObject({
        path: "agents.defaults.model.primary",
        before: `anthropic/${STALE}`,
        after: `anthropic/${ANTHROPIC_FLAGSHIP}`,
        action: "replace",
      });
      expect(readConfig().agents.defaults.model.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}`);
    });

    it("replaces a stale openai pin with the openai flagship", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: `openai/${STALE}` } } },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits[0].after).toBe(`openai/${OPENAI_FLAGSHIP}`);
      expect(readConfig().agents.defaults.model.primary).toBe(`openai/${OPENAI_FLAGSHIP}`);
    });

    it("replaces a stale codex pin with the codex flagship", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: `openai-codex/${STALE}` } } },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits[0].after).toBe(`openai-codex/${CODEX_FLAGSHIP}`);
    });

    it("migrates per-agent overrides under agents.list[]", async () => {
      writeConfig({
        agents: {
          list: [
            { id: "main", model: { primary: `anthropic/${ANTHROPIC_FLAGSHIP}` } },
            { id: "writer", model: { primary: `anthropic/${STALE}` } },
          ],
        },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits).toHaveLength(1);
      expect(result.edits[0].path).toBe("agents.list[1].model.primary");
      const cfg = readConfig();
      expect(cfg.agents.list[0].model.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}`);
      expect(cfg.agents.list[1].model.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}`);
    });

    it("migrates channels.modelByChannel scalar slots", async () => {
      writeConfig({
        channels: {
          modelByChannel: {
            telegram: { primary: `openai/${STALE}` },
            slack: { primary: `anthropic/${ANTHROPIC_FLAGSHIP}` },
          },
        },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits).toHaveLength(1);
      expect(result.edits[0].path).toBe("channels.modelByChannel.telegram.primary");
      expect(readConfig().channels.modelByChannel.telegram.primary).toBe(`openai/${OPENAI_FLAGSHIP}`);
    });

    it("leaves deprecated compaction.model unchanged while migrating heartbeat.model", async () => {
      writeConfig({
        agents: {
          defaults: {
            compaction: { model: `anthropic/${STALE}` },
            heartbeat: { model: `openai/${STALE}` },
          },
        },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits).toHaveLength(1);
      const cfg = readConfig();
      expect(cfg.agents.defaults.compaction.model).toBe(`anthropic/${STALE}`);
      expect(cfg.agents.defaults.heartbeat.model).toBe(`openai/${OPENAI_FLAGSHIP}`);
    });
  });

  describe("array handling", () => {
    it("drops stale entries from fallback arrays rather than replacing", async () => {
      writeConfig({
        agents: {
          defaults: {
            model: {
              primary: `anthropic/${ANTHROPIC_FLAGSHIP}`,
              fallbacks: [`anthropic/${ANTHROPIC_FLAGSHIP}`, `anthropic/${STALE}`, `openai/${STALE}`],
            },
          },
        },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits).toHaveLength(2);
      expect(result.edits.every((e) => e.action === "drop")).toBe(true);
      const cfg = readConfig();
      expect(cfg.agents.defaults.model.fallbacks).toEqual([`anthropic/${ANTHROPIC_FLAGSHIP}`]);
    });

    it("moves a superseded pin to its same-tier successor, not the flagship", async () => {
      const superseded = sameTierSuperseded();
      const ref = `${superseded.provider}/${superseded.id}`;
      writeConfig({ agents: { defaults: { model: { primary: ref } } } });
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.edits).toEqual([
        {
          path: "agents.defaults.model.primary",
          before: ref,
          after: `${superseded.provider}/${superseded.successor}`,
          action: "replace",
        },
      ]);
      expect(readConfig().agents.defaults.model.primary).toBe(`${superseded.provider}/${superseded.successor}`);
    });

    it("replaces a superseded fallback in place, keeping its position", async () => {
      const [first, second] = supersededWithDifferentSuccessors();
      writeConfig({
        agents: {
          defaults: {
            model: {
              primary: `anthropic/${ANTHROPIC_FLAGSHIP}`,
              fallbacks: [`${first.provider}/${first.id}`, `${second.provider}/${second.id}`],
            },
          },
        },
      });
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.edits.every((e) => e.action === "replace")).toBe(true);
      expect(readConfig().agents.defaults.model.fallbacks).toEqual([
        `${first.provider}/${first.successor}`,
        `${second.provider}/${second.successor}`,
      ]);
    });

    it("moves a per-model setting keyed by a superseded model to its successor's key", async () => {
      const [a, b] = supersededPair();
      const successorKey = `${a.provider}/${a.successor}`;
      writeConfig({
        agents: {
          defaults: {
            models: {
              [`${a.provider}/${a.id}`]: { alias: "old" },
              [`${b.provider}/${b.id}`]: { params: { cacheRetention: "long" } },
              [`${a.provider}/${STALE}`]: { alias: "gone" },
              "custom-proxy/some-model": { alias: "mine" },
            },
          },
        },
      });
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.written).toBe(true);
      const models = readConfig().agents.defaults.models;
      // Both old keys land on the one successor key, settings merged.
      expect(models[successorKey]).toEqual({ alias: "old", params: { cacheRetention: "long" } });
      expect(models[`${a.provider}/${a.id}`]).toBeUndefined();
      expect(models[`${b.provider}/${b.id}`]).toBeUndefined();
      // A dropped curated row with no successor goes; an uncurated provider's key stays.
      expect(models[`${a.provider}/${STALE}`]).toBeUndefined();
      expect(models["custom-proxy/some-model"]).toEqual({ alias: "mine" });
    });

    it("keeps the successor's own settings when both keys exist", async () => {
      const [a] = supersededPair();
      const successorKey = `${a.provider}/${a.successor}`;
      writeConfig({
        agents: {
          defaults: {
            models: {
              [successorKey]: { alias: "current" },
              [`${a.provider}/${a.id}`]: { alias: "old", params: { fastMode: true } },
            },
          },
        },
      });
      await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(readConfig().agents.defaults.models).toEqual({
        [successorKey]: { alias: "current", params: { fastMode: true } },
      });
    });

    it("logs a per-edit warning showing before/after", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: `anthropic/${STALE}` } } },
      });
      const logger = makeLogger();
      await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(
        logger.warns.some(
          (m) =>
            m.includes("agents.defaults.model.primary") &&
            m.includes(`anthropic/${STALE}`) &&
            m.includes(`anthropic/${ANTHROPIC_FLAGSHIP}`),
        ),
      ).toBe(true);
    });
  });

  describe("scope and non-interference", () => {
    it("leaves bare ids alone (no provider prefix)", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: STALE } } },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits).toEqual([]);
      expect(readConfig().agents.defaults.model.primary).toBe(STALE);
    });

    it("leaves non-curated providers alone (a custom gateway, self-hosted)", async () => {
      writeConfig({
        agents: {
          defaults: {
            model: {
              primary: `my-gateway/anthropic/${STALE}`,
              fallbacks: ["my-vllm/some-model", "groq/some-other-model"],
            },
          },
        },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits).toEqual([]);
      expect(result.written).toBe(false);
    });

    it("leaves alias-style values alone (no slash)", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: "opus" } } },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits).toEqual([]);
    });

    it("ignores non-string values shaped weirdly", async () => {
      writeConfig({
        agents: {
          defaults: {
            model: { primary: `anthropic/${ANTHROPIC_FLAGSHIP}` },
            // Numeric and boolean values should never trip the walk
            misc: { count: 42, on: true, list: [1, 2, 3] },
          },
        },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits).toEqual([]);
    });
  });

  describe("apply flag and idempotence", () => {
    it("dry-run reports edits but does not write", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: `anthropic/${STALE}` } } },
      });
      const before = nodeFs.readFileSync(configPath, "utf-8");
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({
        stateDir: tmpDir,
        logger,
        apply: false,
      });
      expect(result.scanned).toBe(true);
      expect(result.edits).toHaveLength(1);
      expect(result.written).toBe(false);
      expect(nodeFs.readFileSync(configPath, "utf-8")).toBe(before);
      expect(logger.infos.some((m) => m.includes("dry-run"))).toBe(true);
    });

    it("is idempotent: second run on already-clean config makes no edits", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: `anthropic/${STALE}` } } },
      });
      // First run: fixes it.
      const first = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(first.written).toBe(true);
      // Second run: nothing to do.
      const second = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(second.scanned).toBe(true);
      expect(second.edits).toEqual([]);
      expect(second.written).toBe(false);
    });
  });

  describe("composite scenarios", () => {
    it("handles a realistic config with mixed stale + fresh slots across surfaces", async () => {
      writeConfig({
        agents: {
          defaults: {
            model: {
              primary: `anthropic/${STALE}`,
              fallbacks: [`anthropic/${STALE}`, `anthropic/${ANTHROPIC_FLAGSHIP}`],
            },
            compaction: { model: `openai/${STALE}` },
            heartbeat: { model: `openai/${OPENAI_FLAGSHIP}` },
          },
          list: [
            { id: "main", model: { primary: `anthropic/${ANTHROPIC_FLAGSHIP}` } },
            { id: "writer", model: { primary: `anthropic/${STALE}` } },
            {
              id: "coder",
              model: { primary: `openai-codex/${STALE}` },
            },
          ],
        },
        channels: {
          modelByChannel: {
            telegram: { primary: `openai/${STALE}` },
            slack: { primary: `anthropic/${ANTHROPIC_FLAGSHIP}` },
          },
        },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });

      // Stale slots: defaults.primary (replace), defaults.fallbacks[0] (drop),
      // list[1] writer primary (replace), list[2] coder primary (replace),
      // channels.telegram (replace). The deprecated compaction model is ignored. 5 edits.
      expect(result.edits).toHaveLength(5);
      expect(result.written).toBe(true);

      const cfg = readConfig();
      expect(cfg.agents.defaults.model.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}`);
      expect(cfg.agents.defaults.model.fallbacks).toEqual([`anthropic/${ANTHROPIC_FLAGSHIP}`]);
      expect(cfg.agents.defaults.compaction.model).toBe(`openai/${STALE}`);
      expect(cfg.agents.defaults.heartbeat.model).toBe(`openai/${OPENAI_FLAGSHIP}`);
      expect(cfg.agents.list[0].model.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}`);
      expect(cfg.agents.list[1].model.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}`);
      expect(cfg.agents.list[2].model.primary).toBe(`openai-codex/${CODEX_FLAGSHIP}`);
      expect(cfg.channels.modelByChannel.telegram.primary).toBe(`openai/${OPENAI_FLAGSHIP}`);
      expect(cfg.channels.modelByChannel.slack.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}`);
      // (The "non-curated provider left alone" case is covered by its own test above;
      // a root `pluginData` key is no longer schema-valid, so it's dropped from this fixture.)
    });
  });

  describe("Amazon Bedrock pins the catalogue does not carry", () => {
    it("leaves a Geo or In-Region pin where it is, never moving its data to a Global row", async () => {
      writeConfig({
        agents: {
          defaults: {
            model: {
              primary: "amazon-bedrock/eu.anthropic.claude-sonnet-4-5-20250929-v1:0",
              fallbacks: [
                "amazon-bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0",
                "amazon-bedrock/mistral.mistral-large-2407-v1:0",
                "amazon-bedrock/apac.amazon.nova-pro-v1:0",
              ],
            },
            heartbeat: { model: "amazon-bedrock/jp.anthropic.claude-haiku-4-5-20251001-v1:0" },
          },
        },
      });
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.edits).toEqual([]);
      const cfg = readConfig();
      expect(cfg.agents.defaults.model.primary).toBe("amazon-bedrock/eu.anthropic.claude-sonnet-4-5-20250929-v1:0");
      expect(cfg.agents.defaults.model.fallbacks).toHaveLength(3);
      expect(cfg.agents.defaults.heartbeat.model).toBe("amazon-bedrock/jp.anthropic.claude-haiku-4-5-20251001-v1:0");
    });

    it("leaves a Global pin the catalogue neither carries nor supersedes, never moving it to the flagship", async () => {
      // AWS documents Global ids for models this catalogue holds out (another
      // maker's, at another price): Opus 5.5 would be a model nobody chose.
      writeConfig({
        agents: {
          defaults: {
            model: {
              primary: "amazon-bedrock/global.openai.gpt-5.6-sol",
              fallbacks: ["amazon-bedrock/global.anthropic.claude-sonnet-4-20250514-v1:0"],
            },
          },
        },
      });
      await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      const cfg = readConfig();
      expect(cfg.agents.defaults.model.primary).toBe("amazon-bedrock/global.openai.gpt-5.6-sol");
      // Sonnet 4's Global id is superseded, so it moves one step, to Sonnet 5.5.
      expect(cfg.agents.defaults.model.fallbacks).toEqual(["amazon-bedrock/global.anthropic.claude-sonnet-5-5"]);
    });

    it("still moves a superseded Global pin to its same-tier successor, and keeps a current In-Region row", async () => {
      writeConfig({
        agents: {
          defaults: {
            model: {
              primary: "amazon-bedrock/global.anthropic.claude-haiku-4-5-20251001-v1:0",
              fallbacks: ["amazon-bedrock/deepseek.v3.2"],
            },
          },
        },
      });
      await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      const cfg = readConfig();
      expect(cfg.agents.defaults.model.primary).toBe("amazon-bedrock/global.anthropic.claude-haiku-5-5");
      expect(cfg.agents.defaults.model.fallbacks).toEqual(["amazon-bedrock/deepseek.v3.2"]);
    });
  });

  describe("every curated provider", () => {
    // A copy of the shipped catalogue in which every provider also names one
    // superseded id, so each provider has all three cases. Swapped in the way
    // a refresh swaps one; the scan reads it when it runs.
    const SUPERSEDED_ID = "retired-superseded";
    function catalogueWhereEveryProviderSupersedesOne() {
      const { index, files } = readCatalogueSources(catalogueSourceDir());
      const supersededProviders = new Set<string>();
      for (const provider of index.providers.filter((id) => SCANNED.has(id))) {
        const file = files.get(provider) as {
          models: Array<{ id: string; minRuntimeVersion?: string }>;
          superseded: Record<string, string>;
        };
        const flagshipId = flagshipOf(provider);
        const flagshipRow = file.models.find((row) => row.id === flagshipId);
        // A superseded entry cannot point at a version-gated row (older runtimes would lose the successor).
        if (flagshipRow?.minRuntimeVersion !== undefined) {
          continue;
        }
        files.set(provider, { ...file, superseded: { ...file.superseded, [SUPERSEDED_ID]: flagshipId } });
        supersededProviders.add(provider);
      }
      const published = buildPublishedCatalogue({ ...index, revision: index.revision + 1 }, files);
      const snapshot = buildCatalogueSnapshot({
        index: published.index,
        indexBytes: published.indexBytes,
        files: new Map(published.providers.map((entry) => [entry.id, entry.bytes])),
        origin: "cache",
      });
      if (!snapshot.ok) {
        throw new Error(snapshot.errors.join("\n"));
      }
      return { snapshot: snapshot.value, supersededProviders };
    }

    afterEach(() => {
      replaceCatalogue(bundledCatalogue());
    });

    it("moves a superseded pin to its successor, repoints a stale one, and leaves a current one", async () => {
      const { snapshot, supersededProviders } = catalogueWhereEveryProviderSupersedesOne();
      replaceCatalogue(snapshot);
      for (const provider of realCatalogueProviders()) {
        const rows = curatedRowsForProvider(provider);
        const current = `${provider}/${rows[rows.length - 1]?.id ?? ""}`;
        const hasSuperseded = supersededProviders.has(provider);
        writeConfig({
          agents: {
            defaults: {
              ...(hasSuperseded ? { model: { primary: `${provider}/${SUPERSEDED_ID}` } } : {}),
              heartbeat: { model: `${provider}/${STALE}` },
            },
            list: [{ id: "main", model: { primary: current } }],
          },
        });
        const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
        const cfg = readConfig();
        // Amazon Bedrock leaves a pin it neither carries nor supersedes where
        // it is (tested above): only its superseded pin moves.
        const bedrock = provider === "amazon-bedrock";
        if (hasSuperseded) {
          expect(cfg.agents.defaults.model.primary, `${provider} superseded`).toBe(
            `${provider}/${flagshipOf(provider)}`,
          );
        }
        expect(cfg.agents.defaults.heartbeat.model, `${provider} stale`).toBe(
          bedrock ? `${provider}/${STALE}` : `${provider}/${flagshipOf(provider)}`,
        );
        expect(cfg.agents.list[0].model.primary, `${provider} current`).toBe(current);
        expect(
          result.edits.map((edit) => edit.path),
          provider,
        ).toEqual(
          bedrock
            ? ["agents.defaults.model.primary"]
            : hasSuperseded
              ? ["agents.defaults.model.primary", "agents.defaults.heartbeat.model"]
              : ["agents.defaults.heartbeat.model"],
        );
      }
    });

    it("moves a pin once a refresh supersedes the row it names", async () => {
      // A current, non-default row on a provider outside the scanner's old
      // anthropic/openai/codex list, which no superseded id or inheritsFrom pointer
      // targets (so the copy that drops it stays valid).
      const successors = new Set(listSupersededModels().map((entry) => `${entry.provider}/${entry.successor}`));
      const inheritedTargets = new Set(
        realCatalogue
          .all()
          .map((handle) => handle.row.inheritsFrom)
          .filter((ref): ref is string => typeof ref === "string"),
      );
      const row = realCatalogue.where(
        "a non-default row on a provider the scanner did not cover before, that is no successor",
        (candidate) =>
          !["anthropic", "openai", "openai-codex"].includes(candidate.provider) &&
          candidate.recommended !== true &&
          candidate.capabilities?.chat !== "unsupported" &&
          !successors.has(`${candidate.provider}/${candidate.id}`) &&
          !inheritedTargets.has(`${candidate.provider}/${candidate.id}`),
      );
      writeConfig({ agents: { defaults: { model: { primary: row.ref } } } });
      expect((await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() })).edits).toEqual([]);

      const { index, files } = readCatalogueSources(catalogueSourceDir());
      const file = files.get(row.provider) as { models: Array<{ id: string }>; superseded: Record<string, string> };
      files.set(row.provider, {
        ...file,
        models: file.models.filter((candidate) => candidate.id !== row.id),
        superseded: { ...file.superseded, [row.id]: flagshipOf(row.provider) },
      });
      const published = buildPublishedCatalogue({ ...index, revision: index.revision + 1 }, files);
      const refreshed = buildCatalogueSnapshot({
        index: published.index,
        indexBytes: published.indexBytes,
        files: new Map(published.providers.map((entry) => [entry.id, entry.bytes])),
        origin: "cache",
      });
      if (!refreshed.ok) {
        throw new Error(refreshed.errors.join("\n"));
      }
      replaceCatalogue(refreshed.value);

      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.edits).toEqual([
        {
          path: "agents.defaults.model.primary",
          before: row.ref,
          after: `${row.provider}/${flagshipOf(row.provider)}`,
          action: "replace",
        },
      ]);
    });

    it("replaces a superseded fallback in place and drops a stale one, on a newly covered provider", async () => {
      const superseded = realCatalogue.superseded("google");
      writeConfig({
        agents: {
          defaults: {
            model: {
              primary: `anthropic/${ANTHROPIC_FLAGSHIP}`,
              fallbacks: [superseded.ref, `google/${STALE}`, `anthropic/${ANTHROPIC_FLAGSHIP}`],
            },
          },
        },
      });
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.edits.map((edit) => edit.action).toSorted()).toEqual(["drop", "replace"]);
      expect(readConfig().agents.defaults.model.fallbacks).toEqual([
        superseded.successor.ref,
        `anthropic/${ANTHROPIC_FLAGSHIP}`,
      ]);
    });

    it("moves an allowlist key on a newly covered provider, and logs why", async () => {
      const superseded = realCatalogue.superseded("zai");
      writeConfig({
        agents: {
          defaults: {
            models: {
              [superseded.ref]: { alias: "glm" },
              [`zai/${STALE}`]: { alias: "gone" },
            },
          },
        },
      });
      const logger = makeLogger();
      await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(readConfig().agents.defaults.models).toEqual({ [superseded.successor.ref]: { alias: "glm" } });
      expect(
        logger.warns.some((m) => m.includes(superseded.ref) && m.includes(`superseded by ${superseded.successor.id}`)),
      ).toBe(true);
    });
  });

  describe("dated snapshots", () => {
    /** A current, non-default chat row on `provider`, so its flagship is a different model. */
    const nonDefaultRow = (provider: string) =>
      realCatalogue.where(
        `a non-default chat row on ${provider}`,
        (row) => row.provider === provider && row.recommended !== true && row.capabilities?.chat !== "unsupported",
      );

    it("leaves a pin on a dated snapshot of a current row alone, on anthropic and on a newly covered provider", async () => {
      for (const provider of ["anthropic", "google"]) {
        const row = nonDefaultRow(provider);
        writeConfig({
          agents: {
            defaults: {
              model: { primary: `${row.ref}-20260630`, fallbacks: [`${row.ref}-2026-06-30`] },
            },
          },
        });
        const before = nodeFs.readFileSync(configPath, "utf-8");
        const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
        expect(result.edits, provider).toEqual([]);
        expect(nodeFs.readFileSync(configPath, "utf-8"), provider).toBe(before);
      }
    });

    it("still treats a sibling tier that is not a row as stale", async () => {
      const row = nonDefaultRow("anthropic");
      const sibling = `${row.id}-mini`;
      expect(curatedRowsForProvider(row.provider).some((candidate) => candidate.id === sibling)).toBe(false);
      writeConfig({ agents: { defaults: { model: { primary: `${row.provider}/${sibling}` } } } });
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.edits).toEqual([
        {
          path: "agents.defaults.model.primary",
          before: `${row.provider}/${sibling}`,
          after: `${row.provider}/${flagshipOf(row.provider)}`,
          action: "replace",
        },
      ]);
    });

    it("moves a dated snapshot of a superseded id to its successor", async () => {
      const superseded = realCatalogue.superseded("google");
      writeConfig({ agents: { defaults: { model: { primary: `${superseded.ref}-20260101` } } } });
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.edits).toEqual([
        {
          path: "agents.defaults.model.primary",
          before: `${superseded.ref}-20260101`,
          after: superseded.successor.ref,
          action: "replace",
        },
      ]);
    });
  });

  describe("spellings of a current row", () => {
    // The fixture's named row carries other ids; the scan runs on the fixture.
    let restore: (() => void) | undefined;
    beforeEach(() => {
      restore = installFixtureCatalogue();
    });
    afterEach(() => {
      restore?.();
      restore = undefined;
    });
    const named = () => fixtureModel("named-flagship");
    const spelling = () => named().row.otherIds?.[0] ?? "";

    it("rewrites a pin on an other id, and on a dated snapshot of one, to the row id, and says why", async () => {
      const { provider, id, ref } = named();
      expect(spelling()).not.toBe("");
      const logger = makeLogger();
      writeConfig({
        agents: {
          defaults: {
            model: { primary: `${provider}/${spelling()}`, fallbacks: [`${provider}/${spelling()}-20260201`] },
            heartbeat: { model: `${provider}/${id.toUpperCase()}` },
          },
        },
      });
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      const cfg = readConfig();
      expect(cfg.agents.defaults.model.primary).toBe(ref);
      expect(cfg.agents.defaults.model.fallbacks).toEqual([ref]);
      expect(cfg.agents.defaults.heartbeat.model).toBe(ref);
      expect(result.edits.map((edit) => [edit.path, edit.after])).toEqual([
        ["agents.defaults.model.primary", ref],
        ["agents.defaults.model.fallbacks[0]", ref],
        ["agents.defaults.heartbeat.model", ref],
      ]);
      expect(logger.warns).toContain(
        `[model-routing] pin agents.defaults.model.primary: ${provider}/${spelling()} -> ${ref} (${spelling()} is ${id})`,
      );
    });

    it("leaves the row id and a dated snapshot of it alone", async () => {
      const { ref } = named();
      writeConfig({ agents: { defaults: { model: { primary: ref, fallbacks: [`${ref}-20260201`] } } } });
      const before = nodeFs.readFileSync(configPath, "utf-8");
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.edits).toEqual([]);
      expect(nodeFs.readFileSync(configPath, "utf-8")).toBe(before);
    });

    it("drops a spelled fallback whose row is already listed, and moves a spelled setting key onto the row's key", async () => {
      const { provider, ref } = named();
      writeConfig({
        agents: {
          defaults: {
            model: { primary: ref, fallbacks: [`${provider}/${spelling()}`, ref] },
            models: { [`${provider}/${spelling()}`]: { alias: "fixture-spelled", params: { a: 1 } } },
          },
        },
      });
      await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      const cfg = readConfig();
      expect(cfg.agents.defaults.model.fallbacks).toEqual([ref]);
      expect(cfg.agents.defaults.models).toEqual({ [ref]: { alias: "fixture-spelled", params: { a: 1 } } });
    });
  });

  describe("config copies of catalogue rows", () => {
    // On the fixture: a curated provider's `models` entries are copies an
    // onboarding flow wrote. An inline row wins resolution, so a copy would
    // freeze its price and window against every refresh.
    let restore: (() => void) | undefined;
    beforeEach(() => {
      restore = installFixtureCatalogue();
    });
    afterEach(() => {
      restore?.();
      restore = undefined;
    });
    const named = () => fixtureModel("named-flagship");
    const entry = (id: string) => ({ id, name: `copy of ${id}`, contextWindow: 1, cost: { input: 9 } });
    const connection = { baseUrl: "https://example.invalid/v1", api: "openai-completions" };
    const supersededKey = () =>
      Object.keys(
        fixtureCatalogue().providers.find((provider) => provider.id === named().provider)?.superseded ?? {},
      )[0] ?? "";

    it("drops every whole entry the catalogue defines, and leaves every other byte as it was", async () => {
      const { provider, id, row } = named();
      const removed = fixtureRemoved();
      const catalogueEntries = [
        entry(id),
        entry(row.otherIds?.[0] ?? ""),
        entry(`${id.toUpperCase()}-20260201`),
        entry(supersededKey()),
      ];
      const input = {
        agents: { defaults: { model: { primary: named().ref } } },
        models: {
          mode: "merge",
          providers: {
            [provider]: { ...connection, models: catalogueEntries },
            [removed.provider]: { ...connection, models: [entry(removed.id)] },
          },
        },
      };
      writeConfig(input);
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      // Every config write stamps its own `meta`; the rest must be the input, byte for byte, minus the copies.
      const expected = { ...structuredClone(input), meta: readConfig().meta };
      expected.models.providers[provider].models = [];
      expected.models.providers[removed.provider].models = [];
      expect(nodeFs.readFileSync(configPath, "utf-8")).toBe(`${JSON.stringify(expected, null, 2)}\n`);
      expect(result.edits.every((edit) => edit.action === "drop" && edit.reason === "catalogue-copy")).toBe(true);
      expect(result.edits).toHaveLength(5);
      expect(logger.warns).toContain(
        `[model-routing] ${provider}/${id}: config copy dropped, the catalogue defines it`,
      );
      // Every removed row, exactly as written, is in the day's sidecar under the state dir.
      const sidecar = JSON.parse(nodeFs.readFileSync(removedModelRowsSidecarPath(tmpDir), "utf-8")) as {
        rows: Array<{ provider: string; row: unknown }>;
      };
      expect(sidecar.rows).toEqual([
        ...catalogueEntries.map((row) => ({ provider, row })),
        { provider: removed.provider, row: entry(removed.id) },
      ]);
    });

    it("never touches a provider the catalogue does not curate", async () => {
      const input = {
        models: {
          providers: {
            "player-one-operator-proxy": { ...connection, models: [entry(named().id), entry("own-model")] },
          },
        },
      };
      writeConfig(input);
      const before = nodeFs.readFileSync(configPath, "utf-8");
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.edits).toEqual([]);
      expect(nodeFs.readFileSync(configPath, "utf-8")).toBe(before);
    });

    it("keeps a row the catalogue does not name as the operator's own, and reports it once", async () => {
      const { provider } = named();
      writeConfig({ models: { providers: { [provider]: { ...connection, models: [entry("own-row")] } } } });
      const before = nodeFs.readFileSync(configPath, "utf-8");
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits).toEqual([]);
      expect(nodeFs.readFileSync(configPath, "utf-8")).toBe(before);
      expect(nodeFs.existsSync(removedModelRowsSidecarPath(tmpDir))).toBe(false);
      expect(logger.infos).toContain(
        `[model-routing] ${provider}/own-row is not in the catalogue; kept as the operator's own row`,
      );
      // Reported once, not on every scan.
      const again = makeLogger();
      await checkAndFixModelRouting({ stateDir: tmpDir, logger: again });
      expect(again.infos.some((line) => line.includes("own-row"))).toBe(false);
    });
  });

  describe("remove list (withdrawn models)", () => {
    // Withdrawn ids are read off the shipped remove list by the helper, never named here.
    const withdrawnOnScanned = () => realCatalogue.removed({ provider: "openai-codex" });

    it("drops a withdrawn scalar pin instead of replacing it", async () => {
      const withdrawn = withdrawnOnScanned();
      writeConfig({
        agents: { defaults: { model: { primary: withdrawn.ref } } },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.written).toBe(true);
      expect(result.edits).toHaveLength(1);
      expect(result.edits[0]).toMatchObject({
        path: "agents.defaults.model.primary",
        before: withdrawn.ref,
        after: null,
        action: "drop",
        reason: "removed",
      });
      // Slot deleted -- resolver falls back to the system default. NOT replaced
      // with the provider's flagship.
      expect(readConfig().agents.defaults.model.primary).toBeUndefined();
      expect(logger.warns.some((m) => m.includes("withdrawn model"))).toBe(true);
    });

    it("drops a withdrawn entry from a fallback array", async () => {
      writeConfig({
        agents: {
          defaults: {
            model: {
              primary: `anthropic/${ANTHROPIC_FLAGSHIP}`,
              fallbacks: [`anthropic/${ANTHROPIC_FLAGSHIP}`, withdrawnOnScanned().ref],
            },
          },
        },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits).toHaveLength(1);
      expect(result.edits[0]).toMatchObject({ action: "drop", reason: "removed" });
      expect(readConfig().agents.defaults.model.fallbacks).toEqual([`anthropic/${ANTHROPIC_FLAGSHIP}`]);
    });

    it("leaves a withdrawn id in deprecated compaction.model unchanged", async () => {
      const bare = realCatalogue.removed({ anyProvider: true }).id;
      writeConfig({
        agents: { defaults: { compaction: { model: bare } } },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits).toEqual([]);
      expect(result.written).toBe(false);
      expect(readConfig().agents.defaults.compaction.model).toBe(bare);
    });

    it("leaves a suffixed variant of a withdrawn id to staleness (replaced, not dropped)", async () => {
      const withdrawn = withdrawnOnScanned();
      writeConfig({
        agents: { defaults: { model: { primary: `${withdrawn.ref}-spark` } } },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      // The suffixed id is not on the remove list ($-anchored), so it falls
      // through to ordinary staleness handling: replaced with the flagship.
      expect(result.edits[0]).toMatchObject({ action: "replace" });
      expect(result.edits[0].after).toBe(`${withdrawn.provider}/${realCatalogue.recommended(withdrawn.provider).id}`);
    });

    it("drops a provider-scoped withdrawn pin without touching the same id elsewhere", async () => {
      const withdrawn = realCatalogue.removed({ anyProvider: false });
      writeConfig({
        agents: {
          defaults: {
            imageGenerationModel: { primary: withdrawn.ref },
            model: {
              primary: withdrawn.ref,
              fallbacks: [`ollama/${withdrawn.id}`, withdrawn.id],
            },
          },
        },
      });

      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.edits).toHaveLength(2);
      for (const edit of result.edits) {
        expect(edit).toMatchObject({ before: withdrawn.ref, action: "drop", reason: "removed" });
      }

      const cfg = readConfig();
      expect(cfg.agents.defaults.imageGenerationModel.primary).toBeUndefined();
      expect(cfg.agents.defaults.model.primary).toBeUndefined();
      // The same id on a local Ollama server, or bare, is a different model.
      expect(cfg.agents.defaults.model.fallbacks).toEqual([`ollama/${withdrawn.id}`, withdrawn.id]);
    });
  });
});
