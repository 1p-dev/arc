import { describe, expect, it } from "vitest";

import { guessWorkerKind } from "../../runtime/src/agents/agent-profiles/guess.js";
import { declaredWorkerKind } from "../../runtime/src/agents/agent-profiles/worker-kinds.js";
import { inferPromptConfigRoleHint } from "../../runtime/src/agents/prompt-config/config.js";
import { resolveRoleHint } from "../../runtime/src/agents/prompt-config/roles.js";
import type { AgentProfile } from "../../runtime/src/agents/registry/builtin-profiles.js";

/**
 * An agent's prompt role and its worker kind come from what was declared about
 * it, never from words in its title or description (operator, 2026-11-12).
 *
 * The prompt role is the agent's id: everything that reads a per-agent prompt
 * default goes through `resolveRoleHint`. The worker kind is the agent's id
 * when that names a kind, else the kind whose domain skill is
 * `job-worker-<domain>` for its declared domain, else `general`; it is what a
 * forged agent is seeded with and what its profile row records.
 */
describe("resolveRoleHint", () => {
  it("resolves the reserved and operator-facing agents to their own roles", () => {
    expect(resolveRoleHint("engram")).toBe("engram");
    expect(resolveRoleHint("passthrough")).toBe("passthrough");
    expect(resolveRoleHint("coordinator")).toBe("coordinator");
    expect(resolveRoleHint("main")).toBe("main");
  });

  it("collapses every other agent onto worker", () => {
    for (const agentId of ["general", "coder", "some-forged-agent", "ada", "zz-no-such-agent-lane13"]) {
      expect(resolveRoleHint(agentId)).toBe("worker");
    }
  });

  it("is the prompt role the agent's id alone gives", () => {
    for (const agentId of ["main", "engram", "ada"]) {
      expect(resolveRoleHint(agentId)).toBe(inferPromptConfigRoleHint({ agentId }));
    }
    expect(inferPromptConfigRoleHint({ agentId: "main", sandbox: true })).toBe("sandbox");
  });
});

describe("the worker kind declared for an agent", () => {
  it("is the kind its id names", () => {
    expect(declaredWorkerKind("writer", "code")).toBe("writer");
    expect(declaredWorkerKind("flowdown-compiler", undefined)).toBe("flowdown-compiler");
    expect(declaredWorkerKind("debugger", "general")).toBe("debugger");
  });

  it("is the kind whose job-worker skill its domain names", () => {
    expect(declaredWorkerKind("stella", "code")).toBe("coder");
    expect(declaredWorkerKind("stella", "writing")).toBe("writer");
    expect(declaredWorkerKind("stella", " Creative ")).toBe("designer");
    expect(declaredWorkerKind("stella", "research")).toBe("researcher");
    expect(declaredWorkerKind("stella", "sysadmin")).toBe("sysadmin");
  });

  it("is general for a domain that names no kind, whatever its words suggest", () => {
    for (const domain of ["brand", "frontend", "seo", "analytics", "security", "general", "", undefined]) {
      expect(declaredWorkerKind("stella", domain), String(domain)).toBe("general");
    }
  });

  it("is never the debugger by domain: that kind is the Debugger agent, by its id", () => {
    for (const domain of ["debugger", "debug", "testing", "qa"]) {
      expect(declaredWorkerKind("pip", domain), domain).toBe("general");
    }
  });

  it("reads its card's domain, and never its name or strengths", () => {
    const card = (fields: Partial<AgentProfile>) =>
      ({ agentId: "stella", role: "worker", capabilities: [], antiPatterns: [], ...fields }) as AgentProfile;
    expect(
      guessWorkerKind("stella", card({ domain: "general", name: "Frontend Developer", strengths: "Builds React apps." })),
    ).toBe("general");
    expect(guessWorkerKind("stella", card({ domain: "code", name: "Stella", strengths: "Writes blog posts." }))).toBe(
      "coder",
    );
  });
});
