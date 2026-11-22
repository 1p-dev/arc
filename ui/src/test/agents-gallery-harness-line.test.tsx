/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The gallery card's line under the name (design `agents-ui`, step 8): an ordinary agent shows its domain, and a
 * harness agent says what it runs on, with the computer when that is a paired one.
 */

const HARNESS = {
  id: "claude",
  displayName: "Claude Code",
  seeded: false,
  machine: null as string | null,
  account: "arc",
  mayChange: "folder",
  reach: "folder",
  readOnly: false,
  model: null,
  models: [],
  mcpServers: [],
};

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: false,
    ready: true,
    allProjects: true,
    lastProjectId: undefined,
    scopeProjectId: undefined,
    selectedProjectId: undefined,
    selectedProject: null,
    setSelectedProjectId: vi.fn(),
    requireProjectId: () => null,
  }),
}));
vi.mock("@/hooks/useProjectLinks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useProjectLinks")>()),
  useProjectLinksState: () => ({ membership: null, ready: true }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({
    data: {
      agents: [
        { id: "ada", name: "Ada", isDefault: false, sessions: { count: 0 }, tags: [], profile: { domain: "writing" } },
        {
          id: "robin",
          name: "Robin",
          isDefault: false,
          sessions: { count: 0 },
          tags: [],
          executionKind: "acp",
          harness: HARNESS,
          // What the runtime gave it from its harness's definition: the card shows the agent's strengths as they are.
          profile: { domain: "general", strengths: "Described by the runtime from its harness." },
        },
        {
          id: "claude",
          name: "Claude Code",
          isDefault: false,
          sessions: { count: 0 },
          tags: [],
          executionKind: "acp",
          harness: { ...HARNESS, seeded: true, avatarTint: "#F6E7DF" },
          profile: { domain: "general" },
        },
        {
          id: "dax",
          name: "Dax",
          isDefault: false,
          sessions: { count: 0 },
          tags: [],
          executionKind: "acp",
          harness: { ...HARNESS, id: "futurecode", displayName: "FutureCode", avatarTint: "#112233" },
          profile: { domain: "general", strengths: "A harness no table in the page lists, described by its roster." },
        },
        {
          id: "quinn",
          name: "Quinn",
          isDefault: false,
          sessions: { count: 0 },
          tags: [],
          executionKind: "acp",
          harness: { ...HARNESS, id: "codex", displayName: "Codex", machine: "runner-host", avatarTint: "#ECEDEE" },
          profile: { domain: "general" },
        },
      ],
    },
    loading: false,
    error: null,
  }),
  useAllTags: () => ({ tags: [], loading: false, refetch: vi.fn() }),
  reorderTagsRpc: vi.fn(),
}));
vi.mock("@/hooks/useAgentUsage", () => ({
  useAgentUsage: () => ({ usage: {} }),
  rankAgentsByUsage: (agents: Array<Record<string, unknown>>) => agents,
}));
vi.mock("@hello-pangea/dnd", () => ({
  DragDropContext: ({ children }: { children: ReactNode }) => <>{children}</>,
  Droppable: ({ children }: { children: (provided: Record<string, unknown>) => ReactNode }) =>
    children({ innerRef: vi.fn(), droppableProps: {}, placeholder: null }),
  Draggable: ({ children }: { children: (provided: Record<string, unknown>, snapshot: { isDragging: boolean }) => ReactNode }) =>
    children({ innerRef: vi.fn(), draggableProps: {}, dragHandleProps: {} }, { isDragging: false }),
}));
vi.mock("@/contexts/HeaderSearchContext", () => ({ useHeaderSearch: () => ({ query: "" }) }));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({ resetChat: vi.fn() }) }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
  useAssistDefinition: vi.fn(),
}));
vi.mock("@/hooks/useStartAgentChat", () => ({ useStartAgentChat: () => vi.fn() }));
vi.mock("@/lib/agent-forge-session", () => ({ startAgentForgeSession: vi.fn() }));
vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: (agent: { id: string }) => `/avatars/${agent.id}.png`,
  handleAvatarError: vi.fn(),
}));
vi.mock("@/lib/agent-detail-policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-detail-policy")>()),
  canChatWithAgent: () => false,
}));
vi.mock("@/components/RowActionsMenu", () => ({
  RowActionsContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  RowActionsDropdown: () => null,
}));

import { GatewayContext } from "@/gateway/store";
import { TooltipProvider } from "@/components/ui/tooltip";
import { harnessCardLine } from "@/lib/harness-agents";
import Agents from "@/pages/Agents";

const gateway = { status: "connected", request: vi.fn(), on: vi.fn(() => () => undefined), onStatus: vi.fn(() => () => undefined) };

afterEach(cleanup);

function cardOf(name: string): HTMLElement {
  return screen.getByRole("heading", { name }).closest("div.cursor-pointer") as HTMLElement;
}

describe("the gallery card's line under the name", () => {
  it("is the domain for an ordinary agent", () => {
    render(
      <GatewayContext.Provider value={gateway as never}>
        <TooltipProvider>
          <MemoryRouter initialEntries={["/agents"]}>
            <Routes>
              <Route path="/agents" element={<Agents />} />
            </Routes>
          </MemoryRouter>
        </TooltipProvider>
      </GatewayContext.Provider>,
    );

    expect(cardOf("Ada").querySelector("[data-card-subline]")).toHaveTextContent("writing");
    expect(cardOf("Ada").querySelector("[data-card-subline]")).toHaveAttribute("data-card-subline", "domain");
  });

  it("is what a harness agent runs on, in place of the generic domain it was given", () => {
    render(
      <GatewayContext.Provider value={gateway as never}>
        <TooltipProvider>
          <MemoryRouter initialEntries={["/agents"]}>
            <Routes>
              <Route path="/agents" element={<Agents />} />
            </Routes>
          </MemoryRouter>
        </TooltipProvider>
      </GatewayContext.Provider>,
    );

    const robin = cardOf("Robin").querySelector("[data-card-subline]") as HTMLElement;
    expect(robin).toHaveTextContent("Claude Code");
    expect(robin).not.toHaveTextContent("general");
    // On a paired computer the line names it too.
    const quinn = within(cardOf("Quinn")).getByText(/Codex/);
    expect(quinn).toHaveTextContent("Codex · runner-host");
  });

  it("names no harness itself: the card shows the strengths the runtime gave, for any harness", () => {
    render(
      <GatewayContext.Provider value={gateway as never}>
        <TooltipProvider>
          <MemoryRouter initialEntries={["/agents"]}>
            <Routes>
              <Route path="/agents" element={<Agents />} />
            </Routes>
          </MemoryRouter>
        </TooltipProvider>
      </GatewayContext.Provider>,
    );

    expect(within(cardOf("Robin")).getByText("Described by the runtime from its harness.")).toBeInTheDocument();
    expect(within(cardOf("Dax")).getByText("A harness no table in the page lists, described by its roster.")).toBeInTheDocument();
    expect(cardOf("Dax").querySelector("[data-card-subline]")).toHaveTextContent("FutureCode");
  });

  it("is built from the roster's name, so a harness no table lists reads the same", () => {
    expect(harnessCardLine({ displayName: "FutureCode", machine: null })).toBe("FutureCode");
    expect(harnessCardLine({ displayName: "FutureCode", machine: "runner-host" })).toBe("FutureCode · runner-host");
  });
});

describe("the gallery card's picture and title (#162)", () => {
  function renderGallery() {
    render(
      <GatewayContext.Provider value={gateway as never}>
        <TooltipProvider>
          <MemoryRouter initialEntries={["/agents"]}>
            <Routes>
              <Route path="/agents" element={<Agents />} />
            </Routes>
          </MemoryRouter>
        </TooltipProvider>
      </GatewayContext.Provider>,
    );
  }

  const pictureOf = (name: string) => cardOf(name).querySelector("[data-card-picture]") as HTMLElement;

  it("draws a composed picture whole on its own colour, in the room above the title, so a mark never covers the name", () => {
    renderGallery();

    const codex = pictureOf("Quinn");
    expect(codex).toHaveAttribute("data-card-picture", "composed");
    expect(codex.style.backgroundColor).toBe("rgb(236, 237, 238)");
    const image = codex.querySelector("img") as HTMLImageElement;
    expect(image.className).toContain("object-contain");
    expect(image.className).not.toContain("object-cover");
    // The room for the title is kept below the picture, in rem, so it holds on a phone's narrow card.
    expect(image.className).toContain("h-[calc(100%-2.5rem)]");
  });

  it("does the same for any harness the roster gives a colour, with no table of harnesses in the page", () => {
    renderGallery();

    const made = pictureOf("Dax");
    expect(made).toHaveAttribute("data-card-picture", "composed");
    expect(made.style.backgroundColor).toBe("rgb(17, 34, 51)");
  });

  it("fills the top with the picture as before for every picture that is not composed from a mark", () => {
    renderGallery();

    for (const name of ["Ada", "Robin"]) {
      const picture = pictureOf(name);
      expect(picture, name).toHaveAttribute("data-card-picture", "filled");
      expect(picture.style.backgroundColor, name).toBe("");
      expect((picture.querySelector("img") as HTMLImageElement).className, name).toContain("object-cover");
    }
  });

  it("leaves out a line that only repeats the name, and keeps one that says something", () => {
    renderGallery();

    expect(cardOf("Claude Code").querySelector("[data-card-subline]")).toBeNull();
    expect(cardOf("Robin").querySelector("[data-card-subline]")).toHaveTextContent("Claude Code");
  });
});
