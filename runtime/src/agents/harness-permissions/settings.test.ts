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
  const writable = { reach: "computer", readOnly: false } as const;
  const remote = { kind: "remote", vaultItems: [] } as const;
  const local = { kind: "local", vaultItems: [] } as const;

  it("needs the yes for a Vault key, whatever the agent", () => {
    expect(ownMcpServerNeedsOperator({ kind: "remote", vaultItems: ["item-1"] }, writable)).toBe(true);
    expect(ownMcpServerNeedsOperator(remote, writable)).toBe(false);
  });

  // Security review of arc/ha-int, H2.
  it("needs the yes for a local server unless the agent has computer reach and may write", () => {
    expect(ownMcpServerNeedsOperator(local, writable)).toBe(false);
    expect(ownMcpServerNeedsOperator(local, { reach: "folder", readOnly: false })).toBe(true);
    expect(ownMcpServerNeedsOperator(local, { reach: "computer", readOnly: true })).toBe(true);
    expect(ownMcpServerNeedsOperator(remote, { reach: "folder", readOnly: true })).toBe(false);
  });

  it("runs one that needs the yes only on a recorded operator's yes, whatever wrote the row", () => {
    const folder = { reach: "folder", readOnly: false } as const;
    expect(ownMcpServerMayRun({ ...remote, approval: "none" }, folder)).toBe(true);
    expect(ownMcpServerMayRun({ ...local, approval: "none" }, folder)).toBe(false);
    expect(ownMcpServerMayRun({ ...local, approval: "operator:req-1" }, folder)).toBe(true);
    expect(ownMcpServerMayRun({ kind: "remote", vaultItems: ["item-1"], approval: "none" }, writable)).toBe(false);
    expect(
      ownMcpServerMayRun({ kind: "remote", vaultItems: ["item-1"], approval: "agent:operator:req-1" }, writable),
    ).toBe(false);
  });
});
