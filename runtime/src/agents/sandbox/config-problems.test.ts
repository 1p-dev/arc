import { describe, expect, it } from "vitest";
import type { EasyConfig } from "../../config/config.js";
import { findIntroducedSandboxProblems, listSandboxConfigProblems } from "./config-problems.js";

function cfg(value: unknown): EasyConfig {
  return value as EasyConfig;
}

/** The live shape from tenant 4d5e6f71: mode set on the agent, backend absent. */
const IMPLICIT_SANDBOX = cfg({
  agents: {
    default: "main",
    list: [{ id: "main", sandbox: { mode: "all" } }],
  },
});

const CLEAN = cfg({
  agents: { default: "main", list: [{ id: "main" }] },
});

describe("listSandboxConfigProblems", () => {
  it("finds the incident's config: an enabled sandbox with no backend and no ssh target", () => {
    const problems = listSandboxConfigProblems(IMPLICIT_SANDBOX);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.agentId).toBe("main");
    expect(problems[0]?.path).toBe("agents.list.0.sandbox");
    expect(problems[0]?.message).toContain("ssh.target");
  });

  it("finds nothing when no sandbox is switched on", () => {
    expect(listSandboxConfigProblems(CLEAN)).toEqual([]);
    expect(listSandboxConfigProblems(undefined)).toEqual([]);
  });

  it("finds nothing once the sandbox is usable", () => {
    const usable = cfg({
      agents: {
        default: "main",
        list: [{ id: "main", sandbox: { mode: "all", ssh: { target: "agent@example.com" } } }],
      },
    });
    expect(listSandboxConfigProblems(usable)).toEqual([]);
  });

  it("reports a defaults-level sandbox once per agent it actually reaches", () => {
    // `agents.defaults.sandbox` resolves INTO every agent, so naming the
    // agents is the only way to say whose turns would break.
    const viaDefaults = cfg({
      agents: {
        default: "main",
        defaults: { sandbox: { mode: "all" } },
        list: [{ id: "main" }, { id: "support" }],
      },
    });
    const problems = listSandboxConfigProblems(viaDefaults);
    expect(problems.map((problem) => problem.agentId).toSorted()).toEqual(["main", "support"]);
    expect(problems.every((problem) => problem.path === "agents.defaults.sandbox")).toBe(true);
  });

  it("does not refuse a sandbox whose backend is named explicitly", () => {
    const explicit = cfg({
      agents: { default: "main", list: [{ id: "main", sandbox: { mode: "all", backend: "docker" } }] },
    });
    expect(listSandboxConfigProblems(explicit)).toEqual([]);
  });
});

describe("findIntroducedSandboxProblems", () => {
  it("refuses the write that introduces the problem", () => {
    const introduced = findIntroducedSandboxProblems({ previous: CLEAN, next: IMPLICIT_SANDBOX });
    expect(introduced).toHaveLength(1);
    expect(introduced[0]?.message).toContain("ssh.target");
  });

  // The property that keeps this rule from wedging the very tenant it is for.
  // Config writes validate the WHOLE merged candidate, so without this scoping
  // a tenant already holding a bad sandbox -- 117 agents, in the live case --
  // could never write ANY config change again.
  it("lets an unrelated write through on a config that ALREADY holds the problem", () => {
    const alsoUnrelatedChange = cfg({
      agents: {
        default: "main",
        list: [{ id: "main", sandbox: { mode: "all" } }],
      },
      gateway: { bind: "loopback" },
    });
    expect(findIntroducedSandboxProblems({ previous: IMPLICIT_SANDBOX, next: alsoUnrelatedChange })).toEqual([]);
  });

  it("still refuses a write that turns one broken sandbox into a differently broken one", () => {
    // Touching an already-bad sandbox is this write's doing, even though the
    // agent was already in trouble.
    const differentlyBroken = cfg({
      agents: {
        default: "main",
        list: [{ id: "main", sandbox: { mode: "all", backend: "ssh" } }],
      },
    });
    const introduced = findIntroducedSandboxProblems({ previous: IMPLICIT_SANDBOX, next: differentlyBroken });
    expect(introduced).toHaveLength(1);
    expect(introduced[0]?.message).toContain('names sandbox backend "ssh"');
  });

  it("lets the write that FIXES the problem through", () => {
    const fixed = cfg({
      agents: {
        default: "main",
        list: [{ id: "main", sandbox: { mode: "all", backend: "ssh", ssh: { target: "agent@example.com" } } }],
      },
    });
    expect(findIntroducedSandboxProblems({ previous: IMPLICIT_SANDBOX, next: fixed })).toEqual([]);
  });
});
