/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectMemorySheet } from "@/components/memory-providers/ConnectMemorySheet";
import { ConnectedMemorySheet } from "@/components/memory-providers/ConnectedMemorySheet";
import type { ConnectedMemory } from "@/gateway/memoryAccountsApi";

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request: vi.fn() }) }));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => ({ projects: [{ id: "p-1", name: "Garden Club" }] }) }));

afterEach(cleanup);

const NAME = "garden-club-minutes-and-seed-orders-and-watering-rota";
const MEMORY = {
  id: "registry-1",
  sourceId: "src-1",
  ref: "fold:garden-club",
  name: NAME,
  space: "garden-club",
  account: { id: "acct-1", name: "Garden server", place: "automatic", stepOpen: false },
  provider: "fold-cloud",
  providerName: "Fold",
  host: "query.fold.example",
  projectIds: ["p-1"],
  everyProject: false,
  access: "use",
  runs: "outside",
  bills: "free",
  takesSaves: true,
  savesFromAgents: false,
  use: "account",
} as unknown as ConnectedMemory;

/**
 * Both sheets' cross is 44 px wide and 16 px from the sheet's edge, over the header. The sheet pads 24 px, so the
 * header keeps 48 px more free (`pr-12`), and a name without a space breaks before it.
 */
function expectRoomForTheCross(words: string | RegExp) {
  const title = screen.getByRole("heading", { name: words });
  expect(title).toHaveClass("[overflow-wrap:anywhere]");
  expect(title.closest(".pr-12")).not.toBeNull();
  // The size is set on the part that scrolls, which holds the cross.
  const cross = screen.getByRole("dialog").querySelector("[data-sheet-close]");
  expect(cross).not.toBeNull();
  const sizing = [...screen.getByRole("dialog").querySelectorAll("*")].filter((part) => part.classList.contains("[&_[data-sheet-close]]:w-11"));
  expect(sizing.some((part) => part.contains(cross))).toBe(true);
}

describe("the header of a memory's sheet", () => {
  it("keeps a connected memory's name and its pencil clear of the cross", () => {
    render(
      <MemoryRouter>
        <ConnectedMemorySheet memory={MEMORY} projectName={(id) => id} onClose={() => {}} onEdit={() => {}} onChanged={() => {}} />
      </MemoryRouter>,
    );
    expectRoomForTheCross(NAME);
    expect(screen.getByRole("button", { name: "Rename" }).closest(".pr-12")).not.toBeNull();
  });

  it("keeps the title of where a memory is used clear of the cross", () => {
    render(
      <MemoryRouter>
        <ConnectMemorySheet
          account={{ id: "acct-1", name: "Garden server", providerName: "Fold", takesSaves: true, savesFromAgents: false }}
          memory={MEMORY}
          onClose={() => {}}
          onConnected={() => {}}
        />
      </MemoryRouter>,
    );
    expectRoomForTheCross(`Where ${NAME} is used`);
  });
});
