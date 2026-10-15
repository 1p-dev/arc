import { describe, expect, it } from "vitest";
import { createPlayerOneCodingTools } from "./pi-tools.js";
import { createPlayerOneTools } from "./player-one-tools.js";
import { TOOLS_CODING } from "./tools/policy/agent-tool-groups.js";

/**
 * `POST /tools/invoke` refuses a coding tool with "runs only inside an agent
 * turn" (`gateway/tools-invoke-http.ts`). That sentence is a claim about where
 * these tools are built, and this is what keeps it true: the run's factory has
 * them, the standalone factory the HTTP route calls does not. If one ever
 * moved into `createPlayerOneTools`, the route would start serving it while still
 * telling callers it cannot, so this fails before a caller sees the lie.
 */
describe("the coding tools exist only in the agent run", () => {
  const codingNames = createPlayerOneCodingTools().map((tool) => tool.name);
  const standaloneNames = createPlayerOneTools({}).map((tool) => tool.name);
  const runOnly = [...codingNames].filter((name) => !standaloneNames.includes(name)).toSorted();

  it("keeps every coding tool out of the standalone set the HTTP route builds", () => {
    for (const name of TOOLS_CODING) {
      expect(standaloneNames.includes(name), `${name} is now in createPlayerOneTools; the refusal message lies`).toBe(
        false,
      );
    }
  });

  it("pins what the run adds on top of the standalone set", () => {
    // `apply_patch` is the sixth TOOLS_CODING name and is opt-in (enabled
    // config plus an OpenAI-family model), so it is absent from a default
    // build; the other five are unconditional.
    expect(runOnly).toEqual(["edit", "exec", "process", "read", "write"]);
    for (const name of runOnly) {
      expect(TOOLS_CODING.includes(name), `${name} is run-only but not named in TOOLS_CODING`).toBe(true);
    }
  });

  it("keeps the standalone set real, so the exclusion above cannot pass vacuously", () => {
    expect(standaloneNames.length).toBeGreaterThan(20);
    expect(standaloneNames).toContain("oc_sessions_list");
  });
});
