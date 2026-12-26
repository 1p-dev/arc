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
    expect(screen.getByText("G1 only")).toBeTruthy();
    expect(screen.queryByText("Default Pool + G1")).toBeNull();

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

  it("labels an empty allowed-pools list as Default Pool only when inheriting Default Pool, keeping unconfigured copy", async () => {
    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard project={makeProject()} gateway={state.gateway} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText("Default Pool only")).toBeTruthy();
    });
    expect(
      screen.getByText(
        "Choose which account pool chats in Example Org use by default, and which pools agents here may use without asking.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Chats and tasks without their own pool use their agent's pool, or else Default Pool. Chats of an agent set up on a coding harness use that harness's pool in place of Default Pool, unless they run on Arc. Chats on Antigravity CLI use its own sign-in, but only run if their pool allows it.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "No pools ticked: agents may use Default Pool without asking. Any other pool needs the operator's yes.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Unrestricted/i)).toBeNull();
  });

  it("explains that only the chosen default pool is allowed when no explicit list is saved", async () => {
    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard project={makeProject({ defaultPoolId: "g1" })} gateway={state.gateway} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText("G1 only")).toBeTruthy();
    });
    expect(
      screen.getByText(
        "Chats and tasks in this project use this pool, unless the chat or its agent has another pool that this project allows, or you picked one for the chat yourself. Chats on Antigravity CLI use its own sign-in, but only run if their pool allows it.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "No pools ticked: agents may use only G1 without asking. Any other pool needs the operator's yes.",
      ),
    ).toBeTruthy();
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

  it("explains that chats use the first allowed pool when pools are ticked with no default pool, and names it in Inherit", async () => {
    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard project={makeProject()} gateway={state.gateway} />
      </MemoryRouter>,
    );

    const g1Checkbox = await screen.findByRole("checkbox", { name: "Allow G1" });
    expect(screen.queryByText(/No default pool is/)).toBeNull();

    fireEvent.click(g1Checkbox);
    expect(
      screen.getByText(
        "No default pool is chosen, so after you save, chats use G1, the first allowed pool. To use another, choose it as the Default pool.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "After you save, chats and tasks in this project use this pool, unless the chat or its agent has another pool that this project allows, or you picked one for the chat yourself. Chats on Antigravity CLI use its own sign-in, but only run if their pool allows it.",
      ),
    ).toBeTruthy();

    const dropdown = document.querySelector<HTMLButtonElement>("[data-project-default-pool-select]")!;
    expect(dropdown.textContent).toContain("G1");
    fireEvent.click(dropdown);
    const inheritOption = await screen.findByRole("option", { name: /Inherit/ });
    expect(inheritOption.textContent).toContain("G1");

    const g1Option = await screen.findByRole("option", { name: /^G1\b/ });
    fireEvent.click(g1Option);

    expect(screen.queryByText(/No default pool is/)).toBeNull();
  });

  it("says what a save brings while a change isn't saved, and what is so again after Cancel", async () => {
    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard project={makeProject({ defaultPoolId: "g1", allowedPools: ["g1"] })} gateway={state.gateway} />
      </MemoryRouter>,
    );
    const now = "Agents may use G1 freely. Any other pool needs the operator's yes.";
    const card = () => document.querySelector("[data-project-account-pools-card]")?.textContent ?? "";
    const defaultPool = await screen.findByRole("checkbox", { name: "Allow Default Pool" });
    expect(card()).toContain(now);
    expect(card()).not.toMatch(/after you save/i);

    fireEvent.click(defaultPool);
    expect(card()).toContain("After you save, agents may use G1, Default Pool freely.");
    expect(card()).toContain("After you save, chats and tasks in this project use this pool,");

    fireEvent.click(document.querySelector<HTMLButtonElement>("[data-project-pools-cancel]")!);
    expect(card()).toContain(now);
    expect(card()).not.toMatch(/after you save/i);
  });

  it("shows the first-allowed-pool note even when Default Pool is ticked with no default pool set", async () => {
    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard
          project={makeProject({ allowedPools: ["default"] })}
          gateway={state.gateway}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          "No default pool is set, so chats use Default Pool, the first allowed pool. To use another, choose it as the Default pool.",
        ),
      ).toBeTruthy();
    });
    expect(
      screen.getByText(
        "Chats and tasks in this project use this pool, unless the chat or its agent has another pool that this project allows, or you picked one for the chat yourself. Chats on Antigravity CLI use its own sign-in, but only run if their pool allows it.",
      ),
    ).toBeTruthy();
    const dropdown = document.querySelector<HTMLButtonElement>("[data-project-default-pool-select]")!;
    expect(dropdown.textContent).toContain("Default Pool");
  });

  it("keeps the tip when a chosen default pool is not ticked under Allowed pools", async () => {
    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard
          project={makeProject({ defaultPoolId: "g1", allowedPools: ["default"] })}
          gateway={state.gateway}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      const tip = document.querySelector("[data-project-default-outside-allowed]");
      expect(tip?.textContent).toBe(
        "Tip: G1 is chosen as the default pool but is not ticked under Allowed pools.",
      );
    });
  });

  it("names the first saved allowed pool even when listed in another order, including after unticking and reticking it", async () => {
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
                id: "alpha",
                name: "Alpha",
                isDefault: false,
                accountOrder: ["anthropic:alpha"],
                strategy: { kind: "inherit" },
                accountCount: 1,
              },
              {
                id: "beta",
                name: "Beta",
                isDefault: false,
                accountOrder: ["anthropic:beta"],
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

    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard
          project={makeProject({ allowedPools: ["beta", "alpha"] })}
          gateway={state.gateway}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          "No default pool is set, so chats use Beta, the first allowed pool. To use another, choose it as the Default pool.",
        ),
      ).toBeTruthy();
    });
    const dropdown = document.querySelector<HTMLButtonElement>("[data-project-default-pool-select]")!;
    expect(dropdown.textContent).toContain("Beta");

    // Unticking Beta changes the draft to Alpha only; reticking Beta restores the saved set so Save stays disabled and Beta stays first.
    const betaCheckbox = screen.getByRole("checkbox", { name: "Allow Beta" });
    fireEvent.click(betaCheckbox);
    expect(
      screen.getByText(
        "No default pool is chosen, so after you save, chats use Alpha, the first allowed pool. To use another, choose it as the Default pool.",
      ),
    ).toBeTruthy();
    expect(dropdown.textContent).toContain("Alpha");

    fireEvent.click(betaCheckbox);
    const saveBtn = document.querySelector<HTMLButtonElement>("[data-project-pools-save]")!;
    expect(saveBtn.disabled).toBe(true);
    expect(
      screen.getByText(
        "No default pool is set, so chats use Beta, the first allowed pool. To use another, choose it as the Default pool.",
      ),
    ).toBeTruthy();
    expect(dropdown.textContent).toContain("Beta");
  });

  it("uses the draft order when dirty: A and B saved with default X, untick/retick A and set Inherit names B", async () => {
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
                id: "alpha",
                name: "Alpha",
                isDefault: false,
                accountOrder: ["anthropic:alpha"],
                strategy: { kind: "inherit" },
                accountCount: 1,
              },
              {
                id: "beta",
                name: "Beta",
                isDefault: false,
                accountOrder: ["anthropic:beta"],
                strategy: { kind: "inherit" },
                accountCount: 1,
              },
              {
                id: "xpool",
                name: "Pool X",
                isDefault: false,
                accountOrder: ["anthropic:x"],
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

    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard
          project={makeProject({ defaultPoolId: "xpool", allowedPools: ["alpha", "beta"] })}
          gateway={state.gateway}
        />
      </MemoryRouter>,
    );

    const alphaCheckbox = await screen.findByRole("checkbox", { name: "Allow Alpha" });
    // Untick A, tick A again (draft is now ["beta", "alpha"]), then set Default pool to Inherit (dirty is now true).
    fireEvent.click(alphaCheckbox);
    fireEvent.click(alphaCheckbox);

    const dropdown = document.querySelector<HTMLButtonElement>("[data-project-default-pool-select]")!;
    fireEvent.click(dropdown);
    const inheritBeforePick = await screen.findByRole("option", { name: /Inherit/ });
    // Still dirty=false before picking Inherit, wait: clicking Inherit makes dirty=true and updates the card to Beta.
    fireEvent.click(inheritBeforePick);

    const saveBtn = document.querySelector<HTMLButtonElement>("[data-project-pools-save]")!;
    expect(saveBtn.disabled).toBe(false);
    const tip = document.querySelector("[data-project-default-outside-allowed]");
    expect(tip?.textContent).toBe(
      "No default pool is chosen, so after you save, chats use Beta, the first allowed pool. To use another, choose it as the Default pool.",
    );
    expect(dropdown.textContent).toContain("Beta");

    fireEvent.click(dropdown);
    const inheritAfterPick = await screen.findByRole("option", { name: /Inherit/ });
    expect(inheritAfterPick.textContent).toContain("Beta");

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("pools.assignProject", {
        projectId: "proj-local-one",
        defaultPoolId: null,
        allowedPools: ["beta", "alpha"],
      });
    });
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

  it("says the saved pools can't be read, and saves a new choice without another change", async () => {
    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard
          project={makeProject({ defaultPoolId: "g1", allowedPoolsUnreadable: true })}
          gateway={state.gateway}
        />
      </MemoryRouter>,
    );

    expect(await screen.findByText("The pools saved for this project can't be read")).toBeTruthy();
    expect(document.querySelector("[data-project-pools-unreadable]")?.textContent).toContain(
      "Until you choose, its chats use your connected accounts only where you picked a pool for the chat yourself. Pick a default pool or tick the pools it may use, then save. Saving with neither leaves this project without a pool of its own.",
    );
    expect(screen.queryByText("G1 only")).toBeNull();
    const saveBtn = document.querySelector<HTMLButtonElement>("[data-project-pools-save]");
    expect(saveBtn?.disabled).toBe(false);

    fireEvent.click(saveBtn!);
    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("pools.assignProject", {
        projectId: "proj-local-one",
        defaultPoolId: "g1",
        allowedPools: null,
      });
    });
  });

  it("says which pool a harness's chats use while the saved pools can't be read and none is chosen", async () => {
    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard project={makeProject({ allowedPoolsUnreadable: true })} gateway={state.gateway} />
      </MemoryRouter>,
    );
    await screen.findByText("The pools saved for this project can't be read");
    screen.getByText("After you save, chats and tasks without their own pool use their agent's pool, or else Default Pool. Chats of an agent set up on a coding harness use that harness's pool in place of Default Pool, unless they run on Arc. Chats on Antigravity CLI use its own sign-in, but only run if their pool allows it.");
  });

  it.each([
    ["are fine", { allowedPools: ["g1"] }],
    ["can't be read either", { allowedPoolsUnreadable: true as const }],
  ])("says only that the pools couldn't be read while the pool store is shut and the project's own %s", async (_name, own) => {
    state.request.mockResolvedValue({
      ok: true,
      payload: {
        defaultPoolId: "default",
        storeUnavailable: true,
        pools: [
          {
            id: "default",
            name: "Default Pool",
            isDefault: true,
            accountOrder: [],
            strategy: { kind: "inherit" },
            accountCount: 0,
          },
        ],
      },
    });

    render(
      <MemoryRouter>
        <ProjectAccountPoolsCard
          project={makeProject({ defaultPoolId: "g1", ...own })}
          gateway={state.gateway}
        />
      </MemoryRouter>,
    );

    expect((await screen.findByRole("alert")).textContent).toContain("couldn’t be read");
    expect(screen.queryByText(/was deleted/i)).toBeNull();
    expect(document.querySelector("[data-project-default-pool-select]")).toBeNull();
    expect(document.querySelector("[data-project-pools-save]")).toBeNull();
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
