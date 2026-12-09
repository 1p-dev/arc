/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectAccountPoolsCard } from "@/components/projects/ProjectAccountPoolsCard";
import type { Project } from "@/monitors/projects";

const state = vi.hoisted(() => {
  const request = vi.fn();
  const refresh = vi.fn(async () => undefined);
  return {
    request,
    refresh,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    toast: { success: vi.fn(), error: vi.fn() },
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/monitors/instances", () => ({
  projectsMonitor: { refresh: state.refresh },
}));

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "proj-local-one",
    name: "Example Org",
    description: null,
    avatar: { kind: "default" },
    defaultWorkspaceId: null,
    parentId: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    counts: {
      agent: 2,
      workspace: 1,
      memory: 0,
      job: 0,
      flow: 0,
      scheduled_task: 0,
      contact_list: 0,
      team: 0,
    },
    ...overrides,
  };
}

describe("ProjectAccountPoolsCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            pools: [
              {
                id: "default",
                name: "Default Pool",
                isDefault: true,
                accountOrder: ["openai:default"],
                strategy: { kind: "inherit" },
                accountCount: 1,
              },
              {
                id: "g1",
                name: "G1",
                isDefault: false,
                accountOrder: ["anthropic:g1"],
                strategy: { kind: "inherit" },
                accountCount: 1,
              },
            ],
          },
        };
      }
      if (method === "pools.assignProject") {
        return { ok: true, payload: { ok: true } };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("saves allowed pools via pools.assignProject and refreshes projectsMonitor", async () => {
    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard
          project={makeProject({ defaultPoolId: "g1" })}
          gateway={state.gateway}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByRole("checkbox", { name: "Allow G1" })).toBeTruthy();
    });
    expect(screen.getByText("Default Pool + G1")).toBeTruthy();

    const saveBtn = document.querySelector<HTMLButtonElement>("[data-project-pools-save]");
    expect(saveBtn?.disabled).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: "Allow G1" }));
    expect(saveBtn?.disabled).toBe(false);

    fireEvent.click(saveBtn!);
    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("pools.assignProject", {
        projectId: "proj-local-one",
        defaultPoolId: "g1",
        allowedPools: ["g1"],
      });
    });
    expect(state.refresh).toHaveBeenCalledTimes(1);
    expect(state.toast.success).toHaveBeenCalledWith("Project account pools updated.");
  });

  it("clears allowedPools to null when all checkboxes are unticked", async () => {
    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard
          project={makeProject({ defaultPoolId: "g1", allowedPools: ["g1"] })}
          gateway={state.gateway}
        />
      </MemoryRouter>,
    );

    const g1Checkbox = await screen.findByRole("checkbox", { name: "Allow G1" });
    expect(g1Checkbox.getAttribute("data-state")).toBe("checked");

    fireEvent.click(g1Checkbox);
    const saveBtn = document.querySelector<HTMLButtonElement>("[data-project-pools-save]")!;
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("pools.assignProject", {
        projectId: "proj-local-one",
        defaultPoolId: "g1",
        allowedPools: null,
      });
    });
  });

  it("labels an empty allowed-pools list as Default Pool only when inheriting Default Pool", async () => {
    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard project={makeProject()} gateway={state.gateway} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText("Default Pool only")).toBeTruthy();
    });
    expect(screen.queryByText(/Unrestricted/i)).toBeNull();
  });

  it("stacks the Default pool label above its dropdown rather than sitting flush inline", async () => {
    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard project={makeProject()} gateway={state.gateway} />
      </MemoryRouter>,
    );

    const dropdown = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>("[data-project-default-pool-select]");
      expect(el).toBeTruthy();
      return el!;
    });
    const label = document.querySelector<HTMLLabelElement>('label[for="project-default-pool-select"]');
    expect(label).toBeTruthy();
    expect(label?.className.split(/\s+/)).toContain("block");
    expect(dropdown.className.split(/\s+/)).toContain("flex");
    expect(dropdown.className.split(/\s+/)).not.toContain("inline-flex");
  });

  it("warns when Inherit (Default Pool) is outside ticked Allowed pools, and clears the tip once Default matches", async () => {
    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard project={makeProject()} gateway={state.gateway} />
      </MemoryRouter>,
    );

    const g1Checkbox = await screen.findByRole("checkbox", { name: "Allow G1" });
    expect(document.querySelector("[data-project-default-outside-allowed]")).toBeNull();

    fireEvent.click(g1Checkbox);
    const tip = document.querySelector("[data-project-default-outside-allowed]");
    expect(tip?.textContent).toContain("Default Pool");
    expect(tip?.textContent).toContain("not ticked under Allowed pools");

    const dropdown = document.querySelector<HTMLButtonElement>("[data-project-default-pool-select]")!;
    fireEvent.click(dropdown);
    const g1Option = await screen.findByRole("option", { name: /^G1\b/ });
    fireEvent.click(g1Option);

    expect(document.querySelector("[data-project-default-outside-allowed]")).toBeNull();
  });

  it("saves both Default pool and Allowed pools in one save regardless of click order", async () => {
    // Order 1: Allowed first, then Default.
    const first = render(
      <MemoryRouter>
        <ProjectAccountPoolsCard project={makeProject()} gateway={state.gateway} />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("checkbox", { name: "Allow G1" }));
    fireEvent.click(document.querySelector<HTMLButtonElement>("[data-project-default-pool-select]")!);
    fireEvent.click(await screen.findByRole("option", { name: /^G1\b/ }));
    fireEvent.click(document.querySelector<HTMLButtonElement>("[data-project-pools-save]")!);

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("pools.assignProject", {
        projectId: "proj-local-one",
        defaultPoolId: "g1",
        allowedPools: ["g1"],
      });
    });

    first.unmount();
    state.request.mockClear();

    // Order 2: Default first, then Allowed.
    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard project={makeProject()} gateway={state.gateway} />
      </MemoryRouter>,
    );

    await screen.findByRole("checkbox", { name: "Allow G1" });
    fireEvent.click(document.querySelector<HTMLButtonElement>("[data-project-default-pool-select]")!);
    fireEvent.click(await screen.findByRole("option", { name: /^G1\b/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Allow G1" }));
    fireEvent.click(document.querySelector<HTMLButtonElement>("[data-project-pools-save]")!);

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("pools.assignProject", {
        projectId: "proj-local-one",
        defaultPoolId: "g1",
        allowedPools: ["g1"],
      });
    });
  });

  it("hides cleanly when pools.list is unsupported", async () => {
    state.request.mockResolvedValue({ ok: false, error: { message: "unknown method: pools.list" } });

    const { container } = render(
      <MemoryRouter>
        <ProjectAccountPoolsCard project={makeProject()} gateway={state.gateway} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(container.querySelector("[data-project-account-pools-card]")).toBeNull();
    });
  });
});
