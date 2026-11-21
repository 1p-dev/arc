import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CODEX_ACP_VERSION } from "../../canon/harnesses/index.js";
import { CODEX_BASE_INSTRUCTIONS, CODEX_BASE_INSTRUCTIONS_VERSION } from "./codex-base-instructions.js";
import { installCodexEndpointHome } from "./codex-endpoint-home.js";
import {
  CODEX_MODEL_CATALOG_FILE,
  type CodexCatalogModel,
  codexKnowsModel,
  parseCodexCatalogue,
  readCodexBundledCatalogue,
  renderCodexModelCatalog,
  resetCodexBundledCatalogueForTests,
} from "./codex-model-catalog.js";

// A routed Codex knows a model only from its catalogue: one newer than its release ran on fallback metadata, and the
// warning ("Model metadata for `gpt-6.2-sol` not found. Defaulting to fallback metadata") reached the operator at the
// head of Codex's answer (roll 133 on mai). A catalogue in the config replaces Codex's bundled one, so Arc's is the
// bundled one with the served models Codex does not know added, each from its row, and none when Codex knows them all.

/** A bundled model as Codex prints it: its own instructions, tools and window (trimmed to what these cases read). */
const bundledModel = (slug: string): CodexCatalogModel => ({
  slug,
  base_instructions: `${slug}'s own instructions`,
  apply_patch_tool_type: "freeform",
  context_window: 272_000,
  visibility: "list",
});
const BUNDLED = [bundledModel("gpt-6-sol"), bundledModel("gpt-6-luna"), bundledModel("gpt-5.6-luna")];
const LADDER = { levels: ["low", "medium", "high", "xhigh", "max"], default: "high" };

const MODELS = {
  main: "gpt-6.2-sol",
  provider: "openai-codex",
  served: [
    { id: "gpt-6-sol", names: {}, contextWindow: 872_000, maxTokens: 128_000, effort: LADDER },
    { id: "gpt-6.2-astra", names: {}, effort: { levels: ["off", "low", "high", "adaptive"], default: "adaptive" } },
    { id: "gpt-6.2-sol", names: {}, contextWindow: 872_000, maxTokens: 128_000, effort: LADDER },
  ],
};

/** The fields Codex 0.156.1 requires of a catalogue model (`ModelInfo`, no serde default), instructions included. */
const REQUIRED = [
  "slug",
  "display_name",
  "supported_reasoning_levels",
  "shell_type",
  "visibility",
  "supported_in_api",
  "priority",
  "support_verbosity",
  "truncation_policy",
  "experimental_supported_tools",
  "base_instructions",
];

const dirs: string[] = [];
afterEach(async () => {
  resetCodexBundledCatalogueForTests();
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const catalogOf = (text: string | undefined) => (JSON.parse(text ?? "{}") as { models: CodexCatalogModel[] }).models;

describe("the model catalogue a routed Codex is given", () => {
  it("is Codex's bundled models as they are, then each served model it does not know, the session's first", () => {
    const models = catalogOf(renderCodexModelCatalog(MODELS, BUNDLED));
    expect(models.map((model) => model.slug)).toEqual([
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-luna",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
    ]);
    // A model Codex knows keeps its own entry: its tools and instructions, not Arc's.
    expect(models.slice(0, 3)).toEqual(BUNDLED);

    const [sol, astra] = models.slice(3);
    expect(sol).toMatchObject({
      context_window: 872_000,
      max_context_window: 872_000,
      // Codex has no output cap: it compacts while a whole reply of the row's cap still fits.
      auto_compact_token_limit: 744_000,
      default_reasoning_level: "high",
      visibility: "list",
      priority: 0,
      base_instructions: CODEX_BASE_INSTRUCTIONS,
    });
    expect((sol?.supported_reasoning_levels as { effort: string }[] | undefined)?.map((level) => level.effort)).toEqual(
      LADDER.levels,
    );
    // Off is Codex's `none`, `adaptive` is no Codex effort, and a row with no window gets Codex's own fallback.
    expect(
      (astra?.supported_reasoning_levels as { effort: string }[] | undefined)?.map((level) => level.effort),
    ).toEqual(["none", "low", "high"]);
    expect(astra).not.toHaveProperty("default_reasoning_level");
    expect(astra).toMatchObject({ context_window: 272_000, max_context_window: 272_000 });
    expect(astra).not.toHaveProperty("auto_compact_token_limit");
    for (const model of [sol, astra]) {
      for (const field of REQUIRED) {
        expect(model, `${String(model?.slug)}.${field}`).toHaveProperty(field);
      }
    }
  });

  it("is not written when Codex knows every served model, or its bundled catalogue is not in hand", () => {
    const known = { ...MODELS, main: "gpt-6-sol", served: [MODELS.served[0], { id: "gpt-6-luna", names: {} }] };
    expect(renderCodexModelCatalog(known, BUNDLED)).toBeUndefined();
    expect(renderCodexModelCatalog(MODELS, undefined)).toBeUndefined();
    expect(renderCodexModelCatalog({ served: [] }, BUNDLED)).toBeUndefined();
  });

  it("knows a model the way Codex finds it: by the longest slug it starts with, and once without a namespace", () => {
    expect(codexKnowsModel("gpt-6-sol", BUNDLED)).toBe(true);
    expect(codexKnowsModel("gpt-6-sol-2026-09-22", BUNDLED)).toBe(true);
    expect(codexKnowsModel("openai/gpt-6-luna", BUNDLED)).toBe(true);
    // Codex strips only a plain provider id.
    expect(codexKnowsModel("my.ns/gpt-6-luna", BUNDLED)).toBe(false);
    expect(codexKnowsModel("gpt-6.2-sol", BUNDLED)).toBe(false);
  });
});

describe("Codex's bundled catalogue", () => {
  it("is printed once per gateway process by the pinned codex-acp's Codex, shared by every start", async () => {
    let printed = 0;
    const print = async () => {
      printed += 1;
      return `${JSON.stringify({ models: BUNDLED })}\n`;
    };
    const [first, second] = await Promise.all([readCodexBundledCatalogue(print), readCodexBundledCatalogue(print)]);
    expect(first).toEqual(BUNDLED);
    expect(second).toEqual(BUNDLED);
    expect(await readCodexBundledCatalogue(print)).toEqual(BUNDLED);
    expect(printed).toBe(1);
  });

  it("is not in hand when Codex cannot be run, and that is remembered for the process", async () => {
    let printed = 0;
    const fails = async () => {
      printed += 1;
      return undefined;
    };
    expect(await readCodexBundledCatalogue(fails)).toBeUndefined();
    expect(await readCodexBundledCatalogue(fails)).toBeUndefined();
    expect(printed).toBe(1);
  });

  it("is refused whole when it holds a model Codex would refuse back", () => {
    expect(parseCodexCatalogue(JSON.stringify({ models: [{ slug: "gpt-6-sol" }] }))).toBeUndefined();
    expect(parseCodexCatalogue('{"models": []}')).toBeUndefined();
    expect(parseCodexCatalogue("npm warn\nnot json")).toBeUndefined();
    expect(parseCodexCatalogue(`npm notice\n${JSON.stringify({ models: BUNDLED })}\n`)).toEqual(BUNDLED);
  });

  it("carries the instructions of the Codex the pinned codex-acp runs, so a raised pin refreshes them", () => {
    // codex-acp 1.13.1 runs Codex 0.156.1 (mcp-agent-command.ts). Raise both together: the instructions are that
    // Codex's own for a model it does not know (codex-base-instructions.ts says where they come from).
    expect({ codexAcp: CODEX_ACP_VERSION, instructions: CODEX_BASE_INSTRUCTIONS_VERSION }).toEqual({
      codexAcp: "1.13.1",
      instructions: "rust-v0.156.1",
    });
    expect(CODEX_BASE_INSTRUCTIONS).toMatch(/^You are a coding agent running in the Codex CLI/u);
    expect(CODEX_BASE_INSTRUCTIONS).not.toContain("update_plan");
  });
});

describe("the Codex home a routed session is given", () => {
  it("writes Arc's catalogue beside the config, which names it before any table, both 0600", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "codex-endpoint-home-"));
    dirs.push(stateDir);
    const home = await installCodexEndpointHome({
      baseUrl: "http://127.0.0.1:4321/proxy/openai/v1",
      models: MODELS,
      stateDir,
      readBundled: async () => BUNDLED,
    });

    const catalogPath = path.join(home, CODEX_MODEL_CATALOG_FILE);
    const config = await readFile(path.join(home, "config.toml"), "utf8");
    const lines = config.split("\n");
    const named = lines.findIndex((line) => line === `model_catalog_json = ${JSON.stringify(catalogPath)}`);
    expect(named).toBeGreaterThan(-1);
    expect(named).toBeLessThan(lines.findIndex((line) => line.startsWith("[")));
    expect(config).toContain('model = "gpt-6.2-sol"');
    expect(catalogOf(await readFile(catalogPath, "utf8"))).toHaveLength(5);
    for (const file of [catalogPath, path.join(home, "config.toml")]) {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
  });

  it("names no catalogue when the bundled one cannot be read, and Codex runs on its own as before", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "codex-endpoint-home-"));
    dirs.push(stateDir);
    const home = await installCodexEndpointHome({
      baseUrl: "http://127.0.0.1:4321/proxy/openai/v1",
      models: MODELS,
      stateDir,
      readBundled: async () => undefined,
    });
    expect(await readFile(path.join(home, "config.toml"), "utf8")).not.toContain("model_catalog_json");
  });
});
