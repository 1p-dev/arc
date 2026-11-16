/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #591. `FlowConfigsTable` is the SECOND Run surface. #583 fixed the library
 * table and deliberately left this one alone, so it kept sending a hardcoded
 * `input: {}` — which #582's gate refuses, meaning an Entry Point flow started
 * from this page failed and never asked for the values.
 *
 * Both directions are pinned here, because the fix could regress either way:
 * a flow WITH declared parameters must prompt, and a flow WITHOUT must keep the
 * single click it has always had. Most flows have no Entry Point, so a dialog
 * in front of those would be worse than the bug.
 */
const state = vi.hoisted(() => ({
  builds: [] as unknown[],
  started: [] as Record<string, unknown>[],
}));

// The runtime stub lives in `vi.hoisted` because the `vi.mock` factory below is
// hoisted above every top-level const; a plain `const` here is not initialised
// by the time the factory runs.
const gateway = vi.hoisted(() => {
  const started: Record<string, unknown>[] = [];
  const builds: unknown[] = [];
  return {
    started,
    builds,
    status: "connected" as const,
    request: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "flow.builds.list") {
        return { ok: true, payload: { builds } };
      }
      if (method === "flow.runs.start") {
        started.push(params ?? {});
        return { ok: true, payload: { run: { id: "run-1" } } };
      }
      return { ok: true, payload: {} };
    }),
  };
});

vi.mock("react-router-dom", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return { ...actual, useNavigate: () => vi.fn() };
});

vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => ({ readFile: vi.fn(), writeFile: vi.fn() }),
}));

vi.mock("@/hooks/useFlows", () => ({
  useFlows: () => ({
    flows: [
      {
        workspaceId: "ws-1",
        name: "Alpha flow",
        path: "/w/ws-1/flows/alpha.flow.md",
        shape: "agent",
        triggers: [],
        description: "",
      },
    ],
    loading: false,
    error: null,
    refresh: vi.fn(),
  }),
}));

vi.mock("@/hooks/useFlowProviders", () => ({
  useFlowProviders: () => ({ providers: [], loading: false, error: null, refresh: vi.fn() }),
}));

vi.mock("@/gateway/store", async () => {
  const react = await vi.importActual<typeof import("react")>("react");
  return { GatewayContext: react.createContext(gateway) };
});

import FlowConfigsTable from "@/pages/flows/FlowConfigsTable";

const build = (entryPointInputSchema: unknown) => ({
  workspaceId: "ws-1",
  flowName: "Alpha flow",
  sourceHash: "abc123",
  entryPointInputSchema,
  status: "built",
  createdAt: "2026-08-23T00:00:00.000Z",
});

function renderTable() {
  return render(
    <MemoryRouter>
      <FlowConfigsTable />
    </MemoryRouter>,
  );
}

async function clickRun() {
  // The row's own Run button, not the context-menu item: Radix's menu needs
  // layout APIs jsdom does not provide, and this is the control an operator
  // actually clicks on this page.
  const run = await screen.findByRole("button", { name: /^Run$/i });
  fireEvent.click(run);
}

describe("FlowConfigsTable Run and Entry Point inputs (#591)", () => {
  beforeEach(() => {
    gateway.builds.length = 0;
    gateway.started.length = 0;
    gateway.request.mockClear();
  });

  it("prompts for the declared parameters instead of sending input:{}", async () => {
    gateway.builds.push(
      build({
        type: "object",
        properties: { city: { type: "string", description: "Where to look" } },
        required: ["city"],
      }),
    );
    renderTable();
    await waitFor(() => expect(gateway.request).toHaveBeenCalledWith("flow.builds.list", { limit: 500 }));
    await clickRun();

    // The dialog is the fix: before #591 this went straight to flow.runs.start
    // with an empty input and the gate refused it.
    expect(await screen.findByText(/Run Alpha flow/i)).toBeInTheDocument();
    expect(gateway.started).toHaveLength(0);
  });

  it("keeps Run one click for a flow that declares no Entry Point", async () => {
    gateway.builds.push(build(null));
    renderTable();
    await waitFor(() => expect(gateway.request).toHaveBeenCalledWith("flow.builds.list", { limit: 500 }));
    await clickRun();

    await waitFor(() => expect(gateway.started).toHaveLength(1));
    expect(screen.queryByText(/Run Alpha flow/i)).not.toBeInTheDocument();
    expect(gateway.started[0]).toMatchObject({ flowName: "Alpha flow", input: {} });
  });
});

describe("FlowConfigsTable's config editor", () => {
  it("draws its footer's four buttons in one size", async () => {
    // Format and Copy path were the Button's "sm" beside Close and Save at its default: one row, two heights
    // (operator, 2026-11-12: "do you check for uneven buttons?").
    renderTable();
    fireEvent.click(await screen.findByRole("button", { name: /^Edit$/ }));
    // The footer: Format and Copy path at its left, Close and Save at its right.
    const footer = (await screen.findByRole("button", { name: "Format" })).parentElement!.parentElement!;
    const buttons = within(footer).getAllByRole("button");
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(["Format", "Copy path", "Close", "Save"]);
    for (const button of buttons) expect(button).toHaveClass("h-10", "px-5");
  });
});
