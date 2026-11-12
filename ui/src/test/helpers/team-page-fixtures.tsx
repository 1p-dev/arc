/* eslint-disable react-refresh/only-export-components -- a test helper, never hot-reloaded */
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cloneElement, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

import { TooltipProvider } from "@/components/ui/tooltip";
import type { Team, TeamMember } from "@/gateway/teamsApi";

/** The fixtures the team page tests share; each test file keeps its own mocks. */
export function member(agentId: string, fields: Partial<TeamMember> = {}): TeamMember {
  return { agentId, role: "worker", title: "", summary: "", description: "", reportsTo: null, position: 0, ...fields };
}

/** Research: a lead in the project, a helper outside it, and a member whose agent is gone. */
export function makeTeam(withProjectFacts = true): Team {
  const fact = (inProject: boolean) => (withProjectFacts ? { inProject } : {});
  return {
    id: "t1",
    name: "Research",
    summary: "Finds things out",
    description: "",
    createdAt: "",
    updatedAt: "",
    members: [
      member("lead", { role: "manager", title: "Head of research", position: 0, ...fact(true) }),
      member("helper", { title: "Fact checker", summary: "Checks each claim", reportsTo: "lead", position: 1, ...fact(false) }),
      member("gone", { role: "specialist", reportsTo: "lead", position: 2, ...fact(true) }),
    ],
    projectIds: ["project-a"],
  };
}

/** The agents the roster answers: three in the team or free, and three that may never join. */
export const ROSTER_AGENTS = [
  { id: "lead", name: "Lead Agent", isDefault: false, sessions: { count: 0 } },
  { id: "helper", name: "Helper Agent", isDefault: false, sessions: { count: 0 } },
  { id: "beta", name: "Beta Agent", isDefault: false, sessions: { count: 0 } },
  { id: "public-bot", name: "Public Bot", isDefault: false, sandbox: true, sessions: { count: 0 } },
  { id: "engram", name: "Engram", isDefault: false, sessions: { count: 0 } },
  { id: "passthrough", name: "Passthrough", isDefault: false, sessions: { count: 0 } },
];

function Where() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

/**
 * The page under its routes, with a fresh query cache. `rerenderPage` renders
 * it again with a new element, so the page reads its mocked hooks afresh (the
 * same element would let React skip it).
 */
export function renderTeamRoutes(path: string, page: ReactElement, list: ReactElement = <p>Teams list</p>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
  const tree = () => (
    <QueryClientProvider client={client}>
      <TooltipProvider delayDuration={0}>
        <MemoryRouter initialEntries={[path]}>
          <Where />
          <Routes>
            <Route path="/manage/teams" element={list} />
            <Route path="/manage/teams/:teamId" element={cloneElement(page)} />
            <Route path="/manage/teams/:teamId/:tab" element={cloneElement(page)} />
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>
  );
  const result = render(tree());
  return { ...result, rerenderPage: () => result.rerender(tree()) };
}

/** The projects the selector knows, by name. */
export const PROJECTS = [
  { id: "project-a", name: "Alpha Project" },
  { id: "project-b", name: "Beta Project" },
];

/** A member's row on the team's page. */
export function rowOf(agentId: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`[data-team-member-row="${agentId}"]`);
  if (!row) throw new Error(`no row for ${agentId}`);
  return row;
}

/** The control on a member's row that opens its sheet. */
export function openerOf(agentId: string): HTMLElement {
  const opener = rowOf(agentId).querySelector<HTMLElement>("[data-member-open]");
  if (!opener) throw new Error(`no open control for ${agentId}`);
  return opener;
}

/** A member in the chart. */
export function nodeOf(agentId: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(`[data-team-chart-node="${agentId}"]`);
  if (!node) throw new Error(`no chart node for ${agentId}`);
  return node;
}

/** The agent picker's popover that is open. */
export function openPicker(): HTMLElement {
  const search = document.querySelector<HTMLElement>('input[aria-label="Search agents"]');
  const picker = search?.closest<HTMLElement>('[role="dialog"]');
  if (!picker) throw new Error("no agent picker open");
  return picker;
}
