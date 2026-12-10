import { describe, expect, it } from "vitest";
import { SANDBOX_BUILTINS } from "player-one/plugin-sdk/tool-policy";
import { setCatalogue } from "../../runtime/src/agents/tools/dynamic/catalogue.js";
import { JAIL_FLOOR, isWithinJailCeiling, RESERVED_SANDBOX_TOOL_NAMES } from "../../runtime/src/agents/sandbox/jail-floor.js";
import { isToolReachableBySandboxAgent } from "../../runtime/src/agents/sandbox/reachability.js";

/**
 * `SANDBOX_BUILTINS` (plugin) is authoritative; `JAIL_FLOOR` (runtime) is a
 * mirror the invoke gate can see, because the plugin depends on runtime's SDK
 * and runtime cannot import upward. Two copies are only safe while something
 * fails when they differ. This is that something.
 */
describe("jail floor mirror", () => {
  it("matches the authoritative list exactly", () => {
    expect([...JAIL_FLOOR].toSorted()).toEqual([...SANDBOX_BUILTINS].toSorted());
  });
});

describe("the invoke gate enforces the floor as a ceiling", () => {
  // A jailed agent whose stored config has been widened beyond the floor --
  // by hand, or by some writer nobody has thought of yet.
  const widened = {
    agents: {
      list: [
        {
          id: "jailed",
          workspace: "/tmp/jailed",
          sandbox: { mode: "all" },
          tools: { sandbox: { tools: { allow: ["read", "exec", "save_memory", "serve_file"] } } },
        },
      ],
    },
  } as never;

  it("refuses a tool outside the floor even when the config allows it", () => {
    for (const beyond of ["exec", "save_memory", "serve_file"]) {
      expect(
        isToolReachableBySandboxAgent(widened, "jailed", beyond),
        `${beyond} is outside the floor and must be refused whatever the config says`,
      ).toBe(false);
    }
  });

  it("still honours the config for tools inside the floor", () => {
    // The ceiling narrows; it does not replace the per-agent allowlist.
    expect(isToolReachableBySandboxAgent(widened, "jailed", "read")).toBe(true);
    // In the floor, but this agent's config does not list it.
    expect(isToolReachableBySandboxAgent(widened, "jailed", "todo")).toBe(false);
  });

  it("never gives a jailed agent the contacts tools, so it cannot verify the visitor it talks to", () => {
    // `private-repo/1p/plans/a2a-agent-sharing/sections/11-contacts.md` item 2: having
    // `contacts_manage` is the permission to set a channel's `verified`. A public
    // chatbot must not be able to upgrade the stranger it is talking to, even
    // when its stored config names the tool.
    const asksForContacts = {
      agents: {
        list: [
          {
            id: "jailed",
            workspace: "/tmp/jailed",
            sandbox: { mode: "all" },
            tools: { sandbox: { tools: { allow: ["read", "contacts_manage", "contact_lists_manage"] } } },
          },
        ],
      },
    } as never;
    for (const tool of ["contacts_manage", "contact_lists_manage"]) {
      expect(SANDBOX_BUILTINS as readonly string[]).not.toContain(tool);
      expect(isWithinJailCeiling("jailed", tool)).toBe(false);
      expect(isToolReachableBySandboxAgent(asksForContacts, "jailed", tool)).toBe(false);
    }
  });

  it.each(["a2a_connections", "share"])(
    "never gives a jailed agent %s, so it cannot pair, share or invite anybody into its visitors' chats",
    (tool) => {
      // Pairing and publishing live on `a2a_connections`. Since the sharing
      // fold (private-repo/1p/plans/shared-documents/ D29) a chat invite is no action of
      // that tool: it is a share of kind chat, made with Share... and rotated
      // or ended with the `share` tool. A public chatbot opening the chat it
      // holds with a stranger to other parties is what the jail exists to
      // prevent, whatever its stored config names.
      const asksForTool = {
        agents: {
          list: [
            {
              id: "jailed",
              workspace: "/tmp/jailed",
              sandbox: { mode: "all" },
              tools: { sandbox: { tools: { allow: ["read", tool] } } },
            },
          ],
        },
      } as never;
      expect(SANDBOX_BUILTINS as readonly string[]).not.toContain(tool);
      expect(isWithinJailCeiling("jailed", tool)).toBe(false);
      expect(isToolReachableBySandboxAgent(asksForTool, "jailed", tool)).toBe(false);
    },
  );

  it("leaves a non-sandboxed agent alone", () => {
    const ordinary = {
      agents: { list: [{ id: "worker", workspace: "/tmp/w", tools: { allow: ["exec"] } }] },
    } as never;
    expect(isToolReachableBySandboxAgent(ordinary, "worker", "exec")).toBe(true);
  });

  it("admits an operator-authored sandbox_ tool the catalogue grants this agent, and nothing else by its prefix", () => {
    // The prefix alone used to be the ceiling for dynamic tools, which put the
    // owner's built-in `sandbox_agent_edit` and `sandbox_workspace_*` inside
    // every jail (review of 2026-10-20, should-fix 1). The catalogue decides.
    setCatalogue([
      { name: "sandbox_check_order", availableToAgents: ["jailed"] },
      { name: "sandbox_other_agents_tool", availableToAgents: ["someone_else"] },
      // A hand-placed definition under a built-in's name grants nothing.
      { name: "sandbox_agent_edit", availableToAgents: ["jailed"] },
    ] as never);
    try {
      expect(isWithinJailCeiling("jailed", "sandbox_check_order")).toBe(true);
      expect(isWithinJailCeiling("jailed", "sandbox_other_agents_tool")).toBe(false);
      expect(isWithinJailCeiling("jailed", "check_order")).toBe(false);
      for (const owner of ["sandbox_agent_edit", "sandbox_nudge", "sandbox_workspace_share", "sandbox_workspace_unshare", "sandbox_workspace_list"]) {
        expect(RESERVED_SANDBOX_TOOL_NAMES.has(owner), owner).toBe(true);
        expect(isWithinJailCeiling("jailed", owner), owner).toBe(false);
      }
      // The floor's own sandbox_ tools stay in, as floor names.
      expect(isWithinJailCeiling("jailed", "sandbox_search")).toBe(true);
      // And the invoke gate agrees, whatever a hand-edited config allows.
      const handEdited = {
        agents: {
          list: [
            {
              id: "jailed",
              workspace: "/tmp/jailed",
              sandbox: { mode: "all" },
              tools: { sandbox: { tools: { allow: ["read", "sandbox_check_order", "sandbox_workspace_list"] } } },
            },
          ],
        },
      } as never;
      expect(isToolReachableBySandboxAgent(handEdited, "jailed", "sandbox_check_order")).toBe(true);
      expect(isToolReachableBySandboxAgent(handEdited, "jailed", "sandbox_workspace_list")).toBe(false);
    } finally {
      setCatalogue([]);
    }
  });
});
