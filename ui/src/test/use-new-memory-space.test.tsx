/** @vitest-environment jsdom */
import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Memories page's New (Frank, 17 Nov 2026: "does nothing, just returns to homepage"): it opens a chat with main,
 * in the project the page shows, that has already sent "I'd like to create a new Memory Space." and has the
 * `memory-system` skill pinned, so main answers with the skill's first question. It never goes to the home route, and
 * a chat that cannot be put in its project says so on the page instead of opening one in the wrong place.
 */

const mocks = vi.hoisted(() => ({
  project: { enabled: true, ready: true, allProjects: false, scopeProjectId: "p-garden" as string | undefined, setSelectedProjectId: vi.fn() },
  assignInitial: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request: vi.fn() }) }));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => mocks.project }));
vi.mock("@/monitors/projects", () => ({
  DEFAULT_PROJECT_ID: "default",
  assignInitialSessionProject: (...args: unknown[]) => mocks.assignInitial(...args),
}));
vi.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => mocks.toastError(...args) } }));

import {
  NEW_MEMORY_SPACE_PROMPT,
  NEW_MEMORY_SPACE_SKILL,
  useNewMemorySpace,
} from "@/hooks/useNewMemorySpace";

function NewButton() {
  const { start, busy } = useNewMemorySpace();
  return <button type="button" disabled={busy} onClick={() => void start()}>New</button>;
}

/** Where the router ends up, with the state the destination was given. */
function Where() {
  const location = useLocation();
  return <output data-testid="where">{JSON.stringify({ path: location.pathname, state: location.state })}</output>;
}

function renderPage() {
  render(
    <MemoryRouter initialEntries={["/manage/memories"]}>
      <Routes>
        <Route path="/manage/memories" element={<NewButton />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

const landed = () => JSON.parse(screen.getByTestId("where").textContent ?? "{}") as { path: string; state: { kickoff: { text: string; skills: string[] } } };

beforeEach(() => {
  mocks.project.enabled = true;
  mocks.project.ready = true;
  mocks.project.allProjects = false;
  mocks.project.scopeProjectId = "p-garden";
  mocks.project.setSelectedProjectId.mockReset();
  mocks.assignInitial.mockReset().mockResolvedValue(undefined);
  mocks.toastError.mockReset();
});

afterEach(() => cleanup());

describe("New on the Memories page", () => {
  it("opens a fresh chat with main that sends the request and pins the memory-system skill, not the home route", async () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "New" }));

    await waitFor(() => expect(screen.getByTestId("where")).toBeInTheDocument());
    const { path: arrivedAt, state } = landed();
    expect(arrivedAt).toMatch(/^\/chat\/agent\/main\/aa\/[0-9a-f-]{36}$/);
    expect(state.kickoff).toEqual({ text: NEW_MEMORY_SPACE_PROMPT, skills: [NEW_MEMORY_SPACE_SKILL] });
  });

  it("puts that chat in the project the page shows before it opens", async () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "New" }));

    await waitFor(() => expect(screen.getByTestId("where")).toBeInTheDocument());
    expect(mocks.assignInitial).toHaveBeenCalledTimes(1);
    expect(mocks.assignInitial.mock.calls[0][1]).toBe(landed().path.slice("/chat/".length).replaceAll("/", ":"));
    expect(mocks.assignInitial.mock.calls[0][2]).toBe("p-garden");
  });

  it("leaves the chat out of any project under All projects, and when projects are off", async () => {
    // Each case sets the whole scope, so a guard left out of the hook shows: projects off still carries a project id here.
    const cases = [
      { enabled: true, allProjects: true, scopeProjectId: undefined },
      { enabled: false, allProjects: false, scopeProjectId: "p-garden" },
    ];
    for (const scope of cases) {
      Object.assign(mocks.project, scope);
      mocks.assignInitial.mockClear();
      renderPage();
      fireEvent.click(screen.getByRole("button", { name: "New" }));
      await waitFor(() => expect(screen.getByTestId("where")).toBeInTheDocument());
      expect(mocks.assignInitial, JSON.stringify(scope)).not.toHaveBeenCalled();
      expect(landed().state.kickoff.skills).toEqual([NEW_MEMORY_SPACE_SKILL]);
      cleanup();
    }
  });

  it("waits until the project scope is known, so the chat is not started outside the project the operator chose", () => {
    mocks.project.ready = false;
    renderPage();
    expect(screen.getByRole("button", { name: "New" })).toBeDisabled();
  });

  it("starts one chat for a double press: the button is off while the first is being put in its project", async () => {
    let assigned!: () => void;
    mocks.assignInitial.mockReturnValue(new Promise<void>((resolve) => { assigned = resolve; }));
    renderPage();
    const button = screen.getByRole("button", { name: "New" });
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    fireEvent.click(button);
    expect(mocks.assignInitial).toHaveBeenCalledTimes(1);

    await act(async () => assigned());
    await waitFor(() => expect(screen.getByTestId("where")).toBeInTheDocument());
    expect(mocks.assignInitial).toHaveBeenCalledTimes(1);
  });

  it("says so and stays on the page when the chat cannot be put in its project", async () => {
    mocks.assignInitial.mockRejectedValue(new Error("project_archived"));
    renderPage();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New" }));
    });

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("project_archived"));
    expect(screen.queryByTestId("where")).toBeNull();
    // The press can be made again once the first has failed.
    expect(screen.getByRole("button", { name: "New" })).toBeEnabled();
  });

  it("pins a skill the runtime ships", () => {
    const skill = path.resolve(
      __dirname,
      "../../../runtime/assets/skills",
      NEW_MEMORY_SPACE_SKILL,
      "SKILL.md",
    );
    expect(fs.readFileSync(skill, "utf8")).toMatch(new RegExp(`^---\\nname: ${NEW_MEMORY_SPACE_SKILL}\\n`));
  });
});
