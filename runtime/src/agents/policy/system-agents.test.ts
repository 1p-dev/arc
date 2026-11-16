// Tests for the system-agent policy primitive.
//
// It is nineteen lines, and every one of them is a contract. The id list is
// what boot repairs the reserved System tag on, so adding or dropping an entry
// silently changes which agents self-heal; the two predicates disagree about
// case on purpose, because a tag is operator-typed and an id is not.

import { describe, expect, it } from "vitest";
import {
  ENGRAM_AGENT_ID,
  isInternalPassthroughSessionKey,
  isOperatorPassthroughSessionKey,
  isRequiredSystemAgentId,
  isSystemAgentTag,
  PASSTHROUGH_AGENT_ID,
  PASSTHROUGH_OPERATOR_SCOPE,
  REQUIRED_SYSTEM_AGENT_IDS,
  SYSTEM_AGENT_TAG,
  systemAgentRefusal,
} from "./system-agents.js";

describe("the reserved tag and ids", () => {
  it("names the System tag exactly as it is written to agent records", () => {
    expect(SYSTEM_AGENT_TAG).toBe("System");
  });

  it("lists the built-in agents whose System tag is repaired on every boot", () => {
    // Pinned as a set with its order, because the list is the repair sweep's
    // input: an entry dropped here stops that agent healing, and an entry added
    // makes boot start writing a tag onto an agent that never had one.
    expect([...REQUIRED_SYSTEM_AGENT_IDS]).toEqual(["passthrough", "flowdown-compiler", "engram", "coordinator"]);
  });

  it("exports the two ids other modules name directly", () => {
    expect(PASSTHROUGH_AGENT_ID).toBe("passthrough");
    expect(ENGRAM_AGENT_ID).toBe("engram");
    expect(REQUIRED_SYSTEM_AGENT_IDS).toContain(PASSTHROUGH_AGENT_ID);
    expect(REQUIRED_SYSTEM_AGENT_IDS).toContain(ENGRAM_AGENT_ID);
  });
});

describe("isSystemAgentTag", () => {
  it("accepts the tag however an operator typed it", () => {
    for (const tag of ["System", "system", "SYSTEM", "SyStEm", "  System  ", "\tsystem\n"]) {
      expect(isSystemAgentTag(tag)).toBe(true);
    }
  });

  it("rejects anything that is not the tag", () => {
    for (const tag of ["", "   ", "Systems", "sys", "System tag", "Sys-tem", "not-system"]) {
      expect(isSystemAgentTag(tag)).toBe(false);
    }
  });

  it("matches on the trimmed value only, not on a tag that merely contains it", () => {
    expect(isSystemAgentTag("System ")).toBe(true);
    expect(isSystemAgentTag("Sys tem")).toBe(false);
    expect(isSystemAgentTag("System,Internal")).toBe(false);
  });
});

describe("isRequiredSystemAgentId", () => {
  it("accepts every id in the list", () => {
    for (const id of REQUIRED_SYSTEM_AGENT_IDS) {
      expect(isRequiredSystemAgentId(id)).toBe(true);
    }
  });

  it("rejects an ordinary agent", () => {
    for (const id of ["main", "jake", "iris", "", "engram-2", "coordinators"]) {
      expect(isRequiredSystemAgentId(id)).toBe(false);
    }
  });

  it("is exact, unlike the tag check: ids are not normalised", () => {
    // Deliberate asymmetry. A tag is typed by an operator, an id is a key, and
    // an id that only matches when lowercased would let "Engram" claim the
    // built-in agent's protections.
    expect(isRequiredSystemAgentId("Engram")).toBe(false);
    expect(isRequiredSystemAgentId(" engram")).toBe(false);
    expect(isRequiredSystemAgentId("engram ")).toBe(false);
  });
});

// The passthrough agent is one agent with many callers, so its id says nothing
// about whether a session is a person's chat. The session key's SCOPE segment
// does: `aa` is the browser chat surface and nothing else mints it, while Fold
// (`openai`), the auto-titler, provider probes, the flowdown lint and the flow
// runtime each have their own. This predicate is what keeps the operator's own
// chats out of the retention reaper and inside the sidebar's live feed.
describe("isInternalPassthroughSessionKey", () => {
  it("is every passthrough session that is not the operator's", () => {
    for (const scope of ["openai", "auto-title", "test", "prepared-task", "summarise-file", "flow-runtime"]) {
      expect(isInternalPassthroughSessionKey(`agent:passthrough:${scope}:run-1`)).toBe(true);
    }
    const proxied = "agent:passthrough:openai:9f2b6c1e-0000-4000-8000-000000000001:proxy:x";
    expect(isInternalPassthroughSessionKey(proxied)).toBe(true);
    expect(isInternalPassthroughSessionKey("agent:passthrough:blank-catalogue")).toBe(true);
  });

  it("is never the operator's own chat, nor another agent's", () => {
    expect(isInternalPassthroughSessionKey("agent:passthrough:aa:614f32bc-40aa-48d3-8e45-c5082352b5d0")).toBe(false);
    expect(isInternalPassthroughSessionKey("agent:main:openai:run-1")).toBe(false);
    expect(isInternalPassthroughSessionKey("agent:passthroughx:openai:run-1")).toBe(false);
  });
});

describe("isOperatorPassthroughSessionKey", () => {
  it("names the scope the browser chat surface mints", () => {
    expect(PASSTHROUGH_OPERATOR_SCOPE).toBe("aa");
  });

  it("accepts a chat started from the chat UI in passthrough mode", () => {
    expect(isOperatorPassthroughSessionKey("agent:passthrough:aa:614f32bc-40aa-48d3-8e45-c5082352b5d0")).toBe(true);
    expect(isOperatorPassthroughSessionKey("agent:passthrough:aa:welcome")).toBe(true);
    // A rest with its own colons is still one rest.
    expect(isOperatorPassthroughSessionKey("agent:passthrough:aa:probe-1:retry-2")).toBe(true);
  });

  it("rejects every internal caller of the same agent", () => {
    for (const scope of ["openai", "auto-title", "test", "prepared-task", "summarise-file", "flow-runtime"]) {
      expect(isOperatorPassthroughSessionKey(`agent:passthrough:${scope}:run-1`)).toBe(false);
    }
  });

  it("rejects a scope-less key, whose tail is a name and not a scope", () => {
    // The reaper's own fixtures are shaped this way, and they must stay
    // reapable: `agent:passthrough:aa` ends in an id that happens to read `aa`.
    expect(isOperatorPassthroughSessionKey("agent:passthrough:blank-catalogue")).toBe(false);
    expect(isOperatorPassthroughSessionKey("agent:passthrough:aa")).toBe(false);
    expect(isOperatorPassthroughSessionKey("agent:passthrough:aa:")).toBe(false);
  });

  it("rejects another agent, including one whose id starts with the same letters", () => {
    expect(isOperatorPassthroughSessionKey("agent:main:aa:chat-1")).toBe(false);
    expect(isOperatorPassthroughSessionKey("agent:passthrough-audit:aa:x")).toBe(false);
    expect(isOperatorPassthroughSessionKey("agent:passthroughx:aa:x")).toBe(false);
  });

  it("is exact about case and shape, like the id check beside it", () => {
    expect(isOperatorPassthroughSessionKey("agent:passthrough:AA:x")).toBe(false);
    expect(isOperatorPassthroughSessionKey("AGENT:PASSTHROUGH:AA:X")).toBe(false);
    expect(isOperatorPassthroughSessionKey(" agent:passthrough:aa:x")).toBe(false);
    expect(isOperatorPassthroughSessionKey("passthrough:aa:x")).toBe(false);
    expect(isOperatorPassthroughSessionKey("")).toBe(false);
  });
});

describe("systemAgentRefusal", () => {
  it("refuses every built-in system agent, in the one code, for deleting and for making it the main agent", () => {
    for (const agentId of REQUIRED_SYSTEM_AGENT_IDS) {
      expect(systemAgentRefusal(agentId, "delete"), agentId).toEqual({
        error: "protected_system_agent",
        message: `'${agentId}' is a system agent. The platform relies on it, so it cannot be deleted.`,
      });
      expect(systemAgentRefusal(agentId, "make_main"), agentId).toEqual({
        error: "protected_system_agent",
        message: `'${agentId}' is a system agent. The platform relies on it, so it cannot be made the main agent.`,
      });
    }
  });

  it("says nothing about any other agent, the generic worker and main included", () => {
    for (const agentId of ["main", "general", "writer", "system-notes", "Passthrough"]) {
      expect(systemAgentRefusal(agentId, "delete"), agentId).toBeNull();
      expect(systemAgentRefusal(agentId, "make_main"), agentId).toBeNull();
    }
  });
});
