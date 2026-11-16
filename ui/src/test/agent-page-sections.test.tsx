/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The agent page's sections (operator, 2026-11-11): each section with a list
 * has the one section header the Projects tab set (an h2, a short count, one
 * line of explanation), the shell's shared search and the segmented filter,
 * and no section sits in a card inside another container. Memory and Import
 * have their own files; this one holds Skills > Select, the Models editor's
 * header slot, Strengths, and what AgentDetail draws around Workspace, Models
 * and Dangerous.
 */

const skills = vi.hoisted(() => ({
  config: { forceLoaded: ["writing"], hinted: ["research"] },
  list: [
    { name: "writing", description: "Write well", emoji: "✍️" },
    { name: "research", description: "Look things up" },
    { name: "weather", description: "Forecasts" },
    { name: "web-browse", description: "Read web pages" },
  ],
}));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  getSkillDefaults: vi.fn(async () => skills.config),
  saveSkillsConfig: vi.fn(async () => true),
  useScopedAgentSkillList: () => ({ skills: skills.list, failed: false, unresolved: [] }),
  useSkillList: () => [],
}));
vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { GatewayContext } from "@/gateway/store";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { SectionHeader } from "@/components/SectionHeader";
import { SkillsTab } from "@/pages/AgentDetail";
import { AgentStrengthsEditor } from "@/pages/agents/AgentStrengthsEditor";

afterEach(cleanup);

const gateway = { status: "connected", request: vi.fn(async () => ({ ok: true, payload: {} })) };

function noSurfaceAround(node: HTMLElement) {
  for (let current: HTMLElement | null = node; current; current = current.parentElement) {
    expect(current.className).not.toMatch(/shadow-surface|bg-card/);
  }
}

describe("the shared section header", () => {
  it("is an h2 with its count beside it and one line under it, on no surface of its own", () => {
    render(<SectionHeader headingId="h" title="Skills" count="3 skills" description="One line." actions={<button type="button">Reset</button>} />);
    const heading = screen.getByRole("heading", { level: 2, name: "Skills" });
    expect(heading).toHaveClass("text-xl", "font-semibold");
    const header = heading.closest("header")!;
    expect(header.querySelector("[data-section-count]")).toHaveTextContent("3 skills");
    expect(header).toHaveTextContent("One line.");
    expect(within(header).getByRole("button", { name: "Reset" })).toBeInTheDocument();
    expect(header.className).not.toMatch(/bg-|border|shadow|sticky/);
  });
});

describe("Skills > Select", () => {
  function renderSelect() {
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={gateway as never}>
          <SkillsTab agentId="writer" projectScopeReady subTab="select" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
  }

  it("has the section header with the count, the shared search and the tiers as the segmented control", async () => {
    renderSelect();
    const section = screen.getByTestId("agent-skills-select");
    const header = within(section).getByRole("heading", { level: 2, name: "Skills" }).closest("header")!;
    await waitFor(() => expect(header.querySelector("[data-section-count]")).toHaveTextContent("2 of 4 in its prompt"));
    expect(header).toHaveTextContent("Force-loaded skills are written into every prompt");
    expect(within(header).getByRole("button", { name: "Reset to role defaults" })).toHaveClass("h-8", "text-xs");

    const toolbar = screen.getByTestId("agent-skills-toolbar");
    const search = within(toolbar).getByRole("searchbox", { name: "Search skills" });
    expect(search.closest("[data-shell-search-field]")).not.toBeNull();
    const tiers = within(toolbar).getByRole("group", { name: "Show skills" });
    expect(within(tiers).getByRole("radio", { name: "Force-loaded 1" })).toBeInTheDocument();

    fireEvent.change(search, { target: { value: "weather" } });
    expect(within(toolbar).getByText("1 result")).toBeInTheDocument();
    expect(within(screen.getByTestId("agent-skills-list")).getByText("weather")).toBeInTheDocument();
  });

  it("puts the skills on one surface, with no card around the section", async () => {
    renderSelect();
    const list = await screen.findByTestId("agent-skills-list");
    expect(list).toHaveClass("bg-card", "shadow-surface", "divide-y");
    expect(list.parentElement?.closest(".bg-card, .shadow-surface")).toBeNull();
    noSurfaceAround(screen.getByTestId("agent-skills-select"));
  });
});

describe("Settings > Models", () => {
  it("gives the page section's header the Add model button, and no title row of its own", () => {
    const header = vi.fn(({ addModel }: { addModel: ReactNode }) => (
      <SectionHeader title="Models" count="1 model" description="One line." actions={addModel} />
    ));
    render(
      <ModelRoutingEditor
        modelList={["openai/gpt-5"]}
        onChange={() => {}}
        connectedModels={[]}
        connectedProviders={[]}
        showActions
        isDirty
        header={header}
      />,
    );
    const pageHeader = screen.getByRole("heading", { level: 2, name: "Models" }).closest("header")!;
    expect(within(pageHeader).getByRole("button", { name: "Add model" })).toHaveClass("h-8", "text-xs");
    expect(screen.queryByRole("heading", { name: "Model Routing" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Add model" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Apply" })).toHaveClass("h-8", "text-xs");
    expect(screen.getByRole("button", { name: "Discard" })).toHaveClass("h-8", "text-xs");
  });
});

describe("Info > Strengths", () => {
  it("has the section header over its form, with no card", () => {
    render(
      <GatewayContext.Provider value={gateway as never}>
        <AgentStrengthsEditor agentId="writer" agentProfile={{ strengths: "Writing" } as never} />
      </GatewayContext.Provider>,
    );
    const section = screen.getByTestId("agent-strengths");
    const header = within(section).getByRole("heading", { level: 2, name: "Strengths" }).closest("header")!;
    expect(header).toHaveTextContent("The coordinator reads this");
    expect(within(section).getByRole("textbox", { name: "Agent strengths" })).toBeInTheDocument();
    noSurfaceAround(section);
  });
});

describe("what the agent page draws around its sections", () => {
  const page = readFileSync("src/pages/AgentDetail.tsx", "utf8");

  it("wraps no section in a card of its own", () => {
    // The old wrappers: Models' and Memory's padded cards, Workspace's card
    // around the explorer's own box, and the Make main agent card.
    expect(page).not.toMatch(/bg-card shadow-surface rounded-xl p-5/);
    expect(page).not.toMatch(/rounded-xl bg-card p-5 shadow-surface/);
    expect(page).not.toMatch(/<div className="rounded-xl bg-card shadow-surface">\s*<WorkspaceExplorer/);
  });

  it("heads Workspace, Models and Dangerous with the shared section header", () => {
    for (const id of ["agent-workspace-heading", "agent-models-heading", "agent-dangerous-heading"]) {
      expect(page).toContain(`headingId="${id}"`);
    }
  });

  it("chooses the agent to copy a prompt from with the shared picker, not a plain select", () => {
    const prompt = readFileSync("src/components/PromptTab.tsx", "utf8");
    expect(prompt).toContain("<AgentPicker");
    expect(prompt).not.toMatch(/<select\b/);
    expect(prompt).toContain('headingId="agent-prompt-heading"');
  });
});
