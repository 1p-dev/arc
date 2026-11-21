import { describe, expect, it } from "vitest";
import { ownMcpServerMayRun, ownMcpServerNeedsOperator } from "./mcp-servers.js";
import { harnessSettingRefusal } from "./settings.js";

/**
 * What an agent may not widen of what the operator set (`settings.ts`), and
 * when an agent's own MCP server needs the operator's yes (`mcp-servers.ts`).
 * The doors' own tests (`agent-harness/creation.test.ts`, `update.test.ts`)
 * hold the same rules end to end.
 */

const agent = { kind: "agent" } as const;
const operator = { kind: "operator" } as const;

describe("what an agent may not widen", () => {
  it("keeps the machine the operator set, and refuses any other", () => {
    expect(harnessSettingRefusal(agent, { field: "machine", before: "studio", after: "studio" })).toBeNull();
    expect(harnessSettingRefusal(agent, { field: "machine", before: null, after: "studio" })?.error).toBe(
      "harness_machine_operator",
    );
    expect(harnessSettingRefusal(agent, { field: "machine", before: "studio", after: null })?.error).toBe(
      "harness_machine_operator",
    );
  });

  it("refuses computer reach unless the operator set it", () => {
    expect(harnessSettingRefusal(agent, { field: "reach", before: "folder", after: "computer" })?.error).toBe(
      "harness_reach_operator",
    );
    expect(harnessSettingRefusal(agent, { field: "reach", before: undefined, after: "computer" })?.error).toBe(
      "harness_reach_operator",
    );
    expect(harnessSettingRefusal(agent, { field: "reach", before: "computer", after: "computer" })).toBeNull();
    expect(harnessSettingRefusal(agent, { field: "reach", before: "computer", after: "folder" })).toBeNull();
  });

  it("lets an agent turn read-only on, never off", () => {
    expect(harnessSettingRefusal(agent, { field: "readOnly", before: false, after: true })).toBeNull();
    expect(harnessSettingRefusal(agent, { field: "readOnly", before: true, after: false })?.error).toBe(
      "harness_read_only_operator",
    );
  });

  it("refuses a server that needs a secret, naming it", () => {
    const refused = harnessSettingRefusal(agent, { field: "mcpServer", name: "billing", operatorOnly: true });
    expect(refused?.error).toBe("harness_mcp_server_operator");
    expect(refused?.message).toContain("'billing'");
    expect(harnessSettingRefusal(agent, { field: "mcpServer", name: "docs", operatorOnly: false })).toBeNull();
  });

  it("leaves every setting to the operator", () => {
    expect(harnessSettingRefusal(operator, { field: "machine", before: null, after: "studio" })).toBeNull();
    expect(harnessSettingRefusal(operator, { field: "reach", before: "folder", after: "computer" })).toBeNull();
    expect(harnessSettingRefusal(operator, { field: "readOnly", before: true, after: false })).toBeNull();
    expect(harnessSettingRefusal(operator, { field: "mcpServer", name: "billing", operatorOnly: true })).toBeNull();
  });
});

describe("an agent's own MCP server and the operator's yes", () => {
  it("needs the yes only when it names a Vault key", () => {
    expect(ownMcpServerNeedsOperator([])).toBe(false);
    expect(ownMcpServerNeedsOperator(["item-1"])).toBe(true);
  });

  it("runs with a key only on a recorded operator's yes, whatever wrote the row", () => {
    expect(ownMcpServerMayRun({ vaultItems: [], approval: "none" })).toBe(true);
    expect(ownMcpServerMayRun({ vaultItems: ["item-1"], approval: "operator:req-1" })).toBe(true);
    expect(ownMcpServerMayRun({ vaultItems: ["item-1"], approval: "none" })).toBe(false);
    expect(ownMcpServerMayRun({ vaultItems: ["item-1"], approval: "agent:operator:req-1" })).toBe(false);
  });
});
