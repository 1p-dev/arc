import { describe, expect, test } from "vitest";
import { applyToolPolicyPipeline } from "./tool-policy-pipeline.js";

type DummyTool = { name: string };

describe("tool-policy-pipeline", () => {
  test("strips allowlists that would otherwise disable core tools", () => {
    const tools = [{ name: "exec" }, { name: "plugin_tool" }] as unknown as DummyTool[];
    const filtered = applyToolPolicyPipeline({
      // oxlint-disable-next-line typescript/no-explicit-any
      tools: tools as any,
      // oxlint-disable-next-line typescript/no-explicit-any
      toolMeta: (t: any) => (t.name === "plugin_tool" ? { pluginId: "foo" } : undefined),
      warn: () => {},
      steps: [
        {
          policy: { allow: ["plugin_tool"] },
          label: "tools.allow",
          stripPluginOnlyAllowlist: true,
        },
      ],
    });
    const names = filtered.map((t) => (t as unknown as DummyTool).name).toSorted();
    expect(names).toEqual(["exec", "plugin_tool"]);
  });

  test("warns about unknown allowlist entries", () => {
    const warnings: string[] = [];
    const tools = [{ name: "exec" }] as unknown as DummyTool[];
    applyToolPolicyPipeline({
      // oxlint-disable-next-line typescript/no-explicit-any
      tools: tools as any,
      // oxlint-disable-next-line typescript/no-explicit-any
      toolMeta: () => undefined,
      warn: (msg) => warnings.push(msg),
      steps: [
        {
          policy: { allow: ["wat"] },
          label: "tools.allow",
          stripPluginOnlyAllowlist: true,
        },
      ],
    });
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("unknown entries (wat)");
  });

  // #658: the warning is where an operator meets a name a rename left behind,
  // so it has to say how to get rid of it everywhere rather than only that it
  // matches nothing. Both halves are named: the screen and the RPC pair. A
  // rename listed in RENAMED_TOOL_ALIASES (`host_site`) no longer reaches it:
  // the entry is read as the tool's current name.
  test("names the instance-wide removal action in the unknown-entry warning", () => {
    const warnings: string[] = [];
    applyToolPolicyPipeline({
      // oxlint-disable-next-line typescript/no-explicit-any
      tools: [{ name: "exec" }] as any,
      toolMeta: () => undefined,
      warn: (msg) => warnings.push(msg),
      steps: [
        {
          policy: { allow: ["former_tool_nobody_registers"] },
          label: "agents.main.tools.allow",
          stripPluginOnlyAllowlist: true,
        },
      ],
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Agents > Tools > Remove a stale tool name");
    expect(warnings[0]).toContain("agent.tools.staleName.preview");
    expect(warnings[0]).toContain("agent.tools.staleName.remove");
  });

  test("does not warn when known core tools are unavailable in this runtime", () => {
    const warnings: string[] = [];
    const tools = [{ name: "exec" }] as unknown as DummyTool[];
    applyToolPolicyPipeline({
      // oxlint-disable-next-line typescript/no-explicit-any
      tools: tools as any,
      // oxlint-disable-next-line typescript/no-explicit-any
      toolMeta: () => undefined,
      warn: (msg) => warnings.push(msg),
      steps: [
        {
          policy: {
            allow: ["apply_patch", "cron", "webhook"],
          },
          label: "tools.profile (coding)",
          stripPluginOnlyAllowlist: true,
        },
      ],
    });
    expect(warnings).toEqual([]);
  });

  test("reports only genuinely unknown entries when gated core tools are also absent", () => {
    const warnings: string[] = [];
    const tools = [{ name: "exec" }] as unknown as DummyTool[];
    applyToolPolicyPipeline({
      // oxlint-disable-next-line typescript/no-explicit-any
      tools: tools as any,
      // oxlint-disable-next-line typescript/no-explicit-any
      toolMeta: () => undefined,
      warn: (msg) => warnings.push(msg),
      steps: [
        {
          policy: { allow: ["apply_patch", "wat"] },
          label: "agents.main.tools.allow",
          stripPluginOnlyAllowlist: true,
        },
      ],
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("unknown entries (wat)");
    expect(warnings[0]).not.toContain("apply_patch");
  });

  // ---------------------------------------------------------------------
  // The three verdicts (tenant-1a2b3c4e shakedown, F10, 2026-09-04).
  //
  // `agents.main.tools.allow allowlist contains unknown entries
  // (channel_pairing, connections, fold_indexing)` fired for three REGISTERED
  // owner-only tools, and its suffix sent the operator to
  // `agent.tools.staleName.remove`, which answers `skipped: group-template`
  // for every one of them. The same misreading is on record from another instance a month
  // earlier (engram/events/2026/08/08.md), where the identical line was taken
  // for a config fault. Only a name nothing registers is the stale case.
  // ---------------------------------------------------------------------

  test("names an owner-only tool dropped for a non-owner sender as that, not as unknown", () => {
    const warnings: string[] = [];
    applyToolPolicyPipeline({
      // oxlint-disable-next-line typescript/no-explicit-any
      tools: [{ name: "read" }] as any,
      toolMeta: () => undefined,
      warn: (msg) => warnings.push(msg),
      steps: [
        {
          // Both names are in the real tool catalogue and in the owner-only
          // name set, so this case runs through the production wiring: no
          // registry seam, no stubbed owner-only answer.
          policy: { allow: ["read", "connections", "channel_pairing"] },
          label: "agents.main.tools.allow",
          stripPluginOnlyAllowlist: true,
        },
      ],
      ownerOnlyToolsDropped: true,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("owner-only tools not built for this run (connections, channel_pairing)");
    expect(warnings[0]).toContain("sender is not the owner");
    expect(warnings[0]).toContain("Nothing to remove");
    // The action that would no-op for these is never named.
    expect(warnings[0]).not.toContain("unknown entries");
    expect(warnings[0]).not.toContain("agent.tools.staleName.remove");
  });

  test("says nothing of owner-only names for a caller that is never the owner, and still names an unknown one", () => {
    const warnings: string[] = [];
    applyToolPolicyPipeline({
      // oxlint-disable-next-line typescript/no-explicit-any
      tools: [{ name: "read" }] as any,
      toolMeta: () => undefined,
      warn: (msg) => warnings.push(msg),
      steps: [
        {
          policy: { allow: ["read", "connections", "channel_pairing"] },
          label: "tools.profile (coding)",
          stripPluginOnlyAllowlist: true,
        },
        {
          policy: { allow: ["read", "connections", "no_such_tool_anywhere"] },
          label: "agents.claude.tools.allow",
          stripPluginOnlyAllowlist: true,
        },
      ],
      ownerOnlyToolsDropped: true,
      // A coding harness's session MCP, built at every request (host.example.com, 21 Nov 2026).
      ownerOnlyExpected: true,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      "agents.claude.tools.allow allowlist contains unknown entries (no_such_tool_anywhere)",
    );
    expect(warnings.join("\n")).not.toContain("owner-only");
  });

  test("reads ownerOnlyToolsDropped rather than assuming it", () => {
    const warnings: string[] = [];
    applyToolPolicyPipeline({
      // oxlint-disable-next-line typescript/no-explicit-any
      tools: [{ name: "read" }] as any,
      toolMeta: () => undefined,
      warn: (msg) => warnings.push(msg),
      steps: [
        {
          policy: { allow: ["read", "connections"] },
          label: "agents.main.tools.allow",
          stripPluginOnlyAllowlist: true,
        },
      ],
      // The control for the case above: same registered owner-only name, and
      // the only thing that changed is the flag. A verdict that ignored it
      // would keep answering "owner-only" here.
      ownerOnlyToolsDropped: false,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("registered tools this runtime did not build (connections)");
    expect(warnings[0]).not.toContain("owner-only");
  });

  test("points a registered name absent from this runtime at the plugin, not at the remover", () => {
    const warnings: string[] = [];
    applyToolPolicyPipeline({
      // oxlint-disable-next-line typescript/no-explicit-any
      tools: [{ name: "read" }] as any,
      toolMeta: () => undefined,
      warn: (msg) => warnings.push(msg),
      steps: [
        {
          policy: { allow: ["read", "fold_indexing"] },
          label: "agents.main.tools.allow",
          stripPluginOnlyAllowlist: true,
        },
      ],
      ownerOnlyToolsDropped: true,
      // `fold_indexing` reaches the catalogue through the boot probe
      // (installCoreAgentTools records every core registration), which no unit
      // test runs. The seam supplies what boot would have.
      registeredToolNames: () => ["fold_indexing"],
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("registered tools this runtime did not build (fold_indexing)");
    expect(warnings[0]).toContain("enable the plugin, or take the name out of the group template");
    expect(warnings[0]).toContain("will not remove them");
    expect(warnings[0]).not.toContain("agent.tools.staleName.remove");
  });

  test("splits a mixed allowlist into one warning per verdict", () => {
    const warnings: string[] = [];
    applyToolPolicyPipeline({
      // oxlint-disable-next-line typescript/no-explicit-any
      tools: [{ name: "read" }] as any,
      toolMeta: () => undefined,
      warn: (msg) => warnings.push(msg),
      steps: [
        {
          policy: { allow: ["read", "connections", "zz_no_such_tool"] },
          label: "agents.main.tools.allow",
          stripPluginOnlyAllowlist: true,
        },
      ],
      ownerOnlyToolsDropped: true,
    });
    expect(warnings).toHaveLength(2);
    // The stale one leads, because it is the only one an operator can act on,
    // and it is the only one that names the removal action.
    expect(warnings[0]).toContain("unknown entries (zz_no_such_tool)");
    expect(warnings[0]).toContain("agent.tools.staleName.remove");
    expect(warnings[0]).not.toContain("connections");
    expect(warnings[1]).toContain("owner-only tools not built for this run (connections)");
    expect(warnings[1]).not.toContain("zz_no_such_tool");
  });

  test("keeps the stripped-allowlist preface on the first warning", () => {
    const warnings: string[] = [];
    applyToolPolicyPipeline({
      // oxlint-disable-next-line typescript/no-explicit-any
      tools: [{ name: "read" }] as any,
      toolMeta: () => undefined,
      warn: (msg) => warnings.push(msg),
      steps: [
        {
          // No core entry at all, so the allowlist is dropped and the operator
          // is told the tool set was widened rather than narrowed.
          policy: { allow: ["zz_no_such_tool"] },
          label: "agents.main.tools.allow",
          stripPluginOnlyAllowlist: true,
        },
      ],
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Ignoring allowlist so core tools remain available.");
    expect(warnings[0]).toContain("unknown entries (zz_no_such_tool)");
  });

  test("applies allowlist filtering when core tools are explicitly listed", () => {
    const tools = [{ name: "exec" }, { name: "process" }] as unknown as DummyTool[];
    const filtered = applyToolPolicyPipeline({
      // oxlint-disable-next-line typescript/no-explicit-any
      tools: tools as any,
      // oxlint-disable-next-line typescript/no-explicit-any
      toolMeta: () => undefined,
      warn: () => {},
      steps: [
        {
          policy: { allow: ["exec"] },
          label: "tools.allow",
          stripPluginOnlyAllowlist: true,
        },
      ],
    });
    expect(filtered.map((t) => (t as unknown as DummyTool).name)).toEqual(["exec"]);
  });

  test("retains protected runtime tools after restrictive policy intersections", () => {
    const tools = [
      { name: "tools_load" },
      { name: "teammate" },
      { name: "web_search" },
      { name: "exec" },
    ] as unknown as DummyTool[];
    const filtered = applyToolPolicyPipeline({
      // oxlint-disable-next-line typescript/no-explicit-any
      tools: tools as any,
      // oxlint-disable-next-line typescript/no-explicit-any
      toolMeta: () => undefined,
      warn: () => {},
      steps: [
        {
          policy: { allow: ["web_search"] },
          label: "agents.scout.tools.allow",
          stripPluginOnlyAllowlist: true,
        },
      ],
      protectedToolNames: ["tools_load", "teammate"],
    });
    expect(filtered.map((t) => (t as unknown as DummyTool).name)).toEqual(["tools_load", "teammate", "web_search"]);
  });
});
