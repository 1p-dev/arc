import { describe, expect, it } from "vitest";
import {
  normalizeRouterToolNamesInArgs,
  resolveOcToolAlias,
  stripBareRouterPrefix,
  stripRouterMcpToolPrefix,
} from "./tool-name-alias.js";

const REGISTERED = new Set([
  "site_admin",
  "operator_notes",
  "onboarding_complete",
  "panel_command",
  "edit",
  "read",
  "oc_cron",
  "oc_sessions_history",
]);
const exists = (name: string) => REGISTERED.has(name);

describe("stripRouterMcpToolPrefix", () => {
  it("recognizes any router word triple by shape without a word list", () => {
    expect(stripRouterMcpToolPrefix("mcp__holiday_marriage__people_site_admin")).toBe("site_admin");
    expect(stripRouterMcpToolPrefix("mcp__holiday_marriage__verify_operator_notes")).toBe("operator_notes");
    expect(stripRouterMcpToolPrefix("mcp__holiday_marriage__vibrant_onboarding_complete")).toBe("onboarding_complete");
    expect(stripRouterMcpToolPrefix("mcp__holiday_marriage__runway_panel_command")).toBe("panel_command");
    expect(stripRouterMcpToolPrefix("mcp__holiday_marriage__donor_edit")).toBe("edit");
    expect(stripRouterMcpToolPrefix("mcp__holiday_marriage__sleep_read")).toBe("read");
    expect(stripRouterMcpToolPrefix("mcp__copper_lantern__velvet_oc_cron")).toBe("oc_cron");
  });

  it("ignores names that do not match the router shape", () => {
    expect(stripRouterMcpToolPrefix("read")).toBeUndefined();
    expect(stripRouterMcpToolPrefix("mcp__player-one__read")).toBeUndefined();
    expect(stripRouterMcpToolPrefix("mcp__single__word_read")).toBeUndefined();
    expect(stripRouterMcpToolPrefix("mcp__holiday_marriage__read")).toBeUndefined();
  });
});

describe("stripBareRouterPrefix", () => {
  it("strips one leading word only when the remainder contains an underscore and the prefix is not oc_", () => {
    expect(stripBareRouterPrefix("logic_site_admin")).toBe("site_admin");
    expect(stripBareRouterPrefix("during_operator_notes")).toBe("operator_notes");
    expect(stripBareRouterPrefix("bullet_onboarding_complete")).toBe("onboarding_complete");
    expect(stripBareRouterPrefix("stay_panel_command")).toBe("panel_command");
    expect(stripBareRouterPrefix("kangaroo_ui_show")).toBe("ui_show");
  });

  it("ignores one-word remainders, oc_ prefixes, and full mcp__ names", () => {
    expect(stripBareRouterPrefix("machine_edit")).toBeUndefined();
    expect(stripBareRouterPrefix("item_read")).toBeUndefined();
    expect(stripBareRouterPrefix("vault_read")).toBeUndefined();
    expect(stripBareRouterPrefix("file_edit")).toBeUndefined();
    expect(stripBareRouterPrefix("shell_exec")).toBeUndefined();
    expect(stripBareRouterPrefix("oc_site_admin")).toBeUndefined();
    expect(stripBareRouterPrefix("OC_site_admin")).toBeUndefined();
    expect(stripBareRouterPrefix("mcp__holiday_marriage__sleep_read")).toBeUndefined();
  });
});

describe("resolveOcToolAlias with router-prefixed tool names", () => {
  it("resolves router-prefixed registered tools and bare oc_ spellings to their canonical names", () => {
    expect(resolveOcToolAlias("mcp__holiday_marriage__people_site_admin", exists)).toBe("site_admin");
    expect(resolveOcToolAlias("mcp__holiday_marriage__sleep_read", exists)).toBe("read");
    expect(resolveOcToolAlias("mcp__copper_lantern__velvet_oc_cron", exists)).toBe("oc_cron");
    expect(resolveOcToolAlias("mcp__copper_lantern__velvet_cron", exists)).toBe("oc_cron");
  });

  it("always lets an exact registered name win over stripping the router prefix", () => {
    const withRealMcp = (name: string) => name === "mcp__holiday_marriage__sleep_read" || REGISTERED.has(name);
    expect(resolveOcToolAlias("mcp__holiday_marriage__sleep_read", withRealMcp)).toBe(
      "mcp__holiday_marriage__sleep_read",
    );
  });

  it("returns undefined for router-shaped names that lead to no registered tool, double-wrapped names, or bare prefixes", () => {
    expect(resolveOcToolAlias("mcp__holiday_marriage__sleep_unknown_tool", exists)).toBeUndefined();
    expect(resolveOcToolAlias("mcp__alpha_beta__gamma_mcp__delta_epsilon__zeta_read", exists)).toBeUndefined();
    expect(resolveOcToolAlias("logic_site_admin", exists)).toBeUndefined();
  });
});

describe("normalizeRouterToolNamesInArgs", () => {
  it("rewrites only tool-name fields for tools that name tools in their arguments", () => {
    expect(
      normalizeRouterToolNamesInArgs(
        "tools_load",
        {
          tools: [
            "mcp__holiday_marriage__people_site_admin",
            "mcp__holiday_marriage__sleep_read",
            "sessions_history",
            "mcp__holiday_marriage__sleep_missing",
          ],
          call: { path: "mcp__holiday_marriage__sleep_read" },
        },
        exists,
      ),
    ).toEqual({
      tools: ["site_admin", "read", "sessions_history", "mcp__holiday_marriage__sleep_missing"],
      call: { path: "mcp__holiday_marriage__sleep_read" },
    });

    expect(
      normalizeRouterToolNamesInArgs("tools_load", { tools: "mcp__holiday_marriage__donor_edit" }, exists),
    ).toEqual({ tools: "edit" });

    expect(
      normalizeRouterToolNamesInArgs("tools_load", { names: ["mcp__copper_lantern__velvet_cron"] }, exists),
    ).toEqual({ names: ["oc_cron"] });

    expect(
      normalizeRouterToolNamesInArgs(
        "tools_search",
        { name: "mcp__holiday_marriage__sleep_read", query: "mcp__holiday_marriage__sleep_read" },
        exists,
      ),
    ).toEqual({ name: "read", query: "mcp__holiday_marriage__sleep_read" });

    expect(
      normalizeRouterToolNamesInArgs(
        "tools_manage",
        { action: "force", tool: "mcp__holiday_marriage__people_site_admin" },
        exists,
      ),
    ).toEqual({ action: "force", tool: "site_admin" });

    expect(
      normalizeRouterToolNamesInArgs(
        "pins",
        { action: "add", kind: "tool", value: "mcp__holiday_marriage__sleep_read" },
        exists,
      ),
    ).toEqual({ action: "add", kind: "tool", value: "read" });

    expect(
      normalizeRouterToolNamesInArgs(
        "teammate",
        {
          action: "start",
          tools: ["mcp__holiday_marriage__sleep_read", "mcp__holiday_marriage__donor_edit"],
          message: "Keep mcp__holiday_marriage__sleep_read verbatim",
        },
        exists,
      ),
    ).toEqual({
      action: "start",
      tools: ["read", "edit"],
      message: "Keep mcp__holiday_marriage__sleep_read verbatim",
    });
  });

  it("never touches text, commands, files, context_search, non-tool pins, non-start teammate calls, or prototype keys", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["exec", { command: "echo mcp__holiday_marriage__sleep_read" }],
      ["write", { path: "mcp__holiday_marriage__sleep_read.md", content: "mcp__holiday_marriage__sleep_read" }],
      ["oc_message", { action: "send", message: "mcp__holiday_marriage__sleep_read" }],
      ["pins", { action: "add", kind: "text", value: "mcp__holiday_marriage__sleep_read" }],
      ["pins", { action: "add", kind: "file", value: "mcp__holiday_marriage__sleep_read" }],
      ["teammate", { action: "send", tools: ["mcp__holiday_marriage__sleep_read"], message: "hi" }],
      [
        "context_search",
        {
          query: "mcp__holiday_marriage__sleep_read",
          keywords: "mcp__holiday_marriage__sleep_read",
          brief: "mcp__holiday_marriage__sleep_read",
        },
      ],
      ["constructor", { tools: ["mcp__holiday_marriage__sleep_read"] }],
      ["toString", { name: "mcp__holiday_marriage__sleep_read" }],
    ];
    for (const [toolName, args] of cases) {
      expect(normalizeRouterToolNamesInArgs(toolName, args, exists)).toBe(args);
    }
  });

  it("keeps a registered MCP tool with router shape unchanged and never mutates input arguments", () => {
    const withRealMcp = (name: string) => name === "mcp__holiday_marriage__sleep_read" || REGISTERED.has(name);
    const mcpArgs = { tools: ["mcp__holiday_marriage__sleep_read"] };
    expect(normalizeRouterToolNamesInArgs("tools_load", mcpArgs, withRealMcp)).toBe(mcpArgs);

    const routerArgs = { tools: ["mcp__holiday_marriage__sleep_read"] };
    const snapshot = JSON.stringify(routerArgs);
    const normalized = normalizeRouterToolNamesInArgs("tools_load", routerArgs, exists);
    expect(normalized).toEqual({ tools: ["read"] });
    expect(JSON.stringify(routerArgs)).toBe(snapshot);

    const bareArgs = { tools: ["logic_site_admin", "machine_edit", "item_read"] };
    expect(normalizeRouterToolNamesInArgs("tools_load", bareArgs, exists)).toBe(bareArgs);
  });
});
