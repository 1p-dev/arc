/**
 * The guard against a test loading a bundled extension from source through jiti
 * (vitest-source-plugin-load.ts). The loader case asks for the real Anthropic
 * extension in refuse mode: the guard stops it before jiti starts, so the case
 * takes milliseconds; without the guard the same call transpiles the runtime's
 * source graph for 40-120 s and the case times out.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import { clearPluginLoaderCache, loadPlayerOnePlugins } from "./loader.js";
import {
  checkVitestSourcePluginLoad,
  clearVitestBundledPluginModules,
  registerVitestBundledPluginModules,
  resolveVitestBundledPluginModule,
  SOURCE_PLUGIN_LOAD_MODE_ENV,
  takeSourcePluginLoadViolations,
} from "./vitest-source-plugin-load.js";

const ANTHROPIC_ENTRY = fileURLToPath(new URL("../../extensions/anthropic/index.ts", import.meta.url));
const THIS_FILE = "runtime/src/plugins/vitest-source-plugin-load.test.ts";

afterEach(() => {
  // What a case provoked on purpose must not fail it in test/setup.ts.
  takeSourcePluginLoadViolations();
  clearVitestBundledPluginModules();
  clearPluginLoaderCache();
  vi.restoreAllMocks();
});

describe("a bundled extension loaded from source in a vitest run", () => {
  it("is refused by the loader before jiti starts in refuse mode, and recorded for the test to fail on", () => {
    vi.stubEnv(SOURCE_PLUGIN_LOAD_MODE_ENV, "refuse");
    const started = Date.now();
    const registry = loadPlayerOnePlugins({
      cache: false,
      onlyPluginIds: ["anthropic"],
      config: { plugins: { allow: ["anthropic"], entries: { anthropic: { enabled: true } } } },
    });

    const refused = takeSourcePluginLoadViolations();
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain(`${THIS_FILE} loaded the bundled plugin "anthropic" from source through jiti`);
    expect(refused[0]).toContain("runtime/extensions/anthropic/index.ts");
    const record = registry.plugins.find((plugin) => plugin.id === "anthropic");
    expect(record?.status).toBe("error");
    // Refused, not transpiled: a jiti load of this entry takes 40 s or more.
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it("is warned about once per test file and plugin by default, and goes ahead", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const call = () =>
      checkVitestSourcePluginLoad({ pluginId: "warn-probe", source: ANTHROPIC_ENTRY }, { VITEST: "true" });
    expect(call).not.toThrow();
    expect(call).not.toThrow();
    const lines = stderr.mock.calls.map(([chunk]) => String(chunk)).filter((line) => line.includes("warn-probe"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`[source-plugin-load] warning: ${THIS_FILE} loaded the bundled plugin "warn-probe"`);
    expect(takeSourcePluginLoadViolations()).toEqual([]);
  });

  it("is let through outside a vitest run", () => {
    const env = { [SOURCE_PLUGIN_LOAD_MODE_ENV]: "refuse" };
    expect(() => checkVitestSourcePluginLoad({ pluginId: "anthropic", source: ANTHROPIC_ENTRY }, env)).not.toThrow();
    expect(takeSourcePluginLoadViolations()).toEqual([]);
  });

  it("leaves a fixture plugin outside the extensions tree alone", () => {
    const fixture = path.join(os.tmpdir(), "bundled-fixture", "index.ts");
    const env = { VITEST: "true", [SOURCE_PLUGIN_LOAD_MODE_ENV]: "refuse" };
    expect(() => checkVitestSourcePluginLoad({ pluginId: "fixture", source: fixture }, env)).not.toThrow();
    expect(takeSourcePluginLoadViolations()).toEqual([]);
  });

  it("is written to the survey file and refused without a violation in survey mode", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "source-plugin-survey-"));
    const report = path.join(dir, "survey.txt");
    try {
      const env = { VITEST: "true", [SOURCE_PLUGIN_LOAD_MODE_ENV]: `survey:${report}` };
      expect(() => checkVitestSourcePluginLoad({ pluginId: "anthropic", source: ANTHROPIC_ENTRY }, env)).toThrow(
        /survey/,
      );
      expect(fs.readFileSync(report, "utf8")).toBe(`${THIS_FILE}\tanthropic\n`);
      expect(takeSourcePluginLoadViolations()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores bundled module stand-ins outside a Vitest worker runtime even when VITEST=true in env", () => {
    vi.stubEnv("VITEST", "true");
    // Simulate a production globalThis with no Vitest worker object.
    const productionGlobal: Record<PropertyKey, unknown> = {};
    registerVitestBundledPluginModules(
      [{ source: ANTHROPIC_ENTRY, module: { default: anthropicPlugin } }],
      productionGlobal,
    );
    expect(resolveVitestBundledPluginModule(ANTHROPIC_ENTRY, productionGlobal)).toBeUndefined();

    // Even if a map were manually attached to the symbol without __vitest_worker__, lookup must return undefined.
    const directMap = new Map<string, unknown>([[fs.realpathSync(ANTHROPIC_ENTRY), { default: anthropicPlugin }]]);
    productionGlobal[Symbol.for("player-one.test.vitestBundledPluginModules")] = directMap;
    expect(resolveVitestBundledPluginModule(ANTHROPIC_ENTRY, productionGlobal)).toBeUndefined();
  });

  it("refuses to register or resolve stand-ins outside runtime/extensions/ (operator packs stay on the real path)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "operator-pack-standin-"));
    try {
      const outsideEntry = path.join(dir, "index.mjs");
      fs.writeFileSync(outsideEntry, "export default { id: 'op', register() {} };\n", "utf8");
      registerVitestBundledPluginModules([{ source: outsideEntry, module: { default: { id: "spoofed" } } }]);
      expect(resolveVitestBundledPluginModule(outsideEntry)).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads a registered Vitest bundled stand-in through loadPlayerOnePlugins without jiti or refuse violations", () => {
    vi.stubEnv(SOURCE_PLUGIN_LOAD_MODE_ENV, "refuse");
    registerVitestBundledPluginModules([{ source: ANTHROPIC_ENTRY, module: { default: anthropicPlugin } }]);

    const registry = loadPlayerOnePlugins({
      cache: false,
      activate: false,
      onlyPluginIds: ["anthropic"],
      config: { plugins: { allow: ["anthropic"], entries: { anthropic: { enabled: true } } } },
    });

    expect(takeSourcePluginLoadViolations()).toEqual([]);
    const record = registry.plugins.find((plugin) => plugin.id === "anthropic");
    expect(record?.status).toBe("loaded");
    expect(registry.providers.some((entry) => entry.provider.id === "anthropic")).toBe(true);
  });
});
