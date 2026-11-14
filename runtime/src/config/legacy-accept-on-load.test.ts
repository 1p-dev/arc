/**
 * A config is never refused for a key this build retired (operator, 2026-11-14):
 * the dry run on a copy of mai's stores found `loadConfig` refusing a stored
 * `agents.defaults.judgementModel`, which would have stopped an upgraded
 * instance from loading its config. A key retired in 4.0.29 is accepted on
 * load: validation checks the config without it, and still reports it, so the
 * boot's legacy migration removes it from the file once the seed has carried
 * what it held. Any other legacy entry still refuses, as before.
 */
import { describe, expect, it } from "vitest";
import { acceptedRetiredKeyPaths, findLegacyConfigIssues } from "./legacy.js";
import { validateConfigObjectRaw } from "./validation.js";

const STORED = {
  agents: {
    defaults: {
      judgementModel: "openai/gpt-6-luna",
      pdfModel: { primary: "openai/gpt-5-mini" },
      pdfMaxPages: 25,
      memorySearch: { provider: "openai", fallback: "voyage" },
    },
    list: [{ id: "main", memorySearch: { fallback: "voyage" } }],
  },
};

describe("a key this build retired, in a stored config", () => {
  it("loads: validation checks the config without it, and the config given is not changed", () => {
    const given = structuredClone(STORED);
    const res = validateConfigObjectRaw(given);
    expect(res.ok).toBe(true);
    const checked = res.ok ? JSON.stringify(res.config) : "";
    expect(checked).not.toContain("judgementModel");
    expect(checked).not.toContain("pdfModel");
    expect(checked).not.toContain("voyage");
    expect(checked).toContain("pdfMaxPages");
    expect(given).toEqual(STORED);
  });

  it("is still reported as a legacy entry, so the boot's migration removes it", () => {
    expect(findLegacyConfigIssues(STORED).map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        "agents.defaults.judgementModel",
        "agents.defaults.pdfModel",
        "agents.defaults.memorySearch",
        "agents.list",
      ]),
    );
  });

  it("names each path the boot's migration write must unset, since the write merges onto the file as stored", () => {
    expect(acceptedRetiredKeyPaths(STORED)).toEqual([
      ["agents", "defaults", "memorySearch", "fallback"],
      ["agents", "defaults", "judgementModel"],
      ["agents", "defaults", "pdfModel"],
      ["agents", "list", "0", "memorySearch", "fallback"],
    ]);
    expect(acceptedRetiredKeyPaths({ agents: { defaults: { pdfMaxPages: 3 } } })).toEqual([]);
  });

  it("leaves every other legacy entry refusing the config, as before", () => {
    const res = validateConfigObjectRaw({ ...STORED, memorySearch: { provider: "openai" } });
    expect(res.ok).toBe(false);
    expect(res.ok ? [] : res.issues.map((issue) => issue.path)).toEqual(["memorySearch"]);
  });
});
