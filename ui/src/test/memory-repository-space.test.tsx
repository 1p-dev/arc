/** @vitest-environment jsdom */

import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectedMemoryCard } from "@/components/memory-providers/ConnectedMemoryCard";
import { ConnectedMemorySheet } from "@/components/memory-providers/ConnectedMemorySheet";
import { AccessChoices, SpaceDescription } from "@/components/memory-providers/space-choice";
import type { AccountSpace, ConnectedMemory } from "@/gateway/memoryAccountsApi";
import { spaceSaveFacts } from "@/lib/memory-providers";
import { ALL, kindOptions, spaceEntries } from "@/lib/memory-spaces-list";

/**
 * A repository space on the Memories page (Frank, 2026-11-20, rulings for repository spaces): a Fold Community
 * project that indexes a git repository wears the label "Repository" in the one list, its card and entry show the
 * repository and branch, and connecting it offers Use and update where a plain project on the same account does not,
 * since its writers save by pushing to the repository.
 */

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request: vi.fn() }) }));

const DECLARES = { serves: ["notes", "files"], hitOpens: "file-lines", dateFilter: false, sleep: "instance", sharesWith: [], copiesOut: true, copiesIn: false, meters: [] };
const REPOSITORY = { owner: "example-org", repo: "arc", branch: "main" };
const ARC: ConnectedMemory = {
  id: "registry-1",
  kind: "repository",
  repository: REPOSITORY,
  sourceId: "src-1",
  ref: "fold:arc",
  name: "Arc",
  space: "5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f",
  account: { id: "acct-1", name: "Our Fold", place: "automatic", stepOpen: false },
  provider: "fold-community",
  providerName: "Fold Community",
  host: "fold.example.com",
  projectIds: ["p-1"],
  everyProject: false,
  access: "update",
  runs: "outside",
  bills: "free",
  takesSaves: true,
  savesFromAgents: true,
  declares: DECLARES,
  selfRun: true,
  use: "account",
} as ConnectedMemory;

const names = (id: string) => (id === "p-1" ? "Arc work" : id);
afterEach(() => cleanup());

describe("a repository space in the Memories page's list", () => {
  it("is labelled Repository, and its entry shows the repository and the branch", () => {
    render(<ConnectedMemoryCard memory={ARC} projectName={names} onOpen={() => {}} />);
    const card = document.querySelector("[data-connected-memory]") as HTMLElement;
    expect(within(card).getByText("Repository").closest("[data-space-kind]")).toHaveAttribute("data-space-kind", "Repository");
    expect(card.querySelector("[data-memory-repository]")).toHaveTextContent("example-org/arc on main");
  });

  it("is counted under Repository by the kind filter, apart from the plain projects of its provider", () => {
    const plain = { ...ARC, id: "registry-2", sourceId: "src-2", kind: "connected", repository: undefined } as ConnectedMemory;
    const entries = spaceEntries([], [ARC, plain], null);
    expect(entries.map((entry) => entry.kind)).toEqual(["Repository", "Fold Community"]);
    expect(kindOptions(entries, { audience: ALL, kind: ALL, tag: ALL, query: "" })).toEqual([
      { kind: "Repository", count: 1 },
      { kind: "Fold Community", count: 1 },
    ]);
  });
});

describe("a repository space's card", () => {
  it("says where it is kept, its repository and branch, and that it is searched only when asked for", () => {
    render(
      <MemoryRouter>
        <ConnectedMemorySheet memory={ARC} projectName={names} onClose={() => {}} onEdit={() => {}} onChanged={() => {}} />
      </MemoryRouter>,
    );
    const sheet = screen.getByRole("dialog");
    expect(sheet.querySelector('[data-space-kind="Repository"]')).not.toBeNull();
    expect(sheet.querySelector("[data-memory-repository]")).toHaveTextContent("example-org/arc");
    expect(sheet.querySelector("[data-memory-branch]")).toHaveTextContent("main");
    expect(
      within(sheet).getByText(/^Kept in the example-org\/arc repository, on main, indexed by your Fold Community server at fold\.example\.com\./),
    ).toBeInTheDocument();
    expect(within(sheet).getByText(/Searched only when asked for in each project it joins/)).toBeInTheDocument();
    expect(
      within(sheet).getByText(
        "Searches in its projects send their text to fold.example.com, and notes saved to it are pushed to example-org/arc.",
      ),
    ).toBeInTheDocument();
  });

  it("names the branch Fold indexes where the server named none", () => {
    render(
      <MemoryRouter>
        <ConnectedMemorySheet
          memory={{ ...ARC, repository: { ...REPOSITORY, branch: null } }}
          projectName={names}
          onClose={() => {}}
          onEdit={() => {}}
          onChanged={() => {}}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole("dialog").querySelector("[data-memory-branch]")).toHaveTextContent("the branch Fold indexes");
  });
});

describe("connecting a repository space", () => {
  const account = { takesSaves: false, savesFromAgents: false, providerName: "Fold Community" };
  const listed: AccountSpace = { id: ARC.space, title: "Arc", summary: "", repository: REPOSITORY };

  it("says it is a repository and how it is searched, beside the space's own facts", () => {
    render(<SpaceDescription space={listed} billable={false} />);
    expect(document.querySelector("[data-space-repository]")).toHaveTextContent(
      "Repository example-org/arc on main. Searched only when asked for in each project it joins",
    );
  });

  it("offers Use and update for a repository, where a plain project on the same account is searched and read only", () => {
    const { unmount } = render(
      <AccessChoices value="use" onChange={() => {}} account={spaceSaveFacts(account, listed)} name="repo" />,
    );
    expect(screen.getAllByRole("radio")[1]).not.toBeDisabled();
    unmount();
    render(
      <AccessChoices
        value="use"
        onChange={() => {}}
        account={spaceSaveFacts(account, { ...listed, repository: undefined })}
        name="plain"
      />,
    );
    expect(screen.getAllByRole("radio")[1]).toBeDisabled();
    expect(screen.getByText("Fold Community memories added from an account are searched and read, not saved to.")).toBeInTheDocument();
  });
});
