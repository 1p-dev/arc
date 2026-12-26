/** @vitest-environment jsdom */

/** A project's Account pools card while a pool set for the project isn't on this Arc, or the pools were lost. */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectAccountPoolsCard } from "@/components/projects/ProjectAccountPoolsCard";
import type { Project } from "@/monitors/projects";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    list: {} as Record<string, unknown>,
  };
});

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/monitors/instances", () => ({ projectsMonitor: { refresh: vi.fn(async () => undefined) } }));

const pool = (id: string, name: string) => ({
  id,
  name,
  isDefault: id === "default",
  accountOrder: [`anthropic:${id}`],
  strategy: { kind: "inherit" },
  accountCount: 1,
});

const PAUSED = "Any chat that uses it is paused until it has another pool. Change this project's settings below, then save.";

function renderCard(pools: Pick<Project, "defaultPoolId" | "allowedPools" | "allowedPoolsUnreadable">) {
  const project: Project = {
    id: "p-shop",
    name: "Corner Shop",
    description: null,
    avatar: { kind: "default" },
    defaultWorkspaceId: null,
    parentId: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0, team: 0 },
    ...pools,
  };
  return render(
    <MemoryRouter>
      <ProjectAccountPoolsCard project={project} gateway={state.gateway} />
    </MemoryRouter>,
  );
}

const box = (name: string) => screen.findByRole("checkbox", { name: `Allow ${name}` });
const saveButton = () => document.querySelector<HTMLButtonElement>("[data-project-pools-save]")!;
const besideSave = () => document.querySelector("[data-project-pools-save-note]")?.textContent ?? null;
const defaultField = () => document.querySelector<HTMLButtonElement>("[data-project-default-pool-select]")!;
const notice = () => document.querySelector("[data-project-pools-missing]")?.textContent ?? null;
const saves = () => state.request.mock.calls.filter(([method]) => method === "pools.assignProject").map(([, sent]) => sent);

async function chooseDefault(name: RegExp) {
  fireEvent.click(defaultField());
  fireEvent.click(await screen.findByRole("option", { name }));
}

describe("a project whose pools aren't all on this Arc", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.list = { defaultPoolId: "default", pools: [pool("default", "Default Pool"), pool("market", "Market Pool")] };
    state.request.mockImplementation(async (method: string) =>
      method === "pools.list" ? { ok: true, payload: state.list } : { ok: true, payload: { ok: true } },
    );
  });
  afterEach(cleanup);

  it("lets a missing allowed pool be unticked, says who pays then, and saves without it", async () => {
    renderCard({ allowedPools: ["work-pool", "market"] });
    const missing = await box("work-pool");
    expect(missing).toHaveAttribute("data-state", "checked");
    expect(missing.closest("label")?.textContent).toContain("Not on this Arc");
    expect(notice()).toBe(`A pool set for this project isn't on this Arc${PAUSED}`);
    screen.getByText("Agents may use Market Pool freely. Any other pool needs the operator's yes.");
    screen.getByText("No default pool is chosen, and the first ticked pool, work-pool, isn't on this Arc.");
    expect(besideSave()).toBe("To save, untick work-pool.");

    // Another change doesn't open Save while the runtime would refuse the list.
    fireEvent.click(await box("Default Pool"));
    expect(saveButton().disabled).toBe(true);
    fireEvent.click(await box("Default Pool"));

    fireEvent.click(missing);
    expect(besideSave()).toBe("After you save, chats that follow this project's pool use Market Pool.");
    screen.getByText("After you save, agents may use Market Pool freely. Any other pool needs the operator's yes.");
    fireEvent.click(saveButton());
    await waitFor(() =>
      expect(saves()).toEqual([{ projectId: "p-shop", defaultPoolId: null, allowedPools: ["market"] }]),
    );
  });

  it("asks for another default pool when that one is missing", async () => {
    renderCard({ defaultPoolId: "work-pool" });
    await box("Market Pool");
    expect(defaultField().textContent).toContain("work-pool (not on this Arc)");
    expect(notice()).toContain("A pool set for this project isn't on this Arc");
    screen.getByText(
      "No pools ticked, and the default pool, work-pool, isn't on this Arc.",
    );
    expect(besideSave()).toBe("To save, choose another default pool.");

    fireEvent.click(defaultField());
    expect(document.querySelector("[data-pool-dangling]")?.textContent).toBe(
      "The pool set here (work-pool) isn't on this Arc, so nothing runs on it. Choose another pool to carry on.",
    );
    fireEvent.click(await screen.findByRole("option", { name: /^Market Pool/ }));
    expect(besideSave()).toBe("After you save, chats that follow this project's pool use Market Pool.");
    fireEvent.click(saveButton());
    await waitFor(() =>
      expect(saves()).toEqual([{ projectId: "p-shop", defaultPoolId: "market", allowedPools: null }]),
    );
  });

  it("asks for both when one missing pool is the default and allowed, and counts it once", async () => {
    renderCard({ defaultPoolId: "work-pool", allowedPools: ["work-pool", "market"] });
    fireEvent.click(await box("Default Pool"));
    expect(notice()).toContain("A pool set for this project isn't on this Arc");
    expect(besideSave()).toBe("To save, choose another default pool, then untick work-pool.");
    await chooseDefault(/^Market Pool/);
    expect(besideSave()).toBe("To save, untick work-pool.");
    expect(saveButton().disabled).toBe(true);
    fireEvent.click(await box("work-pool"));
    expect(saveButton().disabled).toBe(false);
  });

  it("says who pays also when the project's own pool stays the same, since chats paused on the missing one move to it", async () => {
    renderCard({ defaultPoolId: "market", allowedPools: ["market", "work-pool"] });
    fireEvent.click(await box("work-pool"));
    expect(besideSave()).toBe("After you save, chats that follow this project's pool use Market Pool.");
    expect(saveButton().disabled).toBe(false);
  });

  it("promises nothing for a missing default pool when another pool is ticked", async () => {
    renderCard({ defaultPoolId: "work-pool" });
    fireEvent.click(await box("Market Pool"));
    screen.getByText("Nothing can run on this pool, because it isn't on this Arc.");
    expect(besideSave()).toBe("To save, choose another default pool.");
    expect(saveButton().disabled).toBe(true);
  });

  it("names every missing pool that is still ticked", async () => {
    renderCard({ allowedPools: ["work-pool", "studio-pool", "market"] });
    const first = await box("work-pool");
    expect(notice()).toBe(
      "Some pools set for this project aren't on this ArcAny chat that uses one of them is paused until it has another pool. Change this project's settings below, then save.",
    );
    expect(besideSave()).toBe("To save, untick work-pool and studio-pool.");
    fireEvent.click(first);
    expect(besideSave()).toBe("To save, untick studio-pool.");
  });

  it("says what pays when the last pool is unticked and none is chosen", async () => {
    renderCard({ allowedPools: ["work-pool"] });
    const missing = await box("work-pool");
    screen.getByText("No ticked pool is on this Arc.");
    fireEvent.click(missing);
    expect(besideSave()).toBe("After you save, this project has no pool of its own.");
    screen.getByText(
      "After you save, chats and tasks without their own pool use their agent's pool, or else Default Pool. Chats of an agent set up on a coding harness use that harness's pool in place of Default Pool, unless they run on Arc. Chats on Antigravity CLI use its own sign-in, but only run if their pool allows it.",
    );
    screen.getByText(
      "No pools ticked: after you save, agents may use Default Pool without asking. Any other pool needs the operator's yes.",
    );
    fireEvent.click(saveButton());
    await waitFor(() =>
      expect(saves()).toEqual([{ projectId: "p-shop", defaultPoolId: null, allowedPools: null }]),
    );
  });

  it("doesn't speak of saving where nothing was changed", async () => {
    renderCard({});
    await box("Market Pool");
    screen.getByText("No pools ticked: agents may use Default Pool without asking. Any other pool needs the operator's yes.");
    expect(document.querySelector("[data-project-account-pools-card]")?.textContent).not.toMatch(/after you save/i);
  });

  it("holds Save for a missing default pool also when the project's own list can't be read", async () => {
    renderCard({ defaultPoolId: "work-pool", allowedPoolsUnreadable: true });
    await screen.findByText("The pools saved for this project can't be read");
    expect(notice()).toBeNull();
    expect(saveButton().disabled).toBe(true);
    expect(besideSave()).toBe("To save, choose another default pool.");
    screen.getByText("Nothing can run on this pool, because it isn't on this Arc.");
    screen.getByText("Tick the pools agents here may use without asking.");
    await chooseDefault(/^Market Pool/);
    expect(saveButton().disabled).toBe(false);
  });

  it("offers no form and no Save while this Arc's pools are lost, and leads to Accounts & Pools", async () => {
    state.list = { defaultPoolId: "default", pools: [pool("default", "Default Pool")], poolsLost: true };
    renderCard({ defaultPoolId: "market", allowedPools: ["market"] });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "This Arc’s account pools were lost. Set them up again in Accounts & Pools, then choose this project’s pools here.",
    );
    expect(alert.querySelector("a")).toHaveAttribute("href", "/admin/accounts");
    expect(document.querySelector("[data-project-allowed-pools-list]")).toBeNull();
    expect(document.querySelector("[data-project-pools-save]")).toBeNull();
    expect(screen.queryByText(/on this Arc$/)).toBeNull();
  });

  it("says nothing of missing pools while all of them are here", async () => {
    renderCard({ defaultPoolId: "market", allowedPools: ["market"] });
    fireEvent.click(await box("Default Pool"));
    expect(notice()).toBeNull();
    expect(besideSave()).toBeNull();
    expect(saveButton().disabled).toBe(false);
  });
});
