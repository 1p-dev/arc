/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectedMemoryCard } from "@/components/memory-providers/ConnectedMemoryCard";
import { ConnectedMemorySheet } from "@/components/memory-providers/ConnectedMemorySheet";
import { MemorySpaceFilters } from "@/components/memory-providers/MemorySpaceFilters";
import type { ConnectedMemory } from "@/gateway/memoryAccountsApi";
import { ALL } from "@/lib/memory-spaces-list";

/**
 * A memory connected from an account on the Memories page: its entry in the one list, with its kind and what is
 * worth a glance, and its card, which says where it is kept, the level held, who pays, why it is used and any
 * other way into the space (memory-space-providers, section 09).
 */

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request: vi.fn() }) }));

const DECLARES = { serves: ["notes", "files"], hitOpens: "file-lines", dateFilter: false, sleep: "provider", sharesWith: [], copiesOut: false, copiesIn: true, meters: [] };
const FOLD: ConnectedMemory = {
  id: "registry-1",
  sourceId: "src-1",
  ref: "fold:launch-notes",
  name: "Launch notes",
  space: "launch-notes",
  account: { id: "acct-1", name: "Fold", place: "automatic", stepOpen: false },
  provider: "fold-cloud",
  providerName: "Fold",
  host: "query.fold.example",
  projectIds: ["p-1"],
  everyProject: false,
  access: "update",
  runs: "outside",
  bills: "pay_per_use",
  takesSaves: true,
  savesFromAgents: false,
  declares: DECLARES,
  selfRun: false,
  held: { level: "contribute", levelLabel: "Contributor", payer: "you", owner: "Acme" },
  use: "account",
} as ConnectedMemory;

const names = (id: string) => (id === "p-1" ? "Launches" : id);
afterEach(() => cleanup());

function open(memory: ConnectedMemory) {
  render(
    <MemoryRouter>
      <ConnectedMemorySheet memory={memory} projectName={names} onClose={() => {}} onEdit={() => {}} onChanged={() => {}} />
    </MemoryRouter>,
  );
  return screen.getByRole("dialog");
}

describe("a connected memory's entry in the list", () => {
  it("carries its kind label, the provider's own name, and opens its card", () => {
    const onOpen = vi.fn();
    render(<ConnectedMemoryCard memory={FOLD} projectName={names} onOpen={onOpen} />);
    const card = document.querySelector("[data-connected-memory]") as HTMLElement;
    expect(within(card).getByText("Fold").closest("[data-space-kind]")).toHaveAttribute("data-space-kind", "Fold");
    expect(within(card).getByText("Contributor")).toBeInTheDocument();
    expect(within(card).getByText("Used in: Launches")).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: "Open Launch notes" }));
    expect(onOpen).toHaveBeenCalled();
  });

  it("warns on its entry when the space is reached twice", () => {
    const twin = { sourceId: "src-2", name: "Notes", ref: "fold:notes", manual: true, step: "remove the Fold source Notes" };
    render(<ConnectedMemoryCard memory={{ ...FOLD, doubledBy: [twin] }} projectName={names} onOpen={() => {}} />);
    expect(screen.getByText("Reached twice")).toBeInTheDocument();
  });
});

describe("a connected memory's card", () => {
  it("says where it is kept, the level held, who pays, why it is used and where", () => {
    const card = open(FOLD);
    expect(within(card).getByText("Kept at Fold, outside this instance.")).toBeInTheDocument();
    expect(within(card).getByText("Acme")).toBeInTheDocument();
    expect(within(card).getByText("Contributor")).toBeInTheDocument();
    expect(within(card).getByText("Your organisation pays")).toBeInTheDocument();
    expect(within(card).getByText("Use and update")).toBeInTheDocument();
    expect(within(card).getByText("Used automatically")).toBeInTheDocument();
    expect(within(card).getByText("Launches")).toBeInTheDocument();
    // Fold's address for the space is not given yet, so no link into Fold's web app is built.
    expect(card.querySelector("a[href^='http']")).toBeNull();
  });

  it("reads who pays as the owner when the provider does not say it is you, and only where it bills", () => {
    const card = open({ ...FOLD, held: { level: "read", levelLabel: "Viewer" } });
    expect(within(card).getByText("Paid by the space's owner")).toBeInTheDocument();
    cleanup();
    const free = open({ ...FOLD, bills: "free", held: undefined });
    expect(within(free).queryByText(/pays|Paid by/)).toBeNull();
  });

  it.each([
    ["migrated", "Used automatically: you moved it here"],
    ["paid-by-other", "Used automatically: someone else pays"],
    ["when-picked", "Only when you pick it"],
  ] as const)("says why it is used when it is %s", (use, words) => {
    expect(within(open({ ...FOLD, use })).getByText(words)).toBeInTheDocument();
  });

  it("links when-picked memories to the Memory Accounts page under Admin → Memory", () => {
    const card = open({ ...FOLD, use: "when-picked" });
    expect(within(card).getByRole("link", { name: "Memory Accounts" })).toHaveAttribute("href", "/admin/memory/accounts");
  });

  it("warns once for each other way into the same space, with the step as given", () => {
    const card = open({
      ...FOLD,
      doubledBy: [
        { sourceId: "src-2", name: "Notes", ref: "fold:notes", manual: true, step: "remove the Fold source Notes (fold:notes), from its projects' Fold sources" },
        { sourceId: "src-3", name: "Other", ref: "fold:other", manual: false, account: { id: "acct-2", name: "Fold 2" }, step: "disconnect Other (fold:other) from the account Fold 2" },
      ],
    });
    const warnings = card.querySelectorAll("[data-doubled-by]");
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toHaveTextContent(
      "Also reached here as Notes (fold:notes). remove the Fold source Notes (fold:notes), from its projects' Fold sources",
    );
    expect(warnings[1]).toHaveTextContent("Also reached here as Other (fold:other). disconnect Other (fold:other) from the account Fold 2");
  });

  it("names a server the operator runs by its host, from the runtime's selfRun", () => {
    const card = open({ ...FOLD, providerName: "Fold Community", selfRun: true, bills: "free", host: "fold.example.org", access: "use" });
    expect(within(card).getByText("Kept on your Fold Community server at fold.example.org.")).toBeInTheDocument();
  });
});

describe("the kind and tag filters", () => {
  it("show their counts, hide when there is nothing to choose between, and choose", () => {
    const onKind = vi.fn();
    const props = { allCount: 6, kind: ALL, onKind, tags: [{ tag: "kitchen", count: 2 }], tag: ALL, onTag: () => {} };
    const { rerender } = render(<MemorySpaceFilters {...props} kinds={[{ kind: "Fold Community", count: 4 }, { kind: "Fold", count: 2 }]} />);
    expect(screen.getByRole("tab", { name: /^All 6$/ })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /^Fold Community 4$/ })).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("tab", { name: /^Fold 2$/ }), { button: 0 });
    expect(onKind).toHaveBeenCalledWith("Fold");
    expect(screen.getByRole("combobox", { name: "Tag" })).toBeInTheDocument();
    rerender(<MemorySpaceFilters {...props} kinds={[{ kind: "Fold Community", count: 6 }]} tags={[]} />);
    expect(document.querySelector("[data-space-filters]")).toBeNull();
  });
});
