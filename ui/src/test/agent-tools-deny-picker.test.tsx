/** @vitest-environment jsdom */

/**
 * #729: "Agents > Advanced > Tools silently drops deny-list changes".
 *
 * The deny picker offered the GROUP TEMPLATE and nothing else. A group
 * template carries plugin tools; the CORE tools an agent can call arrive from
 * the Player One profile the template names, and a dozen of them (memory_search,
 * the sessions_* family, cron, webhook, image) are in the profile and NOT in
 * the template. Those were rendered at half opacity with the checkbox
 * disabled and no message at all, so an operator trying to block one ticked
 * nothing, saved an empty deny list, and was told nothing.
 *
 * The control case matters as much as the fix: a tool the template DOES carry
 * was always deniable, and must stay so.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

/** A worker-grouped agent on the coding profile -- the reporter's shape. */
const state = vi.hoisted(() => ({
  setAgentTools: vi.fn(async () => ({})),
  clearAgentTools: vi.fn(async () => {}),
  refetch: vi.fn(async () => {}),
}));

// `exec` is in the worker template AND in the coding profile; `memory_search`
// is in the profile only; `oc_vault_manage` is in neither (hard-excluded, and
// no policy can grant it). One of each is what the cases below need.
const GROUP_ALSO_ALLOW = ["exec", "teammate", "tools_load", "hosting"];
const CODING_PROFILE_TOOLS = ["exec", "read", "memory_search", "image"];

vi.mock("@/monitors/hooks", () => ({
  useAgentTools: () => ({
    state: {
      agentId: "scout",
      stored: false,
      policySource: "role-default",
      group: "worker",
      alsoAllow: [],
      deny: [],
      resolved: { profile: "coding", alsoAllow: GROUP_ALSO_ALLOW },
      current: { profile: "coding", alsoAllow: GROUP_ALSO_ALLOW },
    },
    loading: false,
    error: null,
    refetch: state.refetch,
  }),
  useToolCatalogue: () => ({
    catalogue: {
      groups: [
        {
          id: "worker",
          label: "Worker",
          description: "Executes domain work.",
          template: { profile: "coding", alsoAllow: GROUP_ALSO_ALLOW },
        },
      ],
      profiles: [
        { id: "minimal", label: "Minimal", tools: ["read"] },
        { id: "coding", label: "Coding", tools: CODING_PROFILE_TOOLS },
        { id: "messaging", label: "Messaging", tools: ["read"] },
        { id: "full", label: "Full", tools: CODING_PROFILE_TOOLS },
      ],
      tools: [
        { name: "exec", label: null, description: "Run shell commands", source: "player-one" },
        { name: "read", label: null, description: "Read file contents", source: "player-one" },
        { name: "memory_search", label: null, description: "Search memory", source: "player-one" },
        { name: "image", label: null, description: "Image understanding", source: "player-one" },
        { name: "teammate", label: null, description: "Message an agent", source: "plugin" },
        { name: "tools_load", label: null, description: "Load tools", source: "plugin" },
        { name: "hosting", label: null, description: "Publish a site", source: "plugin" },
        { name: "oc_vault_manage", label: null, description: "Vault admin", source: "plugin" },
      ],
    },
    loading: false,
    error: null,
  }),
  setAgentTools: state.setAgentTools,
  clearAgentTools: state.clearAgentTools,
  previewStaleToolName: vi.fn(),
  removeStaleToolName: vi.fn(),
}));

import { AgentToolsTab } from "@/components/agent-tools/AgentToolsTab";

beforeEach(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  state.setAgentTools.mockClear();
  state.clearAgentTools.mockClear();
  state.refetch.mockClear();
});

afterEach(() => {
  cleanup();
  if (originalScrollIntoView) {
    Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollIntoView);
  } else {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  }
});

/** Open the remove drawer and narrow it to one tool with the search box. */
async function openDenyDrawerFilteredTo(name: string): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  const drawer = await screen.findByRole("dialog");
  fireEvent.change(within(drawer).getByPlaceholderText(/Search tools/), {
    target: { value: name },
  });
  return drawer;
}

describe("deny picker candidates (#729)", () => {
  it("control: a tool the group template carries is deniable and saves", async () => {
    render(<AgentToolsTab agentId="scout" agentLabel="Scout" />);

    const drawer = await openDenyDrawerFilteredTo("exec");
    const box = within(drawer).getByRole("checkbox");
    expect(box).not.toBeDisabled();
    fireEvent.click(box);
    fireEvent.click(within(drawer).getByRole("button", { name: "Apply" }));

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(state.setAgentTools).toHaveBeenCalledWith(expect.anything(), "scout", {
        group: "worker",
        alsoAllow: [],
        deny: ["exec"],
      });
    });
  });

  it("a tool the PROFILE grants is deniable even though no group template names it", async () => {
    render(<AgentToolsTab agentId="scout" agentLabel="Scout" />);

    const drawer = await openDenyDrawerFilteredTo("memory_search");
    const box = within(drawer).getByRole("checkbox");
    expect(box).not.toBeDisabled();
    fireEvent.click(box);
    fireEvent.click(within(drawer).getByRole("button", { name: "Apply" }));

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(state.setAgentTools).toHaveBeenCalledWith(expect.anything(), "scout", {
        group: "worker",
        alsoAllow: [],
        deny: ["memory_search"],
      });
    });
  });

  it("a tool the agent genuinely cannot call stays disabled AND says why", async () => {
    render(<AgentToolsTab agentId="scout" agentLabel="Scout" />);

    const drawer = await openDenyDrawerFilteredTo("oc_vault_manage");
    expect(within(drawer).getByRole("checkbox")).toBeDisabled();
    expect(
      within(drawer).getByText(/not available to this agent's group or profile/i),
    ).toBeInTheDocument();
  });

  it("marks a profile-granted tool so the operator can see where it came from", async () => {
    render(<AgentToolsTab agentId="scout" agentLabel="Scout" />);

    const drawer = await openDenyDrawerFilteredTo("memory_search");
    expect(within(drawer).getByText("in profile")).toBeInTheDocument();
  });
});

/** A source's segment in the Tools section's "Show tools from" control: its name, then its count. */
function sourceSegment(name: string) {
  return within(screen.getByRole("group", { name: "Show tools from" })).getByRole("button", { name });
}

describe("resolved preview counts the profile's contribution (#729)", () => {
  it("shows profile-granted tools as chips with no live capture", () => {
    render(<AgentToolsTab agentId="scout" agentLabel="Scout" />);

    // memory_search and image reach the agent through the coding profile.
    // Before the fix the chips came from the group template alone, so the
    // preview disagreed with what the agent could actually call.
    expect(sourceSegment("Profile 3")).toBeInTheDocument();
    const chips = screen.getByTestId("effective-tool-chips");
    for (const name of ["memory_search", "image", "read"]) {
      expect(within(chips).getByText(name)).toBeInTheDocument();
    }
  });

  it("moves a denied profile tool out of the available count", async () => {
    render(<AgentToolsTab agentId="scout" agentLabel="Scout" />);

    const drawer = await openDenyDrawerFilteredTo("memory_search");
    fireEvent.click(within(drawer).getByRole("checkbox"));
    fireEvent.click(within(drawer).getByRole("button", { name: "Apply" }));

    await waitFor(() => {
      expect(sourceSegment("Denied 1")).toBeInTheDocument();
    });
    expect(sourceSegment("Profile 2")).toBeInTheDocument();
  });
});
