/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Settings > Computer on a harness agent's page (design `agents-ui`, step 6): the computer it runs on, its folder,
 * and what it may change as one choice (`mayChange`: nothing, its folder, anything). The page sends `mayChange`
 * and `machine`, never `reach` or `readOnly`, and says where the limit is from where the agent runs.
 */

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const copied = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: toasts }));
vi.mock("@/lib/copy-text", () => ({ copyText: copied }));
vi.mock("@/monitors/instances", () => ({ agentsMonitor: { refresh: vi.fn() } }));
// The popup select is Radix's business; a native one stands in so the choices can be driven.
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, disabled, children }: { value: string; onValueChange: (value: string) => void; disabled?: boolean; children: ReactNode }) => (
    <select aria-label="Computer" value={value} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => <option value={value}>{children}</option>,
}));

import { GatewayContext } from "@/gateway/store";
import type { AgentHarness } from "@/lib/harness-agents";
import { HarnessComputerSection } from "@/pages/agents/harness/HarnessComputerSection";

const HARNESS: AgentHarness = {
  id: "claude",
  displayName: "Claude Code",
  seeded: false,
  machine: null,
  home: "/data/workspaces/robin",
  account: "arc",
  mayChange: "folder",
  reach: "folder",
  readOnly: false,
  model: null,
  models: [],
  mcpServers: [],
};

const CHOICES = {
  harnesses: ["claude"],
  readOnly: { claude: true },
  mcpServers: [],
  machines: ["runner-host"],
  mayChange: ["nothing", "folder", "anything"],
  models: { arc: [], own: [] },
};

function renderSection(options: { harness?: Partial<AgentHarness>; choices?: Record<string, unknown>; get?: unknown; set?: unknown } = {}) {
  const request = vi.fn(async (method: string, _params?: unknown) =>
    method === "agent.harness.get"
      ? (options.get ?? { ok: true, payload: { choices: { ...CHOICES, ...options.choices } } })
      : (options.set ?? { ok: true, payload: { agentId: "robin", changed: [] } }),
  );
  render(
    <MemoryRouter>
      <GatewayContext.Provider value={{ request } as never}>
        <HarnessComputerSection agentId="robin" harness={{ ...HARNESS, ...options.harness }} />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  return request;
}

const lastSet = (request: ReturnType<typeof vi.fn>) =>
  request.mock.calls.filter(([method]) => method === "agent.harness.set").at(-1)?.[1];
const radios = () => within(screen.getByRole("group", { name: "What it may change" }));
const RESTART = "Saving restarts its open sessions at their next message.";

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("Settings > Computer on a harness agent", () => {
  it("shows where it runs, its folder, and the three choices with its folder chosen", async () => {
    renderSection();

    expect(screen.getByRole("region", { name: "Computer" })).toBeInTheDocument();
    expect(screen.getByText("Claude Code")).toBeInTheDocument();
    expect(screen.getByText("To use another harness, make a new agent.")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Computer" })).toHaveValue("__arc__");
    expect(screen.getByText("/data/workspaces/robin")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open in Workspace" })).toHaveAttribute("href", "/agents/robin/workspace");
    expect(radios().getAllByRole("radio").map((radio) => radio.textContent)).toEqual(["Nothing (read only)", "Its folder", "Anything"]);
    expect(radios().getByRole("radio", { name: "Its folder" })).toBeChecked();
    expect(screen.getByText("Its harness's own permission prompts are approved automatically.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  it("copies the folder's path", async () => {
    renderSection();

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    expect(copied).toHaveBeenCalledWith("/data/workspaces/robin", "Folder path");
  });

  it("describes the choice by its group, and says the container is the limit on Arc's own computer", async () => {
    renderSection();

    const group = screen.getByRole("group", { name: "What it may change" });
    const hint = document.getElementById(group.getAttribute("aria-describedby") ?? "");
    expect(hint).toHaveTextContent("the container is the limit");
    expect(hint).toHaveTextContent("The folder limit holds on a paired computer.");
  });

  it("sends only mayChange for read only, and says it restarts its open sessions", async () => {
    const request = renderSection();
    await waitFor(() => expect(request).toHaveBeenCalledWith("agent.harness.get", expect.anything()));

    fireEvent.click(radios().getByRole("radio", { name: "Nothing (read only)" }));
    const bar = screen.getByRole("button", { name: "Apply" }).closest("[data-apply-bar]") as HTMLElement;
    expect(bar).toHaveTextContent(RESTART);
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { mayChange: "nothing" } }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
  });

  it("sends only mayChange for anything, with no word about restarts, and the operator needs no card", async () => {
    const request = renderSection();

    fireEvent.click(radios().getByRole("radio", { name: "Anything" }));
    expect(screen.getByText(/install tools and change any file the container holds/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply" }).closest("[data-apply-bar]")).not.toHaveTextContent("restarts");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { mayChange: "anything" } }));
    // The page's own call, not the agent tool: nothing here asks for a reason or waits on a card.
    expect(request).not.toHaveBeenCalledWith("harness_agent_update", expect.anything());
  });

  it("offers no read only where the harness has none, says why, and cannot send it", async () => {
    const request = renderSection({ choices: { readOnly: { claude: false } } });

    await waitFor(() => expect(radios().getByRole("radio", { name: "Nothing (read only)" })).toBeDisabled());
    expect(screen.getByText(/Claude Code has no read-only mode, so Nothing is not offered/)).toBeInTheDocument();
    fireEvent.click(radios().getByRole("radio", { name: "Nothing (read only)" }));
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    expect(radios().getByRole("radio", { name: "Its folder" })).toBeChecked();
    expect(request.mock.calls.filter(([method]) => method === "agent.harness.set")).toEqual([]);
  });

  it("offers only the values the runtime lists", async () => {
    renderSection({ choices: { mayChange: ["folder", "nothing"] } });

    await waitFor(() => expect(radios().queryByRole("radio", { name: "Anything" })).toBeNull());
    expect(radios().getByRole("radio", { name: "Its folder" })).toBeInTheDocument();
  });

  it("never sends the columns it is stored in, whatever is chosen", async () => {
    const request = renderSection();

    for (const name of ["Nothing (read only)", "Anything"]) {
      fireEvent.click(radios().getByRole("radio", { name }));
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      await waitFor(() => expect(request.mock.calls.filter(([method]) => method === "agent.harness.set").length).toBeGreaterThan(0));
      for (const [method, params] of request.mock.calls) {
        if (method !== "agent.harness.set") continue;
        expect(Object.keys((params as { harness: object }).harness), name).not.toContain("reach");
        expect(Object.keys((params as { harness: object }).harness), name).not.toContain("readOnly");
      }
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    }
  });

  it("is empty for a row stored some other way, an older build's read only with computer reach, until the choice is changed", async () => {
    renderSection({ harness: { mayChange: "nothing", readOnly: true, reach: "computer" } });

    expect(radios().getByRole("radio", { name: "Nothing (read only)" })).toBeChecked();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  it("moves to a paired computer and keeps it to its folder: anything drops to its folder at once, as the runtime does", async () => {
    const request = renderSection({ harness: { mayChange: "anything", reach: "computer" } });
    await waitFor(() => expect(screen.getByRole("option", { name: "runner-host" })).toBeInTheDocument());

    fireEvent.change(screen.getByRole("combobox", { name: "Computer" }), { target: { value: "runner-host" } });

    expect(radios().getByRole("radio", { name: "Its folder" })).toBeChecked();
    const bar = screen.getByRole("button", { name: "Apply" }).closest("[data-apply-bar]") as HTMLElement;
    expect(bar).toHaveTextContent(RESTART);
    expect(screen.getByText(/its folder and the extra folders it is given on runner-host/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { machine: "runner-host", mayChange: "folder" } }));
  });

  it("sends only the computer when it was already kept to its folder", async () => {
    const request = renderSection();
    await waitFor(() => expect(screen.getByRole("option", { name: "runner-host" })).toBeInTheDocument());

    fireEvent.change(screen.getByRole("combobox", { name: "Computer" }), { target: { value: "runner-host" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { machine: "runner-host" } }));
  });

  it("on a paired computer names its folder there, offers no copy of a path here, and says the folder limit holds", () => {
    renderSection({ harness: { machine: "runner-host", home: undefined } });

    expect(screen.getByRole("combobox", { name: "Computer" })).toHaveValue("runner-host");
    expect(screen.getByText("Its own folder on runner-host")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
    expect(screen.getByText(/on runner-host, and no others/)).toBeInTheDocument();
  });

  it("says so, with a link, when no computer is paired", async () => {
    renderSection({ choices: { machines: [] } });

    const line = await screen.findByText(/No computers are paired yet/);
    expect(within(line).getByRole("link", { name: "Admin › Devices" })).toHaveAttribute("href", "/admin/devices");
  });

  it("keeps the draft and says the runtime's refusal when a change is refused", async () => {
    renderSection({ set: { ok: false, payload: { error: "harness_reach_operator", message: "Only the operator widens this." } } });

    fireEvent.click(radios().getByRole("radio", { name: "Anything" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Only the operator widens this."));
    expect(radios().getByRole("radio", { name: "Anything" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Apply" })).toBeInTheDocument();
  });

  it("goes back to what is saved on Discard", () => {
    renderSection();

    fireEvent.click(radios().getByRole("radio", { name: "Anything" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));

    expect(radios().getByRole("radio", { name: "Its folder" })).toBeChecked();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });
});
