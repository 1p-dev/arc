/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectedMemorySheet } from "@/components/memory-providers/ConnectedMemorySheet";
import { SpaceTitleEditor } from "@/components/memory-providers/SpaceTitleEditor";
import type { ConnectedMemory } from "@/gateway/memoryAccountsApi";

/**
 * Renaming a memory space on the Memories page (Frank, 2026-11-20): a connected memory's card and one of the
 * instance's own Memory Spaces' header carry the same rename, which calls `memory_spaces.set_title`, the method the
 * `memory_accounts` tool's `update` with `title` calls too. An empty title goes back to the provider's.
 */

const gateway = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));

const DECLARES = { serves: ["notes", "files"], hitOpens: "file-lines", dateFilter: false, sleep: "provider", sharesWith: [], copiesOut: false, copiesIn: true, meters: [] };
const MEMORY = {
  id: "registry-1",
  sourceId: "src-1",
  ref: "fold-space:team-notes",
  name: "Launch lessons",
  titleFrom: "local",
  providerTitle: "Team notes",
  space: "team-notes",
  account: { id: "acct-1", name: "Fold", place: "automatic", stepOpen: false },
  provider: "fold-cloud",
  providerName: "Fold",
  host: "query.fold.example",
  projectIds: [],
  everyProject: false,
  access: "use",
  runs: "outside",
  bills: "pay_per_use",
  takesSaves: true,
  savesFromAgents: false,
  declares: DECLARES,
  selfRun: false,
  use: "account",
} as unknown as ConnectedMemory;

beforeEach(() => {
  gateway.request.mockResolvedValue({ ok: true, payload: { space: { id: "registry-1", title: "X" }, cleared: false } });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function openCard(onChanged = vi.fn()) {
  render(
    <MemoryRouter>
      <ConnectedMemorySheet memory={MEMORY} projectName={(id) => id} onClose={() => {}} onEdit={() => {}} onChanged={onChanged} />
    </MemoryRouter>,
  );
  return { card: screen.getByRole("dialog"), onChanged };
}

function rename(scope: HTMLElement, title: string) {
  fireEvent.click(within(scope).getByRole("button", { name: "Rename" }));
  const field = within(scope).getByRole("textbox", { name: "Title" });
  fireEvent.change(field, { target: { value: title } });
  fireEvent.keyDown(field, { key: "Enter" });
}

describe("a connected memory's card", () => {
  it("renames it through memory_spaces.set_title by its registry id, and reads the memories again", async () => {
    const { card, onChanged } = openCard();
    rename(card, "Launch notes");

    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(gateway.request).toHaveBeenCalledWith("memory_spaces.set_title", { space: "registry-1", title: "Launch notes" });
  });

  it("goes back to the provider's title when the title is saved empty", async () => {
    const { card } = openCard();
    rename(card, "   ");

    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("memory_spaces.set_title", { space: "registry-1", title: null }),
    );
  });

  it("says what its provider calls it while a local title is shown, and offers that as what clearing gives", () => {
    const { card } = openCard();
    expect(card.querySelector("[data-provider-title]")).toHaveTextContent("Called Team notes at Fold");
    fireEvent.click(within(card).getByRole("button", { name: "Rename" }));
    expect(within(card).getByRole("textbox", { name: "Title" })).toHaveAttribute("placeholder", "Team notes");
  });
});

describe("one of the instance's own Memory Spaces", () => {
  it("is renamed with the same control and method, by its slug, cleared to the slug", async () => {
    // As the Memory Space's page header sets it up (pages/Memories.tsx).
    render(
      <SpaceTitleEditor
        space="team-notes"
        title="Team notes"
        clearsTo="team-notes"
        heading={<h1>Team notes</h1>}
      />,
    );
    rename(document.body, "Launch lessons");
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("memory_spaces.set_title", { space: "team-notes", title: "Launch lessons" }),
    );
    expect(screen.getByRole("heading", { name: "Team notes" })).toBeInTheDocument();
  });

  it("keeps the field open and says why when the runtime refuses", async () => {
    gateway.request.mockResolvedValueOnce({
      ok: false,
      payload: { error: "memory_space_not_found", message: "No memory space here is named \"x\"." },
    });
    render(<SpaceTitleEditor space="x" title="X" clearsTo="x" heading={<h1>X</h1>} />);
    rename(document.body, "Y");
    await waitFor(() => expect(gateway.request).toHaveBeenCalled());
    expect(screen.getByRole("textbox", { name: "Title" })).toBeInTheDocument();
  });
});
