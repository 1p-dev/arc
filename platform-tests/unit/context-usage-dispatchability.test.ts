import { describe, expect, it } from "vitest";

import { resolveTools } from "player-one/plugin-sdk/tool-policy";
import { getDefaultForceLoadedTools } from "../../runtime/src/agents/prompt-config/config.js";

describe("oc_context_usage dispatchability", () => {
  it("keeps the tool loadable for every ordinary active role policy", () => {
    const cases = [
      ["main", "main"],
      ["coordinator", "coordinator"],
      ["worker", "worker"],
      ["general", "worker"],
      ["sandbox", "support"],
    ] as const;

    for (const [promptRole, toolGroup] of cases) {
      const resolved = resolveTools(toolGroup);
      expect([...(resolved.allow ?? []), ...(resolved.alsoAllow ?? [])]).toContain(
        "oc_context_usage",
      );
      // Loader-capable roles now attach it through tools_load; the sandbox
      // kernel keeps it force-loaded because jailed agents have no loader.
      const forced = getDefaultForceLoadedTools(promptRole);
      if (promptRole === "sandbox") {
        expect(forced).toContain("oc_context_usage");
      } else {
        expect(forced).not.toContain("oc_context_usage");
      }
    }

    expect(resolveTools("support").sandbox?.tools?.allow).toContain("oc_context_usage");
    expect(getDefaultForceLoadedTools("engram")).not.toContain("oc_context_usage");
    // Engram's group is `allow: []` -- Player One owns and clamps its native
    // surface, so resolveTools emits no allowlist at all for it.
    expect(resolveTools("engram").allow ?? []).not.toContain("oc_context_usage");
    expect(getDefaultForceLoadedTools("passthrough")).toEqual([]);
    expect(resolveTools("passthrough").deny).toContain("*");
  });
});
