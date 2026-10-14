import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { findIntroducedSandboxProblems, listSandboxConfigProblems } from "./config-problems.js";

function cfg(value: unknown): PlayerOneConfig {
  return value as PlayerOneConfig;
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

/** The same implicit sandbox on an agent that is NOT the default. */
const IMPLICIT_SANDBOX_NON_DEFAULT = cfg({
  agents: {
    default: "main",
    list: [{ id: "main" }, { id: "support", sandbox: { mode: "all" } }],
  },
});

describe("listSandboxConfigProblems", () => {
  it("finds the incident's config: an enabled sandbox with no backend and no ssh target", () => {
    const problems = listSandboxConfigProblems(IMPLICIT_SANDBOX_NON_DEFAULT);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.agentId).toBe("support");
    expect(problems[0]?.path).toBe("agents.list.1.sandbox");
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
        list: [{ id: "main" }, { id: "support", sandbox: { mode: "all", ssh: { target: "agent@example.com" } } }],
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
        list: [{ id: "main" }, { id: "support" }, { id: "sales" }],
      },
    });
    const problems = listSandboxConfigProblems(viaDefaults);
    // main is reported too, under the stronger default-agent rule (#717).
    expect(problems.map((problem) => problem.agentId).toSorted()).toEqual(["main", "sales", "support"]);
    expect(problems.every((problem) => problem.path === "agents.defaults.sandbox")).toBe(true);
    expect(
      problems
        .filter((problem) => problem.message.includes("ssh.target"))
        .map((p) => p.agentId)
        .toSorted(),
    ).toEqual(["sales", "support"]);
  });

  it("does not refuse a sandbox whose backend is named explicitly", () => {
    const explicit = cfg({
      agents: {
        default: "main",
        list: [{ id: "main" }, { id: "support", sandbox: { mode: "all", backend: "docker" } }],
      },
    });
    expect(listSandboxConfigProblems(explicit)).toEqual([]);
  });
});

describe("the default agent cannot be sandboxed (#717)", () => {
  it("reports a sandboxed default agent, naming the reason and the alternative", () => {
    const problems = listSandboxConfigProblems(IMPLICIT_SANDBOX);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.agentId).toBe("main");
    const message = problems[0]?.message ?? "";
    expect(message).toContain("is the default agent and cannot be sandboxed");
    // The reason...
    expect(message).toContain("site_admin");
    // ...and the alternative, in the same sentence.
    expect(message).toContain("Create a separate agent");
  });

  it("says the default-agent thing and NOT the backend thing", () => {
    // "this agent must not be sandboxed at all" answers the question that "and
    // its backend cannot run" only elaborates; reporting both would bury the
    // one that matters.
    const message = listSandboxConfigProblems(IMPLICIT_SANDBOX)[0]?.message ?? "";
    expect(message).not.toContain("ssh.target");
  });

  it("still allows a NON-default agent to be sandboxed", () => {
    const sandboxedSupport = cfg({
      agents: {
        default: "main",
        list: [
          { id: "main" },
          { id: "support", sandbox: { mode: "all", backend: "ssh", ssh: { target: "agent@example.com" } } },
        ],
      },
    });
    expect(listSandboxConfigProblems(sandboxedSupport)).toEqual([]);
  });

  it("catches a default agent sandboxed through agents.defaults", () => {
    // The defaults block reaches every agent, the default one included, so it
    // is a way to jail the default agent without naming it.
    const viaDefaults = cfg({
      agents: {
        default: "main",
        defaults: { sandbox: { mode: "all", backend: "ssh", ssh: { target: "agent@example.com" } } },
        list: [{ id: "main" }],
      },
    });
    const problems = listSandboxConfigProblems(viaDefaults);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toContain("is the default agent and cannot be sandboxed");
  });

  it("names whichever agent is actually the default, not always main", () => {
    // The canonical default is the entry's own `default` flag
    // (`resolveDefaultAgentId`), not the legacy `agents.default` string.
    const supportIsDefault = cfg({
      agents: {
        list: [{ id: "main" }, { id: "support", default: true, sandbox: { mode: "all" } }],
      },
    });
    const problems = listSandboxConfigProblems(supportIsDefault);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.agentId).toBe("support");
    expect(problems[0]?.message).toContain("'support' is the default agent");
  });
});

describe("findIntroducedSandboxProblems", () => {
  it("refuses the write that introduces the problem", () => {
    const introduced = findIntroducedSandboxProblems({ previous: CLEAN, next: IMPLICIT_SANDBOX_NON_DEFAULT });
    expect(introduced).toHaveLength(1);
    expect(introduced[0]?.message).toContain("ssh.target");
  });

  it("refuses the write that jails the default agent (#717)", () => {
    const introduced = findIntroducedSandboxProblems({ previous: CLEAN, next: IMPLICIT_SANDBOX });
    expect(introduced).toHaveLength(1);
    expect(introduced[0]?.message).toContain("is the default agent and cannot be sandboxed");
  });

  // The property that keeps these rules from wedging the very tenant they are
  // for. Config writes validate the WHOLE merged candidate, so without this
  // scoping a tenant already holding a bad sandbox -- 117 agents, in the live
  // case -- could never write ANY config change again.
  it("lets an unrelated write through on a config that ALREADY holds the problem", () => {
    const alsoUnrelatedChange = cfg({
      agents: {
        default: "main",
        list: [{ id: "main" }, { id: "support", sandbox: { mode: "all" } }],
      },
      gateway: { bind: "loopback" },
    });
    expect(
      findIntroducedSandboxProblems({ previous: IMPLICIT_SANDBOX_NON_DEFAULT, next: alsoUnrelatedChange }),
    ).toEqual([]);
  });

  it("lets an unrelated write through on a config whose DEFAULT agent is already jailed", () => {
    // The live tenant's exact position: already broken, and still needing to
    // be administrable so somebody can repair it.
    const alsoUnrelatedChange = cfg({
      agents: { default: "main", list: [{ id: "main", sandbox: { mode: "all" } }] },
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
        list: [{ id: "main" }, { id: "support", sandbox: { mode: "all", backend: "ssh" } }],
      },
    });
    const introduced = findIntroducedSandboxProblems({
      previous: IMPLICIT_SANDBOX_NON_DEFAULT,
      next: differentlyBroken,
    });
    expect(introduced).toHaveLength(1);
    expect(introduced[0]?.message).toContain('names sandbox backend "ssh"');
  });

  it("lets the write that FIXES the problem through", () => {
    const fixed = cfg({
      agents: {
        default: "main",
        list: [
          { id: "main" },
          { id: "support", sandbox: { mode: "all", backend: "ssh", ssh: { target: "agent@example.com" } } },
        ],
      },
    });
    expect(findIntroducedSandboxProblems({ previous: IMPLICIT_SANDBOX_NON_DEFAULT, next: fixed })).toEqual([]);
  });

  it("lets the write that UN-jails the default agent through", () => {
    const fixed = cfg({ agents: { default: "main", list: [{ id: "main", sandbox: { mode: "off" } }] } });
    expect(findIntroducedSandboxProblems({ previous: IMPLICIT_SANDBOX, next: fixed })).toEqual([]);
  });
});
