import { describe, expect, it } from "vitest";

import { resolveTools } from "../../plugin/src/agent-groups";
import { getDefaultForceLoadedTools } from "../../plugin/src/prompt-config";

describe("oc_context_usage dispatchability", () => {
  it("aligns force-loaded visibility with every ordinary active role policy", () => {
    const cases = [
      ["main", "main"],
      ["coordinator", "coordinator"],
      ["worker", "worker"],
      ["general", "worker"],
      ["sandbox", "support"],
    ] as const;

    for (const [promptRole, toolGroup] of cases) {
      expect(getDefaultForceLoadedTools(promptRole)).toContain("oc_context_usage");
      const resolved = resolveTools(toolGroup);
      expect([...(resolved.allow ?? []), ...(resolved.alsoAllow ?? [])]).toContain(
        "oc_context_usage",
      );
    }

    expect(resolveTools("support").sandbox?.tools?.allow).toContain("oc_context_usage");
    expect(getDefaultForceLoadedTools("engram")).not.toContain("oc_context_usage");
    expect(resolveTools("engram").allow).not.toContain("oc_context_usage");
    expect(getDefaultForceLoadedTools("passthrough")).toEqual([]);
    expect(resolveTools("passthrough").deny).toContain("*");
  });
});
