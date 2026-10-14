import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../plugins/sdk-alias.js";
import {
  buildFailuresWarning,
  clearFailures,
  consumeSuccessHint,
  hasUnresolvedFailures,
  recordToolFailure,
  TOOL_SUCCESS_AFTER_FAILURE_HINT,
} from "./turn-failures.js";

/**
 * The per-turn failure ledger is ONE per process across the plugin loader's
 * second graph.
 *
 * The two halves genuinely sit on either side of the seam: the runtime hooks
 * record a failed tool call and consume the success hint from plugin code,
 * which reaches this module through `player-one/plugin-sdk/player-one-memory`; the prompt
 * builder reads the warning back in the runtime. Split the ledger and the
 * recorder fills one half while the reader looks at the other -- the agent's
 * failures never reach the next system prompt, and the success-after-failure
 * hint either never fires or fires on every success because the shown-set
 * was in the other copy. Both are silent: the symptom is an agent repeating
 * the call it just learned to work around.
 */
type TurnFailuresModule = typeof import("./turn-failures.js");

const SESSION = "agent:zz-turn-failures-graph:probe";
let pluginGraph: TurnFailuresModule;

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  // The premise guard names a LIVE subpath: player-one-memory died with chunk 23's
  // cutover, and the aliasing fact it proved is per-loader, not per-seam.
  expect(aliasMap["player-one/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );

  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import(
    join(dirname(fileURLToPath(import.meta.url)), "turn-failures.ts"),
  )) as TurnFailuresModule;
  // The seam died with chunk 23's tool cutover; the proof compiles the module
  // by path -- the same second evaluation any transitive plugin-graph import
  // gets.
}, 120_000);

beforeEach(() => {
  // Both halves, so a leftover entry in one graph can never stand in for the
  // cross-graph read a case is meant to prove. With the ledger shared this is
  // the same call twice; if it ever splits, the cases fail instead of passing
  // on the previous case's residue.
  clearFailures(SESSION);
  pluginGraph.clearFailures(SESSION);
});

describe("the turn-failure ledger is one across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.recordToolFailure).not.toBe(recordToolFailure);
    expect(pluginGraph.consumeSuccessHint).not.toBe(consumeSuccessHint);
    // Same constant either side, so an inline hint written by the plugin and a
    // warning built by the runtime say the same thing.
    expect(pluginGraph.TOOL_SUCCESS_AFTER_FAILURE_HINT).toBe(TOOL_SUCCESS_AFTER_FAILURE_HINT);
  });

  it("reads back in core a failure the plugin graph recorded", () => {
    pluginGraph.recordToolFailure(SESSION, "zz_probe", new Error("boom from the hook"));
    expect(hasUnresolvedFailures(SESSION)).toBe(true);
    const warning = buildFailuresWarning(SESSION);
    expect(warning).toContain("zz_probe");
    expect(warning).toContain("boom from the hook");
  });

  it("fires the success hint in the plugin graph for a failure core recorded", () => {
    recordToolFailure(SESSION, "zz_probe", new Error("boom"));
    expect(pluginGraph.consumeSuccessHint(SESSION)).toBe(true);
  });

  it("shows the success hint once, not once per graph", () => {
    recordToolFailure(SESSION, "zz_probe", new Error("boom"));
    expect(pluginGraph.consumeSuccessHint(SESSION)).toBe(true);
    // The shown-set is shared, so the runtime half stays quiet. Two ledgers
    // would hand the agent the same "you just found the workaround" notice
    // twice for one workaround.
    expect(consumeSuccessHint(SESSION)).toBe(false);
  });

  it("re-arms the hint in both graphs on the next failure", () => {
    recordToolFailure(SESSION, "zz_probe", new Error("boom"));
    expect(consumeSuccessHint(SESSION)).toBe(true);
    pluginGraph.recordToolFailure(SESSION, "zz_probe", new Error("boom again"));
    expect(consumeSuccessHint(SESSION)).toBe(true);
  });

  it("shares the clear: the plugin graph clearing ends the gateway's warning", () => {
    recordToolFailure(SESSION, "zz_probe", new Error("boom"));
    pluginGraph.clearFailures(SESSION);
    expect(hasUnresolvedFailures(SESSION)).toBe(false);
    expect(buildFailuresWarning(SESSION)).toBe("");
  });
});
