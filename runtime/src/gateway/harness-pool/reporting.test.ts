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

  it("show Antigravity CLI's own flag as its switch, off by default and on only when the operator chose it", () => {
    const view = harnessSettingsView(HARNESSES.antigravity, undefined);
    expect(view.noReporting).toBeUndefined();
    expect(view).toMatchObject({ maker: "Google", reporting: { on: false, source: "default" } });
    expect(view.reporting?.switches).toBe("--disable-telemetry");
    expect(view.reporting?.note).toContain("Enable Telemetry");
    expect(harnessSettingsView(HARNESSES.antigravity, { reporting: "on" }).reporting).toMatchObject({
      on: true,
      source: "chosen",
      choice: "on",
    });
    expect(resolveHarnessSessionReporting({ reporting: "off" }).reporting).toBe(false);
  });

  it("writeHarnessSetting refuses to overwrite unavailable or malformed rows and preserves bindings on healthy rows (Fable P2)", async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { closeRoutingStore, openRoutingStoreHandle, setRoutingDbPathForTests } =
      await import("../../agents/routing/store.js");
    const { readHarnessPoolRecord, writeHarnessPoolRecord } = await import("./list-store.js");
    const { writeHarnessSetting } = await import("./reporting-store.js");
    const dir = mkdtempSync(join(tmpdir(), "p3-1-reporting-strict-"));
    try {
      // 1. Corrupt DB -> refuses to write.
      const corruptDb = join(dir, "corrupt.db");
      writeFileSync(corruptDb, "not-sqlite", "utf8");
      setRoutingDbPathForTests(corruptDb);
      expect(() => writeHarnessSetting("claude", "reporting", "on")).toThrow(/unavailable/);

      // 2. Malformed row in healthy DB -> refuses to overwrite and preserves raw row intact.
      const healthyDb = join(dir, "healthy.db");
      setRoutingDbPathForTests(healthyDb);
      const handle = openRoutingStoreHandle();
      if (!handle) {
        throw new Error("expected healthy routing.db");
      }
      handle.db
        .prepare("INSERT OR REPLACE INTO routing_settings (key, value_json) VALUES (?, ?)")
        .run("harnessPool:claude", "{broken-json");
      expect(() => writeHarnessSetting("claude", "reporting", "on")).toThrow(/malformed/);
      const rowAfter = handle.db
        .prepare("SELECT value_json FROM routing_settings WHERE key = ?")
        .get("harnessPool:claude") as { value_json: string } | undefined;
      expect(rowAfter?.value_json).toBe("{broken-json");

      // 3. Healthy record with poolId -> writeHarnessSetting preserves poolId & routingProfile.
      writeHarnessPoolRecord("claude", { accounts: [], poolId: "studio", routingProfile: "coding" });
      writeHarnessSetting("claude", "reporting", "on");
      expect(readHarnessPoolRecord("claude")).toMatchObject({
        poolId: "studio",
        routingProfile: "coding",
        reporting: "on",
      });
    } finally {
      setRoutingDbPathForTests(null);
      closeRoutingStore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
