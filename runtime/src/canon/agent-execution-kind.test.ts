import { describe, expect, it } from "vitest";
import { AgentEntrySchema } from "../config/zod-schema.agent-runtime.js";
import {
  AGENT_EXECUTION_KINDS,
  type AgentExecutionKind,
  agentRuntimeGrantsLocalResourcePrincipal,
  DEFAULT_AGENT_EXECUTION_KIND,
  executionKindGrantsLocalResourcePrincipal,
  hasAgentExecutionKind,
  isAgentExecutionKind,
  isRemoteAgentExecutionKind,
  resolveAgentExecutionKind,
} from "./agent-execution-kind.js";

/**
 * The execution-kind vocabulary and the resource posture it decides.
 *
 * The case that bites if the fail-closed rule is softened is
 * `denies a local resource principal to a kind it does not recognise`: change
 * `agentRuntimeGrantsLocalResourcePrincipal` to fall back to `embedded` and a
 * config naming a future remote kind silently gets local memory.
 *
 * The schema cases are the parity pin. Zod needs literals to keep the union
 * discriminated, so the member list is written out by hand in
 * `zod-schema.agent-runtime.ts`; these fail when that list and this one drift.
 */

describe("the execution-kind vocabulary", () => {
  it("names exactly the three kinds", () => {
    expect([...AGENT_EXECUTION_KINDS]).toEqual(["embedded", "acp", "a2a"]);
    expect(DEFAULT_AGENT_EXECUTION_KIND).toBe("embedded");
  });

  it("recognises its own members and nothing else", () => {
    for (const kind of AGENT_EXECUTION_KINDS) {
      expect(isAgentExecutionKind(kind)).toBe(true);
    }
    for (const value of ["", "remote", "A2A", null, undefined, 3, {}]) {
      expect(isAgentExecutionKind(value)).toBe(false);
    }
  });

  it("treats an absent runtime block as embedded", () => {
    expect(resolveAgentExecutionKind(undefined)).toBe("embedded");
    expect(resolveAgentExecutionKind(null)).toBe("embedded");
    expect(resolveAgentExecutionKind({})).toBe("embedded");
    expect(resolveAgentExecutionKind({ type: "" })).toBe("embedded");
  });

  it("returns null rather than a default for a kind it does not know", () => {
    expect(resolveAgentExecutionKind({ type: "webhook" })).toBeNull();
    expect(resolveAgentExecutionKind({ type: 7 })).toBeNull();
  });

  it("narrows only for the kind asked about", () => {
    expect(hasAgentExecutionKind({ type: "acp" }, "acp")).toBe(true);
    expect(hasAgentExecutionKind({ type: "a2a" }, "acp")).toBe(false);
    expect(hasAgentExecutionKind({ type: "webhook" }, "acp")).toBe(false);
    expect(hasAgentExecutionKind(undefined, "acp")).toBe(false);
    expect(hasAgentExecutionKind(undefined, "embedded")).toBe(true);
  });
});

describe("the resource posture the kind decides", () => {
  it("calls only a2a remote", () => {
    expect(isRemoteAgentExecutionKind("a2a")).toBe(true);
    expect(isRemoteAgentExecutionKind("embedded")).toBe(false);
    expect(isRemoteAgentExecutionKind("acp")).toBe(false);
  });

  it("gives local execution kinds a local resource principal and a2a none", () => {
    expect(executionKindGrantsLocalResourcePrincipal("embedded")).toBe(true);
    expect(executionKindGrantsLocalResourcePrincipal("acp")).toBe(true);
    expect(executionKindGrantsLocalResourcePrincipal("a2a")).toBe(false);
  });

  it("denies a local resource principal to an a2a entry", () => {
    expect(agentRuntimeGrantsLocalResourcePrincipal({ type: "a2a" })).toBe(false);
  });

  // THE ONE THAT BITES if the fail-closed rule is softened.
  it("denies a local resource principal to a kind it does not recognise", () => {
    expect(agentRuntimeGrantsLocalResourcePrincipal({ type: "webhook" })).toBe(false);
    expect(agentRuntimeGrantsLocalResourcePrincipal({ type: 7 })).toBe(false);
  });

  it("still allows an entry with no runtime block", () => {
    expect(agentRuntimeGrantsLocalResourcePrincipal(undefined)).toBe(true);
    expect(agentRuntimeGrantsLocalResourcePrincipal({ type: "embedded" })).toBe(true);
    expect(agentRuntimeGrantsLocalResourcePrincipal({ type: "acp" })).toBe(true);
  });
});

describe("the config schema and the canon agree", () => {
  it.each([...AGENT_EXECUTION_KINDS])("accepts runtime.type %s", (kind: AgentExecutionKind) => {
    const parsed = AgentEntrySchema.safeParse({ id: "imported", runtime: { type: kind } });
    expect(parsed.success).toBe(true);
  });

  it("refuses a runtime type outside the vocabulary", () => {
    expect(AgentEntrySchema.safeParse({ id: "x", runtime: { type: "webhook" } }).success).toBe(false);
  });

  it("refuses a sub-object on an a2a entry", () => {
    // The peer and publication behind an import live in a2a_imported_agents.
    // A second copy in the config would be a second answer a hand edit could
    // put out of step with the grant.
    expect(
      AgentEntrySchema.safeParse({ id: "x", runtime: { type: "a2a", a2a: { peerId: "p" } } }).success,
    ).toBe(false);
  });

  it("leaves the acp sub-object working", () => {
    const parsed = AgentEntrySchema.safeParse({ id: "x", runtime: { type: "acp", acp: { agent: "codex" } } });
    expect(parsed.success).toBe(true);
  });
});
