import { describe, expect, it } from "vitest";
import { HARNESSES } from "../../canon/harnesses/index.js";
import { parseHarnessPoolRecord } from "./list.js";
import { harnessSettingsView, resolveHarnessSessionReporting, withHarnessSetting } from "./reporting.js";

// A-1125-41a (Frank, 25 Nov 2026, 14:46): "leave the claude thing off by default for all". Both settings are off
// unless the operator turns one on, for every harness and account.

describe("a harness's reporting settings", () => {
  it("are both off with nothing chosen", () => {
    expect(resolveHarnessSessionReporting(undefined)).toEqual({ reporting: false, connectors: false });
    expect(resolveHarnessSessionReporting({ accounts: [] } as never)).toEqual({ reporting: false, connectors: false });
  });

  it("follow the operator's choice", () => {
    expect(resolveHarnessSessionReporting({ reporting: "on" })).toEqual({ reporting: true, connectors: false });
    expect(resolveHarnessSessionReporting({ reporting: "off", connectors: "on" })).toEqual({
      reporting: false,
      connectors: true,
    });
  });

  it("are kept with the list, and a choice put back on its default leaves the accounts alone", () => {
    const record = withHarnessSetting({ accounts: [{ profileId: "anthropic:work" }], out: ["x"] }, "reporting", "on");
    expect(parseHarnessPoolRecord(JSON.parse(JSON.stringify(record)))).toMatchObject({
      accounts: [{ profileId: "anthropic:work" }],
      out: ["x"],
      reporting: "on",
    });
    expect(withHarnessSetting(record, "reporting", "default")).toEqual({
      accounts: [{ profileId: "anthropic:work" }],
      out: ["x"],
    });
    // Anything else stored there reads as no choice, so off.
    expect(parseHarnessPoolRecord({ accounts: [], reporting: "maybe" })?.reporting).toBeUndefined();
  });

  it("show Claude Code's switches, what off stops, its connectors, and whether each was chosen", () => {
    const view = harnessSettingsView(HARNESSES.claude, { connectors: "on" });
    expect(view).toMatchObject({
      maker: "Anthropic",
      reporting: { on: false, source: "default" },
      connectors: { on: true, source: "chosen", choice: "on", service: "claude.ai" },
    });
    expect(view.reporting?.switches).toContain("DISABLE_TELEMETRY=1");
    expect(view.reporting?.alsoStops).toContain("auto-update");
    expect(view.reporting?.note).toContain("Pro, Max or Ultra");
    expect(view.connectors?.switches).toBe("ENABLE_CLAUDEAI_MCP_SERVERS=false");
    expect(view.connectors?.doc).toMatch(/^https:/u);
  });

  it("show no switch for OpenCode, which sends no reports of its own, and no connectors but Claude Code's", () => {
    const view = harnessSettingsView(HARNESSES.opencode, undefined);
    expect(view.reporting).toBeUndefined();
    expect(view.noReporting).toMatch(/no usage reports/u);
    for (const id of ["codex", "gemini", "copilot", "kimi", "opencode"] as const) {
      expect(harnessSettingsView(HARNESSES[id], undefined).connectors, id).toBeUndefined();
    }
    expect(harnessSettingsView(HARNESSES.copilot, undefined).reporting?.switches).toBe("--disable-client-telemetry");
  });
});
