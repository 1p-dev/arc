/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #658: the Tools panel is where the startup warning about an unknown
 * allowlist entry points, so it is where an operator removes the name from
 * every agent at once. Preview, confirm, result -- and an error that stays on
 * screen instead of vanishing into a toast.
 */

const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

const state = vi.hoisted(() => ({
  preview: vi.fn(),
  remove: vi.fn(),
  refetch: vi.fn(async () => {}),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentTools: () => ({
    state: {
      agentId: "scout",
      stored: true,
      policySource: "operator-override",
      group: "worker",
      alsoAllow: ["host_site"],
      deny: [],
      resolved: { profile: "coding", alsoAllow: ["host_site", "hosting"] },
      current: { profile: "coding", alsoAllow: ["host_site", "hosting"] },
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
          deprecated: false,
          template: { profile: "coding", alsoAllow: ["hosting"] },
        },
      ],
      tools: [{ name: "hosting", label: null, description: "Publish a directory", source: "plugin" }],
    },
    loading: false,
    error: null,
  }),
  setAgentTools: vi.fn(),
  clearAgentTools: vi.fn(),
  previewStaleToolName: state.preview,
  removeStaleToolName: state.remove,
}));

import { AgentToolsTab } from "@/components/agent-tools/AgentToolsTab";

beforeEach(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  state.preview.mockReset();
  state.remove.mockReset();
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

async function openDialogAndFind(name: string) {
  render(<AgentToolsTab agentId="scout" />);
  fireEvent.click(screen.getByRole("button", { name: /remove a stale tool name/i }));
  await screen.findByRole("dialog");
  fireEvent.change(screen.getByLabelText("Tool name"), { target: { value: name } });
  fireEvent.click(screen.getByRole("button", { name: /^find$/i }));
}

describe("removing a stale tool name from the Tools panel (#658)", () => {
  it("previews every agent carrying the name before anything is written", async () => {
    state.preview.mockResolvedValue({
      name: "host_site",
      classification: "alias",
      aliasOf: "hosting",
      agents: [
        {
          agentId: "scout",
          group: "worker",
          policySource: "operator-override",
          occurrences: [{ store: "override", list: "alsoAllow" }],
          restoredByResolution: false,
        },
        {
          agentId: "writer",
          group: "worker",
          policySource: "role-default",
          occurrences: [{ store: "config", list: "alsoAllow" }],
          restoredByResolution: false,
        },
      ],
      agentCount: 2,
      occurrenceCount: 2,
      removableCount: 2,
    });

    await openDialogAndFind("host_site");

    expect(await screen.findByText(/2 agents, 2 lists\./)).toBeTruthy();
    expect(screen.getByText("scout")).toBeTruthy();
    expect(screen.getByText("writer")).toBeTruthy();
    expect(screen.getByText(/former name of hosting/i)).toBeTruthy();
    // Nothing is written by a preview.
    expect(state.remove).not.toHaveBeenCalled();
  });

  it("removes only on the explicit confirmation, and reports what happened", async () => {
    state.preview.mockResolvedValue({
      name: "host_site",
      classification: "unknown",
      agents: [
        {
          agentId: "scout",
          group: "worker",
          policySource: "operator-override",
          occurrences: [{ store: "override", list: "alsoAllow" }],
          restoredByResolution: false,
        },
      ],
      agentCount: 1,
      occurrenceCount: 1,
      removableCount: 1,
    });
    state.remove.mockResolvedValue({
      name: "host_site",
      matched: 2,
      removed: [{ agentId: "scout", occurrences: [{ store: "override", list: "alsoAllow" }] }],
      skipped: [{ agentId: "engram", reason: "protected_system_agent" }],
      failed: [{ agentId: "writer", message: "config is read-only" }],
    });

    await openDialogAndFind("host_site");

    const confirm = await screen.findByRole("button", { name: /remove from 1 agent$/i });
    expect(state.remove).not.toHaveBeenCalled();
    fireEvent.click(confirm);

    expect(await screen.findByText(/Removed/)).toBeTruthy();
    expect(state.remove).toHaveBeenCalledWith(expect.anything(), "host_site");
    expect(screen.getByText(/Left in place on engram/)).toBeTruthy();
    expect(screen.getByText("writer")).toBeTruthy();
    expect(screen.getByText(/config is read-only/)).toBeTruthy();
    await waitFor(() => expect(state.refetch).toHaveBeenCalled());
  });

  it("offers no removal when the name is kept by the agent's group", async () => {
    state.preview.mockResolvedValue({
      name: "hosting",
      classification: "registered",
      agents: [
        {
          agentId: "scout",
          group: "worker",
          policySource: "operator-override",
          occurrences: [{ store: "config", list: "alsoAllow" }],
          restoredByResolution: true,
          restoredFrom: "group-template",
        },
      ],
      agentCount: 1,
      occurrenceCount: 1,
      removableCount: 0,
    });

    await openDialogAndFind("hosting");

    expect(await screen.findByText(/kept by the worker group template/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /remove from/i })).toBeNull();
  });

  it("says so when nothing carries the name", async () => {
    state.preview.mockResolvedValue({
      name: "zz_nothing",
      classification: "unknown",
      agents: [],
      agentCount: 0,
      occurrenceCount: 0,
      removableCount: 0,
    });

    await openDialogAndFind("zz_nothing");

    expect(await screen.findByText(/No agent's tool policy names/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /remove from/i })).toBeNull();
  });

  it("shows a failed lookup in the dialog rather than losing it", async () => {
    state.preview.mockRejectedValue(new Error("gateway is not connected"));

    await openDialogAndFind("host_site");

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("gateway is not connected");
    expect(screen.queryByRole("button", { name: /remove from/i })).toBeNull();
  });
});
