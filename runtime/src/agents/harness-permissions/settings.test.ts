import { describe, expect, it } from "vitest";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import { ownMcpServerMayRun, ownMcpServerNeedsOperator } from "./mcp-servers.js";
import {
  agentConfirmsHarnessSettings,
  harnessChangeTightens,
  harnessScopeVerdict,
  harnessSettingRefusal,
} from "./settings.js";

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

  it("refuses a server that needs a secret, naming it", () => {
    const refused = harnessSettingRefusal(agent, { field: "mcpServer", name: "billing", operatorOnly: true });
    expect(refused?.error).toBe("harness_mcp_server_operator");
    expect(refused?.message).toContain("'billing'");
    expect(harnessSettingRefusal(agent, { field: "mcpServer", name: "docs", operatorOnly: false })).toBeNull();
  });

  it("leaves every setting to the operator", () => {
    expect(harnessSettingRefusal(operator, { field: "machine", before: null, after: "studio" })).toBeNull();
    expect(harnessSettingRefusal(operator, { field: "mcpServer", name: "billing", operatorOnly: true })).toBeNull();
  });
});

// Frank's ruling, 21 Nov 2026, with the orchestrator's decision 1: read-only off stays the operator's.
describe("who may set what a harness agent may change", () => {
  const scopes = ["nothing", "folder", "anything"] as const;
  const verdict = (
    editor: Parameters<typeof harnessScopeVerdict>[0],
    machine: string | null,
    before: string,
    after: string,
  ) =>
    harnessScopeVerdict(editor, {
      machine,
      before: before as (typeof scopes)[number],
      after: after as (typeof scopes)[number],
    }).verdict;

  it("lets the operator set any of the three, here and on a paired computer", () => {
    for (const machine of [null, "studio"]) {
      for (const before of scopes) {
        for (const after of scopes) {
          expect(verdict(operator, machine, before, after)).toBe("allow");
        }
      }
    }
  });

  it("lets anyone narrow, or keep, what it may change", () => {
    for (const machine of [null, "studio"]) {
      expect(verdict(agent, machine, "anything", "folder")).toBe("allow");
      expect(verdict(agent, machine, "anything", "nothing")).toBe("allow");
      expect(verdict(agent, machine, "folder", "nothing")).toBe("allow");
      expect(verdict(agent, machine, "folder", "folder")).toBe("allow");
      expect(verdict(agent, machine, "nothing", "nothing")).toBe("allow");
    }
  });

  it("lets an agent widen its folder to anything here, and refuses it on a paired computer when it cannot confirm", () => {
    expect(verdict(agent, null, "folder", "anything")).toBe("allow");
    expect(verdict(agent, "studio", "folder", "anything")).toBe("refuse");
  });

  // A-1127-07: an agent whose call can confirm is allowed what was the operator's, and each is noted for the confirm.
  it("lets an agent that confirms do what was the operator's, noting each for its call's confirm", () => {
    const confirming = { kind: "agent" as const, confirm: { items: [] as string[] } };
    expect(agentConfirmsHarnessSettings(confirming)).toBe(true);
    expect(agentConfirmsHarnessSettings(agent)).toBe(false);
    expect(agentConfirmsHarnessSettings({ kind: "operator" })).toBe(false);
    expect(verdict(confirming, "studio", "folder", "anything")).toBe("allow");
    expect(verdict(confirming, null, "nothing", "anything")).toBe("allow");
    expect(harnessSettingRefusal(confirming, { field: "machine", before: null, after: "studio" })).toBeNull();
    expect(harnessSettingRefusal(confirming, { field: "mcpServer", name: "github", operatorOnly: true })).toBeNull();
    // What an agent could always do is noted nowhere.
    expect(verdict(confirming, null, "folder", "anything")).toBe("allow");
    expect(harnessSettingRefusal(confirming, { field: "mcpServer", name: "docs", operatorOnly: false })).toBeNull();
    expect(confirming.confirm.items).toEqual([
      "let it change anything on studio, with its sandbox off on that computer",
      "let it change anything again, though it was made read-only",
      "move it from this installation to studio",
      "give it the MCP server 'github', which uses a secret the operator set",
    ]);
  });

  it("refuses an agent letting a read-only one change anything, everywhere, saying who can", () => {
    for (const machine of [null, "studio"]) {
      for (const after of ["folder", "anything"]) {
        const refused = harnessScopeVerdict(agent, { machine, before: "nothing", after: after as "folder" });
        expect(refused).toMatchObject({ verdict: "refuse", ok: false, error: "harness_read_only_operator" });
        expect(refused.verdict === "refuse" && refused.message).toContain("only the operator");
      }
    }
  });
});

describe("which change ends an agent's open sessions", () => {
  const row = (overrides: Partial<AgentHarnessRow> = {}): AgentHarnessRow => ({
    agentId: "robin",
    harness: "claude",
    machine: null,
    reach: "folder",
    readOnly: false,
    model: null,
    models: [],
    mcpServers: [],
    effort: null,
    modelSetBy: null,
    routingProfile: null,
    ...overrides,
  });

  it("is one that narrows what it may change, whatever it narrows to", () => {
    expect(harnessChangeTightens(row({ reach: "computer" }), row())).toBe(true);
    expect(harnessChangeTightens(row({ reach: "computer" }), row({ readOnly: true }))).toBe(true);
    expect(harnessChangeTightens(row(), row({ readOnly: true }))).toBe(true);
    expect(harnessChangeTightens(row(), row({ reach: "computer" }))).toBe(false);
    expect(harnessChangeTightens(row({ readOnly: true }), row())).toBe(false);
  });

  // Review of lane W, finding 4: a session is bound for its life to the profile it started on (its address and its
  // settings carry it), so a change of profile, either way, ends it and it reopens on the new one.
  it("is one that changes its routing profile, to another or back to its harness's own", () => {
    expect(harnessChangeTightens(row(), row({ routingProfile: "gpt-coding" }))).toBe(true);
    expect(harnessChangeTightens(row({ routingProfile: "gpt-coding" }), row())).toBe(true);
    expect(harnessChangeTightens(row({ routingProfile: "gpt-coding" }), row({ routingProfile: "gpt-coding" }))).toBe(
      false,
    );
  });

  // An older row's read-only computer reach reads as nothing, and is written back as nothing's columns: its sessions
  // ran without the sandbox, so they end and reopen in it.
  it("is one that drops an older row's computer reach, though it stays read-only", () => {
    expect(harnessChangeTightens(row({ reach: "computer", readOnly: true }), row({ readOnly: true }))).toBe(true);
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

  // Security review of arc/ha-int, H2: unless the agent may change anything.
  it("needs the yes for a local server unless the agent may change anything", () => {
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
