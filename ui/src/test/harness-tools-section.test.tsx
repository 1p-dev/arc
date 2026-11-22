/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Advanced > Tools on a harness agent's page (design `agents-ui`, step 7): Arc's
 * own tools are on and locked, every other MCP server has one switch, and a
 * server that needs a secret says only the operator turns it on.
 */

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));
vi.mock("@/monitors/instances", () => ({ agentsMonitor: { refresh: vi.fn() } }));

import { GatewayContext } from "@/gateway/store";
import type { AgentHarness } from "@/lib/harness-agents";
import { HarnessToolsSection } from "@/pages/agents/harness/HarnessToolsSection";

const HARNESS: AgentHarness = {
  id: "claude",
  displayName: "Claude Code",
  seeded: false,
  machine: null,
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
  machines: [],
  models: { arc: [], own: [] },
  mcpServers: [
    { name: "docs", operatorOnly: false },
    { name: "postgres", operatorOnly: true },
  ],
};

function renderSection(options: { harness?: Partial<AgentHarness>; choices?: unknown; get?: unknown; set?: unknown } = {}) {
  const request = vi.fn(async (method: string) =>
    method === "agent.harness.get"
      ? (options.get ?? { ok: true, payload: { choices: options.choices ?? CHOICES } })
      : (options.set ?? { ok: true, payload: { agentId: "robin", changed: [] } }),
  );
  render(
    <MemoryRouter>
      <GatewayContext.Provider value={{ request } as never}>
        <HarnessToolsSection agentId="robin" harness={{ ...HARNESS, ...options.harness }} />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  return request;
}

const lastSet = (request: ReturnType<typeof vi.fn>) =>
  request.mock.calls.filter(([method]) => method === "agent.harness.set").at(-1)?.[1];

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("Advanced > Tools on a harness agent", () => {
  it("has Arc's own tools always on and locked, then one switch for each MCP server", async () => {
    renderSection();

    expect(screen.getByRole("region", { name: "Tools" })).toBeInTheDocument();
    const arc = screen.getByRole("switch", { name: "Arc, always on" });
    expect(arc).toBeChecked();
    expect(arc).toBeDisabled();
    expect(await screen.findByRole("switch", { name: "docs" })).not.toBeChecked();
    expect(document.querySelector("[data-section-count]")).toHaveTextContent("0 of 2 MCP servers on");
    expect(screen.getByRole("switch", { name: "postgres" })).not.toBeChecked();
    expect(screen.getAllByRole("switch")).toHaveLength(3);
  });

  it("says why a server that needs a secret is the operator's, and still lets the operator turn it on", async () => {
    const request = renderSection();
    const postgres = await screen.findByRole("switch", { name: "postgres" });

    const row = postgres.closest("li") as HTMLElement;
    expect(row).toHaveTextContent("Needs a secret. Only you can turn it on, not an agent.");
    expect(postgres).not.toBeDisabled();
    fireEvent.click(postgres);
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { mcpServers: ["postgres"] } }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
  });

  it("sends only the server list, and says a server taken away restarts its open sessions", async () => {
    renderSection({ harness: { mcpServers: ["docs"] } });
    const docs = await screen.findByRole("switch", { name: "docs" });
    expect(docs).toBeChecked();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();

    fireEvent.click(docs);

    const bar = screen.getByRole("button", { name: "Apply" }).closest("[data-apply-bar]") as HTMLElement;
    expect(bar).toHaveTextContent("Saving restarts its open sessions at their next message.");
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.getByRole("switch", { name: "docs" })).toBeChecked();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  it("does not say a server added restarts anything", async () => {
    renderSection();
    fireEvent.click(await screen.findByRole("switch", { name: "docs" }));

    const bar = screen.getByRole("button", { name: "Apply" }).closest("[data-apply-bar]") as HTMLElement;
    expect(bar).not.toHaveTextContent("restarts");
  });

  it("keeps a server it is given that this installation no longer sets up, so it can be turned off", async () => {
    const request = renderSection({ harness: { mcpServers: ["gone"] } });

    const gone = await screen.findByRole("switch", { name: "gone" });
    expect(gone).toBeChecked();
    expect(gone.closest("li")).toHaveTextContent("No longer set up on this installation.");
    fireEvent.click(gone);
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastSet(request)).toEqual({ agentId: "robin", harness: { mcpServers: [] } }));
  });

  it("says in words, with a link to Admin > MCP, when there are no other servers", async () => {
    renderSection({ choices: { ...CHOICES, mcpServers: [] } });

    const line = await screen.findByText(/No other MCP servers are set up yet/);
    // "0 of 0 MCP servers on" says nothing, so there is no count with no servers (seen on host.example.com).
    expect(document.querySelector("[data-section-count]")).toBeNull();
    expect(within(line).getByRole("link", { name: "Admin › MCP" })).toHaveAttribute("href", "/admin/mcp");
    expect(screen.getAllByRole("switch")).toHaveLength(1);
  });

  it("keeps the draft and says the runtime's refusal when a change is refused", async () => {
    renderSection({
      set: { ok: false, payload: { error: "harness_mcp_server_operator", message: "The MCP server 'postgres' needs a secret." } },
    });
    fireEvent.click(await screen.findByRole("switch", { name: "postgres" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("The MCP server 'postgres' needs a secret."));
    expect(screen.getByRole("switch", { name: "postgres" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Apply" })).toBeInTheDocument();
  });

  it("changes nothing and offers no switch when the servers cannot be read, and says so", async () => {
    renderSection({ get: { ok: false, payload: { message: "no" } } });

    expect(await screen.findByRole("status")).toHaveTextContent("could not be read");
    expect(screen.getAllByRole("switch")).toHaveLength(1);
  });
});

describe("the helpers the old Harness list needed", () => {
  it("are gone, and read by no file", () => {
    const sources: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(entry.name) && !path.endsWith("harness-tools-section.test.tsx")) sources.push(path);
      }
    };
    walk("src");
    for (const path of sources) {
      const text = readFileSync(path, "utf8");
      // The text typed as a list of models, and the one-line-per-setting rows of the old list.
      expect(text, path).not.toContain("readModelList");
      expect(text, path).not.toContain("harnessAgentSettingsRows");
    }
  });
});
