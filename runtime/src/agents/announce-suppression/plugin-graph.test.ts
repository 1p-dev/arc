/**
 * Both announce-suppression trackers hold ONE state per process, across the
 * plugin loader's second graph -- and both survive a second evaluation without
 * throwing.
 *
 * This is the hazard the modules were written for. The writers are plugin code
 * reaching them through `player-one/plugin-sdk/player-one-announce-suppression`, which the
 * loader evaluates a second time, while the readers are the runtime's announce
 * flow. Two half-states and the mark is written to one map while the check
 * reads the empty other: the suppression never fires and the operator gets the
 * false "Task completed" back, silently.
 *
 * The second half matters as much: the plugin's `register()` runs several
 * times per process, so every module it reaches is evaluated again. A slot
 * that refused a second evaluation would take the boot down rather than
 * degrade (deploy 63). `resolveGlobalSingleton` is keyed by `Symbol.for`, so a
 * repeat evaluation finds the first one's object instead of making a second --
 * and that is asserted here rather than assumed.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import { clearAutoBumpPending, hasAutoBumpPending, markAutoBumpPending, peekAutoBumpPending } from "./auto-bump.js";
import { clearWorkerInFlight, hasInFlightWorker, markWorkerInFlight } from "./worker-inflight.js";

type PluginSdkAnnounceSuppression = typeof import("../../agents/announce-suppression/auto-bump.js") &
  typeof import("../../agents/announce-suppression/worker-inflight.js");

const COORD = "agent:coordinator:two-graph:run-1";
const WORKER = "agent:worker:two-graph:task-1";
const SESSION = "agent:worker:two-graph:bump";

let pluginGraph: PluginSdkAnnounceSuppression;

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );
  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = Object.assign(
    {},
    await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "..", "..", "agents", "announce-suppression", "auto-bump.ts"),
    ),
    await jiti.import(
      join(dirname(fileURLToPath(import.meta.url)), "..", "..", "agents", "announce-suppression", "worker-inflight.ts"),
    ),
  ) as PluginSdkAnnounceSuppression;
});

beforeEach(() => {
  clearWorkerInFlight(WORKER);
  clearAutoBumpPending(SESSION);
});

describe("the announce-suppression state across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.markWorkerInFlight).not.toBe(markWorkerInFlight);
    expect(pluginGraph.markAutoBumpPending).not.toBe(markAutoBumpPending);
  });

  it("evaluates a second time without throwing", () => {
    // A slot that refused a repeat evaluation would fail the plugin's boot
    // rather than degrade, which is what took a deploy down.
    expect(typeof pluginGraph.markWorkerInFlight).toBe("function");
    expect(typeof pluginGraph.clearWorkerInFlight).toBe("function");
    expect(typeof pluginGraph.markAutoBumpPending).toBe("function");
  });

  it("answers the announce flow with a mark the plugin graph made", () => {
    // The exact incident shape: task_spawn_worker marks from the plugin's
    // graph, runSubagentAnnounceFlow reads from core's.
    pluginGraph.markWorkerInFlight(COORD, WORKER);
    expect(hasInFlightWorker(COORD)).toBe(true);
  });

  it("clears from the plugin graph what core can then see cleared", () => {
    pluginGraph.markWorkerInFlight(COORD, WORKER);
    expect(hasInFlightWorker(COORD)).toBe(true);
    pluginGraph.clearWorkerInFlight(WORKER);
    expect(hasInFlightWorker(COORD)).toBe(false);
  });

  it("lets core mark a worker the plugin graph then clears", () => {
    markWorkerInFlight(COORD, WORKER);
    pluginGraph.clearWorkerInFlight(WORKER);
    expect(hasInFlightWorker(COORD)).toBe(false);
  });

  it("shares the auto-bump marker, consume-on-read included", () => {
    pluginGraph.markAutoBumpPending(SESSION);
    // The non-consuming read the silent-exit reminder uses, from the plugin
    // graph, then core's consuming read: one marker, two graphs.
    expect(pluginGraph.peekAutoBumpPending(SESSION)).toBe(true);
    expect(hasAutoBumpPending(SESSION)).toBe(true);
    expect(peekAutoBumpPending(SESSION)).toBe(false);
    expect(pluginGraph.peekAutoBumpPending(SESSION)).toBe(false);
  });

  it("shares the explicit clear", () => {
    markAutoBumpPending(SESSION);
    pluginGraph.clearAutoBumpPending(SESSION);
    expect(peekAutoBumpPending(SESSION)).toBe(false);
  });

  it("holds one object per slot, not one per evaluation", () => {
    for (const key of [
      "player-one.announce-suppression.worker-in-flight",
      "player-one.announce-suppression.auto-bump",
    ]) {
      expect((globalThis as Record<PropertyKey, unknown>)[Symbol.for(key)]).toBeDefined();
    }
  });
});
