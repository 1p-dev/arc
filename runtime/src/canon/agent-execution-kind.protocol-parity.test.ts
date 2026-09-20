// The wire contract has to say what the wire carries. `AgentSummarySchema` is
// what `agents.list` declares and what the exported `AgentsListResult` type is
// generated from, so a schema that omits `executionKind` makes the type a lie
// about the rows `listAgentsForGateway` actually sends -- which is how the UI
// ended up reading a field nothing on the contract side admitted existed.
//
// The schema builds its vocabulary from the canon array rather than listing the
// kinds again, so this pin is not guarding an unavoidable copy: it is here to
// fail the moment somebody writes the literals back in by hand and they start
// drifting. The falsification that matters is the last one -- a kind outside
// the canon must be refused, because "local" is the permissive answer wherever
// this field is read.

import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import { AgentSummarySchema } from "../gateway/protocol/schema/agents-models-skills.js";
import { AGENT_EXECUTION_KINDS } from "./agent-execution-kind.js";

const executionKind = (AgentSummarySchema.properties as Record<string, { anyOf?: Array<{ const?: unknown }> }>)
  .executionKind;

describe("the agents.list contract and the canon vocabulary agree", () => {
  it("declares the field at all (control: the pin has something to compare)", () => {
    expect(executionKind).toBeDefined();
    expect(AgentSummarySchema.additionalProperties).toBe(false);
  });

  it("names the same kinds in the same order", () => {
    expect(executionKind?.anyOf?.map((member) => member.const)).toEqual([...AGENT_EXECUTION_KINDS]);
  });

  it("accepts every kind the canon knows, on a row shaped like the wire's", () => {
    for (const kind of AGENT_EXECUTION_KINDS) {
      expect(Value.Check(AgentSummarySchema, { id: "planner", name: "Planner", executionKind: kind })).toBe(true);
    }
  });

  it("accepts a row with no kind, because absence is what an unclassifiable id sends", () => {
    expect(Value.Check(AgentSummarySchema, { id: "planner", name: "Planner" })).toBe(true);
  });

  it("refuses a kind outside the canon rather than letting it through as a string", () => {
    expect(Value.Check(AgentSummarySchema, { id: "future", executionKind: "quantum" })).toBe(false);
  });
});
