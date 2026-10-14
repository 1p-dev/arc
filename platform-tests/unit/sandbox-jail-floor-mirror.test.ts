import { describe, expect, it } from "vitest";
import { SANDBOX_BUILTINS } from "player-one/plugin-sdk/tool-policy";
import { JAIL_FLOOR, isWithinJailFloor } from "../../runtime/src/agents/sandbox/jail-floor.js";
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
    // `planning/a2a-agent-sharing/contacts-for-remote-parties.md` item 2: having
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
      expect(isWithinJailFloor(tool)).toBe(false);
      expect(isToolReachableBySandboxAgent(asksForContacts, "jailed", tool)).toBe(false);
    }
  });

  it("never gives a jailed agent the connections tool, so it cannot invite anybody into its visitors' chats", () => {
    // The team room's `invite` lives on `a2a_connections`. A public chatbot
    // opening the chat it holds with a stranger to other parties is what the
    // jail exists to prevent, whatever its stored config names.
    const asksForConnections = {
      agents: {
        list: [
          {
            id: "jailed",
            workspace: "/tmp/jailed",
            sandbox: { mode: "all" },
            tools: { sandbox: { tools: { allow: ["read", "a2a_connections"] } } },
          },
        ],
      },
    } as never;
    expect(SANDBOX_BUILTINS as readonly string[]).not.toContain("a2a_connections");
    expect(isWithinJailFloor("a2a_connections")).toBe(false);
    expect(isToolReachableBySandboxAgent(asksForConnections, "jailed", "a2a_connections")).toBe(false);
  });

  it("leaves a non-sandboxed agent alone", () => {
    const ordinary = {
      agents: { list: [{ id: "worker", workspace: "/tmp/w", tools: { allow: ["exec"] } }] },
    } as never;
    expect(isToolReachableBySandboxAgent(ordinary, "worker", "exec")).toBe(true);
  });

  it("admits operator-authored sandbox_ tools, which is how custom tools reach the jail", () => {
    // The authoring path already forces the prefix (`sandbox_prefix_required`),
    // so honouring it here widens nothing that was not declared.
    expect(isWithinJailFloor("sandbox_check_order")).toBe(true);
    expect(isWithinJailFloor("check_order")).toBe(false);
  });
});
