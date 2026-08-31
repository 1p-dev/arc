import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../../plugins/sdk-alias.js";
import {
  getInlineLoopStop,
  recordToolCallOutcome,
  resetFailureLoop,
} from "./failure-loop-tracker.js";

/**
 * The failure streak is ONE per process across the plugin loader's second
 * graph. The counting happens in the plugin's before_message_write hook (the
 * tool-result writer) and the STOP is read back on the same channel, but the
 * cross-run warning is read by the prompt builder and the gateway's own
 * consumers -- through the seam, which the loader evaluates a second time.
 * Two half-maps would each count to one and never reach the threshold: the
 * loop this module exists to break would run forever, silently.
 */

type TrackerModule = typeof import("./failure-loop-tracker.js");

const SESSION = "agent:zz-tracker-graph:probe";
let pluginGraph: TrackerModule;

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  // The premise guard names a LIVE subpath: easy-tool-visibility died with chunk 23's
  // cutover, and the aliasing fact it proved is per-loader, not per-seam.
  expect(aliasMap["easy/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );

  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import(
    join(dirname(fileURLToPath(import.meta.url)), "failure-loop-tracker.ts"),
  )) as TrackerModule;
  // The seam died with chunk 23's tool cutover; the proof compiles the module
  // by path -- the same second evaluation any transitive plugin-graph import
  // gets.
});

beforeEach(() => {
  resetFailureLoop(SESSION);
});

describe("the failure-loop store is one across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginGraph.recordToolCallOutcome).not.toBe(recordToolCallOutcome);
    expect(pluginGraph.getInlineLoopStop).not.toBe(getInlineLoopStop);
  });

  it("counts a streak the plugin graph records and answers it in core", () => {
    for (let i = 0; i < 2; i += 1) {
      pluginGraph.recordToolCallOutcome({
        sessionKey: SESSION,
        toolName: "zz_probe",
        isError: true,
        resultText: "Tool zz_probe not found",
        notFoundCase: "unknown",
      });
    }
    expect(getInlineLoopStop(SESSION)).toContain("does not exist on this platform (failed 2x");
  });

  it("counts a streak core records and answers it in the plugin graph", () => {
    for (let i = 0; i < 2; i += 1) {
      recordToolCallOutcome({
        sessionKey: SESSION,
        toolName: "zz_probe",
        isError: true,
        resultText: "Tool zz_probe not found",
        notFoundCase: "policy_denied",
      });
    }
    expect(pluginGraph.getInlineLoopStop(SESSION)).toContain(
      "is not in your role's tool policy (failed 2x",
    );
  });

  it("shares the reset: a success in one graph clears the other's streak", () => {
    pluginGraph.recordToolCallOutcome({
      sessionKey: SESSION,
      toolName: "zz_probe",
      isError: true,
      resultText: "Tool zz_probe not found",
    });
    recordToolCallOutcome({ sessionKey: SESSION, toolName: "zz_probe", isError: false });
    pluginGraph.recordToolCallOutcome({
      sessionKey: SESSION,
      toolName: "zz_probe",
      isError: true,
      resultText: "Tool zz_probe not found",
    });
    // Back to a streak of one, so no STOP: the success was seen by both.
    expect(getInlineLoopStop(SESSION)).toBeNull();
  });

  it("shares the thresholds", () => {
    expect(pluginGraph.NOT_FOUND_THRESHOLD).toBe(2);
    expect(pluginGraph.REPEATED_FAILURE_THRESHOLD).toBe(8);
  });
});
