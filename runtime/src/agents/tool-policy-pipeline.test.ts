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
  // matches nothing. Both halves are named: the screen and the RPC pair.
  test("names the instance-wide removal action in the unknown-entry warning", () => {
    const warnings: string[] = [];
    applyToolPolicyPipeline({
      // oxlint-disable-next-line typescript/no-explicit-any
      tools: [{ name: "exec" }] as any,
      toolMeta: () => undefined,
      warn: (msg) => warnings.push(msg),
      steps: [
        {
          policy: { allow: ["host_site"] },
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
            allow: ["apply_patch", "memory_search", "memory_get", "cron", "webhook"],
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
