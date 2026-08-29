/**
 * The plugin loader aliases `easy/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so outside a dist runtime `platform/gateway-warmup.ts`
 * is evaluated a SECOND time in a registry of its own. That is the production
 * shape here: `plugin/src/boot/init.ts` STARTS the warm-up through the seam,
 * and `health.ready` reads its state -- today through the seam too, and through
 * the gateway module directly the moment `rpc/status.ts` moves.
 *
 * Two copies of a readiness flag would not fail loudly. The gateway would warm
 * the catalogue once and report `idle` forever, or run two warm-ups because
 * each graph saw an empty promise slot. The module has always answered that by
 * keeping its state on `globalThis` rather than in module scope -- which is the
 * right answer and the reason nothing here moves to a `resolveGlobalSingleton`
 * slot -- but "it uses globalThis" is a claim about the code, not evidence
 * about the two graphs. This is the evidence.
 *
 * The readiness files are written for real. They are the contract
 * `easyclaw/src/gateway/easy-auth-http.ts` and the Dockerfile health probe
 * read, the paths are module constants by design, and a spy is not available
 * here anyway (an ESM namespace export cannot be redefined, and the jiti graph
 * would not see a `vi.mock` of `node:fs` in this one). Whatever was at those
 * two paths is saved and restored around the file.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { getGatewayWarmupState, persistGatewayWarmupState } from "./gateway-warmup.js";

type PluginSdkWarmup = typeof import("../plugin-sdk/easy-gateway-warmup.js");

const MARKER = "/tmp/gateway-ready";
const STATUS = "/tmp/gateway-ready.json";

let pluginGraph: PluginSdkWarmup;
const saved = new Map<string, string | null>();

/** The api handle both graphs take; only `runtime.process.isGateway` is read. */
function api(isGateway: boolean) {
  return {
    runtime: { process: { isGateway } },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as never;
}

function warmupGlobals(): Record<string, unknown> {
  return globalThis as Record<string, unknown>;
}

function clearReadinessFiles() {
  for (const file of [MARKER, STATUS]) fs.rmSync(file, { force: true });
}

beforeAll(async () => {
  for (const file of [MARKER, STATUS]) {
    saved.set(file, fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : null);
  }
  clearReadinessFiles();

  const aliasMap = buildPluginLoaderAliasMap(fileURLToPath(import.meta.url));
  // Guards the premise: outside a dist runtime the loader points the SDK at
  // source, which is what puts a second copy of this module in its graph.
  expect(aliasMap["easy/plugin-sdk/easy-gateway-warmup"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/easy-gateway-warmup\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import("easy/plugin-sdk/easy-gateway-warmup")) as PluginSdkWarmup;
});

afterEach(() => {
  delete warmupGlobals().__gatewayWarmupState;
  delete warmupGlobals().__gatewayWarmupPromise;
  delete warmupGlobals().__gatewayReady;
  clearReadinessFiles();
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const [file, content] of saved) {
    if (content === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, content);
  }
});

describe("gateway warm-up across the plugin loader's second graph", () => {
  it("really is a second copy, not the same module twice", () => {
    // If this ever becomes false the rest of the file proves nothing.
    expect(pluginGraph.getGatewayWarmupState).not.toBe(getGatewayWarmupState);
    expect(pluginGraph.ensureGatewayWarmup).toBeTypeOf("function");
  });

  it("seeds the idle state once, so the two graphs do not disagree about a fresh boot", () => {
    // The first reader creates the slot; the second must adopt it rather than
    // write its own, or a `status: idle` object exists twice and the two halves
    // of health.ready answer from different objects.
    const fromPlugin = pluginGraph.getGatewayWarmupState();
    const fromCore = getGatewayWarmupState();
    expect(fromCore).toBe(fromPlugin);
    expect(fromCore.status).toBe("idle");
  });

  it("reads back, in core, the readiness the plugin graph persisted", () => {
    // boot/init.ts drives the warm-up through the seam, in the plugin's graph.
    pluginGraph.persistGatewayWarmupState(
      { status: "ready", finishedAt: "2026-08-29T00:00:00.000Z" },
      api(true),
    );
    // health.ready reads in core's.
    expect(getGatewayWarmupState()).toEqual({
      status: "ready",
      finishedAt: "2026-08-29T00:00:00.000Z",
    });
    // And the external contract both halves share.
    expect(fs.readFileSync(MARKER, "utf-8")).toBe("2026-08-29T00:00:00.000Z");
    expect(JSON.parse(fs.readFileSync(STATUS, "utf-8")).status).toBe("ready");
  });

  it("reads back, in the plugin graph, the readiness core persisted", () => {
    persistGatewayWarmupState({ status: "failed", error: "catalogue chunk missing" }, api(true));
    expect(pluginGraph.getGatewayWarmupState()).toEqual({
      status: "failed",
      error: "catalogue chunk missing",
    });
    // A non-ready status clears the marker and leaves the detail in the JSON.
    expect(fs.existsSync(MARKER)).toBe(false);
    expect(JSON.parse(fs.readFileSync(STATUS, "utf-8")).error).toBe("catalogue chunk missing");
  });

  it("keeps an unowned call inert in BOTH graphs", () => {
    // A utility process must not be able to claim readiness from either side.
    persistGatewayWarmupState({ status: "ready", finishedAt: "x" }, api(false));
    pluginGraph.persistGatewayWarmupState({ status: "ready", finishedAt: "x" }, api(false));
    expect(warmupGlobals().__gatewayWarmupState).toBeUndefined();
    expect(fs.existsSync(MARKER)).toBe(false);
    expect(fs.existsSync(STATUS)).toBe(false);

    // Control: the same two paths ARE writable from both graphs in this
    // fixture, so the absence above is the ownership guard and not a fixture
    // that could never have been written.
    persistGatewayWarmupState({ status: "ready", finishedAt: "control-core" }, api(true));
    expect(fs.readFileSync(MARKER, "utf-8")).toBe("control-core");
    clearReadinessFiles();
    delete warmupGlobals().__gatewayWarmupState;
    pluginGraph.persistGatewayWarmupState(
      { status: "ready", finishedAt: "control-plugin" },
      api(true),
    );
    expect(fs.readFileSync(MARKER, "utf-8")).toBe("control-plugin");
  });
});
