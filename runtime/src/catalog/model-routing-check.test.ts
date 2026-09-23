import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
// Curated id lists now live on the runtime-owned catalogue, read through the
// plugin-SDK subpath (aliased to ../runtime/dist/plugin-sdk in vitest.config).
import { curatedSuccessor, recommendedModelForProvider } from "./curated-models.js";
import { checkAndFixModelRouting } from "./model-routing-check.js";

// Flagships are each provider's `recommended: true` row (NOT array[0], which is
// presentation-ordered) -- the exact value model-routing-check rewrites stale
// pins to.
const ANTHROPIC_FLAGSHIP = recommendedModelForProvider("anthropic");
const OPENAI_FLAGSHIP = recommendedModelForProvider("openai");
const CODEX_FLAGSHIP = recommendedModelForProvider("codex");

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
  configPath = nodePath.join(tmpDir, "openclaw.json");
  // After the 2026-06-07 paths-central-resolver refactor, checkAndFixModelRouting
  // resolves openclaw.json via getConfigPath() from the runtime canon (easy-paths seam),
  // which prefers EASY_CONFIG_PATH over <stateDir>/openclaw.json. The test's
  // `stateDir` param is retained for logging only; we point the resolver at the
  // per-test tmp file by setting the env var here.
  previousConfigPath = process.env.EASY_CONFIG_PATH;
  process.env.EASY_CONFIG_PATH = configPath;
});

afterEach(() => {
  if (previousConfigPath === undefined) {
    delete process.env.EASY_CONFIG_PATH;
  } else {
    process.env.EASY_CONFIG_PATH = previousConfigPath;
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

  describe("scalar replacement", () => {
    it("replaces a stale anthropic primary with the flagship", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: "anthropic/claude-opus-4-5" } } },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.written).toBe(true);
      expect(result.edits).toHaveLength(1);
      expect(result.edits[0]).toMatchObject({
        path: "agents.defaults.model.primary",
        before: "anthropic/claude-opus-4-5",
        after: `anthropic/${ANTHROPIC_FLAGSHIP}`,
        action: "replace",
      });
      expect(readConfig().agents.defaults.model.primary).toBe(`anthropic/${ANTHROPIC_FLAGSHIP}`);
    });

    it("replaces a stale openai pin with the openai flagship", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: "openai/gpt-5" } } },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits[0].after).toBe(`openai/${OPENAI_FLAGSHIP}`);
      expect(readConfig().agents.defaults.model.primary).toBe(`openai/${OPENAI_FLAGSHIP}`);
    });

    it("replaces a stale codex pin with the codex flagship", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: "openai-codex/gpt-5.3-codex-spark" } } },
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
            { id: "writer", model: { primary: "anthropic/claude-opus-4-5" } },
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
            telegram: { primary: "openai/gpt-5" },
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
            compaction: { model: "anthropic/claude-opus-4-5" },
            heartbeat: { model: "openai/gpt-5" },
          },
        },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits).toHaveLength(1);
      const cfg = readConfig();
      expect(cfg.agents.defaults.compaction.model).toBe("anthropic/claude-opus-4-5");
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
              fallbacks: [`anthropic/${ANTHROPIC_FLAGSHIP}`, "anthropic/claude-opus-4-5", "openai/gpt-5"],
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
      const luna = curatedSuccessor("openai", "gpt-5.4-mini");
      expect(luna).toBeDefined();
      expect(luna).not.toBe(OPENAI_FLAGSHIP);
      writeConfig({ agents: { defaults: { model: { primary: "openai/gpt-5.4-mini" } } } });
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.edits).toEqual([
        {
          path: "agents.defaults.model.primary",
          before: "openai/gpt-5.4-mini",
          after: `openai/${luna}`,
          action: "replace",
        },
      ]);
      expect(readConfig().agents.defaults.model.primary).toBe(`openai/${luna}`);
    });

    it("replaces a superseded fallback in place, keeping its position", async () => {
      const successor = curatedSuccessor("openai", "gpt-5.4-mini");
      writeConfig({
        agents: {
          defaults: {
            model: {
              primary: `anthropic/${ANTHROPIC_FLAGSHIP}`,
              fallbacks: ["openai/gpt-5.4-mini", "anthropic/claude-sonnet-4-6"],
            },
          },
        },
      });
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.edits.every((e) => e.action === "replace")).toBe(true);
      expect(readConfig().agents.defaults.model.fallbacks).toEqual([
        `openai/${successor}`,
        `anthropic/${curatedSuccessor("anthropic", "claude-sonnet-4-6")}`,
      ]);
    });

    it("moves a per-model setting keyed by a superseded model to its successor's key", async () => {
      const opus = curatedSuccessor("anthropic", "claude-opus-5")!;
      writeConfig({
        agents: {
          defaults: {
            models: {
              "anthropic/claude-opus-5": { alias: "opus" },
              "anthropic/claude-opus-4-8": { params: { cacheRetention: "long" } },
              "anthropic/claude-gone-9": { alias: "gone" },
              "custom-proxy/some-model": { alias: "mine" },
            },
          },
        },
      });
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.written).toBe(true);
      const models = readConfig().agents.defaults.models;
      // Both old keys land on the one successor key, settings merged.
      expect(models[`anthropic/${opus}`]).toEqual({ alias: "opus", params: { cacheRetention: "long" } });
      expect(models["anthropic/claude-opus-5"]).toBeUndefined();
      expect(models["anthropic/claude-opus-4-8"]).toBeUndefined();
      // A dropped curated row with no successor goes; an uncurated provider's key stays.
      expect(models["anthropic/claude-gone-9"]).toBeUndefined();
      expect(models["custom-proxy/some-model"]).toEqual({ alias: "mine" });
    });

    it("keeps the successor's own settings when both keys exist", async () => {
      const opus = curatedSuccessor("anthropic", "claude-opus-5")!;
      writeConfig({
        agents: {
          defaults: {
            models: {
              [`anthropic/${opus}`]: { alias: "current" },
              "anthropic/claude-opus-5": { alias: "old", params: { fastMode: true } },
            },
          },
        },
      });
      await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(readConfig().agents.defaults.models).toEqual({
        [`anthropic/${opus}`]: { alias: "current", params: { fastMode: true } },
      });
    });

    it("logs a per-edit warning showing before/after", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: "anthropic/claude-opus-4-5" } } },
      });
      const logger = makeLogger();
      await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(
        logger.warns.some(
          (m) =>
            m.includes("agents.defaults.model.primary") &&
            m.includes("anthropic/claude-opus-4-5") &&
            m.includes(`anthropic/${ANTHROPIC_FLAGSHIP}`),
        ),
      ).toBe(true);
    });
  });

  describe("scope and non-interference", () => {
    it("leaves bare ids alone (no provider prefix)", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: "claude-opus-4-6" } } },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits).toEqual([]);
      expect(readConfig().agents.defaults.model.primary).toBe("claude-opus-4-6");
    });

    it("leaves non-curated providers alone (openrouter, custom)", async () => {
      writeConfig({
        agents: {
          defaults: {
            model: {
              primary: "openrouter/anthropic/claude-opus-4-5",
              fallbacks: ["my-vllm/qwen-72b", "groq/llama-3"],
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
        agents: { defaults: { model: { primary: "anthropic/claude-opus-4-5" } } },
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
        agents: { defaults: { model: { primary: "anthropic/claude-opus-4-5" } } },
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
              primary: "anthropic/claude-opus-4-5",
              fallbacks: ["anthropic/claude-opus-4-5", `anthropic/${ANTHROPIC_FLAGSHIP}`],
            },
            compaction: { model: "openai/gpt-4o" },
            heartbeat: { model: `openai/${OPENAI_FLAGSHIP}` },
          },
          list: [
            { id: "main", model: { primary: `anthropic/${ANTHROPIC_FLAGSHIP}` } },
            { id: "writer", model: { primary: "anthropic/claude-opus-4-5" } },
            {
              id: "coder",
              model: { primary: "openai-codex/gpt-5.3-codex-spark" },
            },
          ],
        },
        channels: {
          modelByChannel: {
            telegram: { primary: "openai/gpt-5" },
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
      expect(cfg.agents.defaults.compaction.model).toBe("openai/gpt-4o");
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

  describe("remove list (withdrawn models)", () => {
    it("drops a withdrawn scalar pin instead of replacing it", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: "openai-codex/gpt-5.3-codex" } } },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.written).toBe(true);
      expect(result.edits).toHaveLength(1);
      expect(result.edits[0]).toMatchObject({
        path: "agents.defaults.model.primary",
        before: "openai-codex/gpt-5.3-codex",
        after: null,
        action: "drop",
        reason: "removed",
      });
      // Slot deleted -- resolver falls back to the system default. NOT replaced
      // with the codex flagship.
      expect(readConfig().agents.defaults.model.primary).toBeUndefined();
      expect(logger.warns.some((m) => m.includes("withdrawn model"))).toBe(true);
    });

    it("drops a withdrawn entry from a fallback array", async () => {
      writeConfig({
        agents: {
          defaults: {
            model: {
              primary: `anthropic/${ANTHROPIC_FLAGSHIP}`,
              fallbacks: [`anthropic/${ANTHROPIC_FLAGSHIP}`, "openai-codex/gpt-5.3-codex"],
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
      writeConfig({
        agents: { defaults: { compaction: { model: "gpt-5.3-codex" } } },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      expect(result.edits).toEqual([]);
      expect(result.written).toBe(false);
      expect(readConfig().agents.defaults.compaction.model).toBe("gpt-5.3-codex");
    });

    it("leaves the still-curated gpt-5.3-codex-spark to staleness (replaced, not dropped)", async () => {
      writeConfig({
        agents: { defaults: { model: { primary: "openai-codex/gpt-5.3-codex-spark" } } },
      });
      const logger = makeLogger();
      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger });
      // -spark is not on the remove list ($-anchored), so it falls through to
      // ordinary staleness handling: replaced with the codex flagship.
      expect(result.edits[0]).toMatchObject({ action: "replace" });
      expect(result.edits[0].after).toBe(`openai-codex/${CODEX_FLAGSHIP}`);
    });

    it("drops retired Google image and Ollama Cloud pins without touching local Ollama ids", async () => {
      writeConfig({
        agents: {
          defaults: {
            imageGenerationModel: { primary: "google/gemini-3.1-flash-image-preview" },
            model: {
              primary: "cloud-ollama/qwen3-coder:480b",
              fallbacks: ["ollama/qwen3-coder:480b", "qwen3-coder:480b"],
            },
          },
        },
      });

      const result = await checkAndFixModelRouting({ stateDir: tmpDir, logger: makeLogger() });
      expect(result.edits).toHaveLength(2);
      expect(result.edits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            before: "google/gemini-3.1-flash-image-preview",
            action: "drop",
            reason: "removed",
          }),
          expect.objectContaining({
            before: "cloud-ollama/qwen3-coder:480b",
            action: "drop",
            reason: "removed",
          }),
        ]),
      );

      const cfg = readConfig();
      expect(cfg.agents.defaults.imageGenerationModel.primary).toBeUndefined();
      expect(cfg.agents.defaults.model.primary).toBeUndefined();
      expect(cfg.agents.defaults.model.fallbacks).toEqual(["ollama/qwen3-coder:480b", "qwen3-coder:480b"]);
    });
  });
});
