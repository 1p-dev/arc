/** @vitest-environment jsdom */

import fs from "node:fs";
import path from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopySpaceAction } from "@/components/memory-providers/copy/CopySpaceAction";
import { MIGRATE_MEMORY_SPACE_SKILL, migrateMemorySpacePrompt } from "@/hooks/useMigrateMemorySpace";

/**
 * Copy to <provider> in an instance Memory Space's header (memory-space-providers, sections 07 and 09). Moving a space
 * is agent driven (Frank, 17 Nov 2026): the button opens a chat with main, in the project the page shows, that has
 * already asked to copy this space there, with the memory-migration skill pinned. It is named for the provider the
 * runtime says takes a copy, opens the chat even before an account is added (main offers to add one), and is not
 * shown when nothing takes a copy. The page sends no copy call of its own.
 */

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  assignInitial: vi.fn(),
  project: { enabled: true, ready: true, allProjects: false, scopeProjectId: "p-garden" as string | undefined, projects: [], setSelectedProjectId: vi.fn() },
}));

vi.mock("@/gateway/hooks", () => {
  const gateway = { request: mocks.request, on: () => () => {}, onStatus: () => () => {} };
  return { useGateway: () => gateway, useGatewayStatus: () => ({ status: "connected" }) };
});
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => mocks.project }));
vi.mock("@/monitors/projects", () => ({
  DEFAULT_PROJECT_ID: "default",
  assignInitialSessionProject: (...args: unknown[]) => mocks.assignInitial(...args),
}));

const TAKES = { serves: ["notes"], hitOpens: "file-lines", dateFilter: false, sleep: "provider", sharesWith: [], copiesOut: false, copiesIn: true, meters: [] };
const GIVES = { ...TAKES, copiesOut: true, copiesIn: false };
const OWN = { id: "own", provider: "fold-community", providerName: "Fold Community", name: "Fold Community on this instance", own: true, declares: GIVES };
const FOLD = { id: "acct-1", provider: "fold-cloud", providerName: "Fold", name: "Fold", own: false, runs: "outside", bills: "pay_per_use", declares: TAKES };
const CHOICE = { id: "fold-cloud", name: "Fold", declares: TAKES };

let answer: { accounts: unknown[]; providers: unknown[]; memories: unknown[] };

beforeEach(() => {
  answer = { accounts: [OWN, FOLD], providers: [CHOICE], memories: [] };
  mocks.project.scopeProjectId = "p-garden";
  mocks.assignInitial.mockReset().mockResolvedValue(undefined);
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string) =>
    method === "memory_accounts.list" ? { ok: true, payload: answer } : { ok: false, error: { message: `unexpected ${method}` } },
  );
});
afterEach(() => cleanup());

/** Where the router ends up, with the state the chat was given. */
function Where() {
  const location = useLocation();
  return <output data-testid="where">{JSON.stringify({ path: location.pathname, state: location.state })}</output>;
}

function renderAction(name = "Recipes") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/manage/memories/recipes"]}>
        <Routes>
          <Route path="/manage/memories/:slug" element={<CopySpaceAction slug="recipes" name={name} />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const landed = () =>
  JSON.parse(screen.getByTestId("where").textContent ?? "{}") as { path: string; state: { kickoff: { text: string; skills: string[] } } };

describe("Copy to a provider, in a Memory Space's header", () => {
  it("opens a chat with main that asks to copy this space there, with the memory-migration skill pinned", async () => {
    renderAction();
    fireEvent.click(await screen.findByRole("button", { name: "Copy to Fold" }));
    await waitFor(() => expect(screen.getByTestId("where")).toBeInTheDocument());
    expect(landed().path).toMatch(/^\/chat\/agent\/main\/aa\/[0-9a-f-]{36}$/);
    expect(landed().state.kickoff).toEqual({
      text: "I'd like to copy the Memory Space “Recipes” (recipes) to Fold.",
      skills: [MIGRATE_MEMORY_SPACE_SKILL],
    });
    // The page asks nothing of the copy itself: main plans it and raises the card.
    expect(mocks.request.mock.calls.some(([method]) => String(method).startsWith("memory_accounts.copy_"))).toBe(false);
  });

  it("puts that chat in the project the page shows", async () => {
    renderAction();
    fireEvent.click(await screen.findByRole("button", { name: "Copy to Fold" }));
    await waitFor(() => expect(screen.getByTestId("where")).toBeInTheDocument());
    expect(mocks.assignInitial).toHaveBeenCalledTimes(1);
    expect(mocks.assignInitial.mock.calls[0]?.[2]).toBe("p-garden");
  });

  it("opens the chat before any account takes a copy, when the runtime offers a provider that does", async () => {
    answer = { accounts: [OWN], providers: [CHOICE], memories: [] };
    renderAction();
    fireEvent.click(await screen.findByRole("button", { name: "Copy to Fold" }));
    await waitFor(() => expect(screen.getByTestId("where")).toBeInTheDocument());
    expect(landed().state.kickoff.skills).toEqual([MIGRATE_MEMORY_SPACE_SKILL]);
  });

  it("is not shown when nothing takes a copy", async () => {
    answer = { accounts: [OWN], providers: [{ ...CHOICE, declares: GIVES }], memories: [] };
    renderAction();
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("memory_accounts.list", {}));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.querySelector("[data-copy-action]")).toBeNull();
  });

  it("names a space whose name is its slug once", () => {
    expect(migrateMemorySpacePrompt({ slug: "recipes", name: "recipes" }, "Fold")).toBe("I'd like to copy the Memory Space “recipes” to Fold.");
  });

  it("pins a skill the runtime ships", () => {
    const skill = path.resolve(__dirname, "../../../runtime/assets/skill-data", MIGRATE_MEMORY_SPACE_SKILL, "SKILL.md");
    expect(fs.readFileSync(skill, "utf8")).toMatch(new RegExp(`^---\\nname: ${MIGRATE_MEMORY_SPACE_SKILL}\\n`));
  });
});
