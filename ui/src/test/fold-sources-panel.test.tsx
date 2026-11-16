/** @vitest-environment jsdom */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: {
    request: vi.fn(),
    httpBaseUrl: "https://gateway.example.test",
    token: "operator-token",
  },
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
  intersectionCallback: null as IntersectionObserverCallback | null,
  intersectionOptions: undefined as IntersectionObserverInit | undefined,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: () => undefined,
}));

vi.mock("sonner", () => ({ toast: state.toast }));
// The unindexed strip inside the panel offers "ask the agent"; the panel test
// renders without the site-assist shell, so the hook answers with a stub.
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn() }),
}));

import FoldSourcesPanel from "@/pages/projects/FoldSourcesPanel";

const project = {
  id: "project-a",
  name: "Client Launch",
  description: "Launch work",
  avatar: { kind: "default" as const },
  defaultWorkspaceId: null,
  parentId: null,
  createdAt: "2026-07-11T00:00:00.000Z",
  updatedAt: "2026-07-12T00:00:00.000Z",
  counts: {
    agent: 0,
    workspace: 0,
    memory: 0,
    job: 0,
    flow: 0,
    scheduled_task: 0,
    contact_list: 0,
    team: 0,
  },
};

const source = {
  id: "manual-fold:source-a",
  displayName: "Company Knowledge",
  endpointUrl: "https://fold.example.com/api",
  foldProjectId: "11111111-1111-4111-8111-111111111111",
  hasApiKey: true,
  linkedToProject: true,
  linkedProjectCount: 2,
  updatedAt: "2026-07-16T08:00:00.000Z",
};

function renderPanel() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <FoldSourcesPanel project={project} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  state.intersectionCallback = null;
  state.intersectionOptions = undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        state.intersectionCallback = callback;
        state.intersectionOptions = options;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  state.gateway.request.mockImplementation((method: string) => {
    if (method === "fold_sources.list") {
      return Promise.resolve({
        ok: true,
        payload: {
          project: { id: project.id, name: project.name },
          items: [],
          total: 0,
          nextCursor: null,
        },
      });
    }
    return Promise.resolve({ ok: true, payload: { ok: true } });
  });
  let captureRequest = 0;
  vi.stubGlobal("fetch", vi.fn(async () => {
    captureRequest += 1;
    if (captureRequest === 1) {
      return new Response(JSON.stringify({ uploadPath: "/__jobs__/vault/capture/capture-a" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({
      receipt: {
        id: "receipt-a",
        ref: { source: "vault", provider: "player-one", id: "captured-fold-key" },
        projectId: project.id,
        itemVersion: 1,
        capturedAt: 1,
      },
      item: {
        ref: { source: "vault", provider: "player-one", id: "captured-fold-key" },
        projectId: project.id,
        status: "active",
        currentVersion: 1,
        policyEpoch: 1,
        createdAt: 1,
        updatedAt: 1,
        metadata: { kind: "api-key", title: "Fold", tags: [], aliases: [] },
      },
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }));
});

describe("FoldSourcesPanel", () => {
  it("explains the standalone scope and creates a project-linked source", async () => {
    renderPanel();

    expect(await screen.findByText("No standalone Fold sources")).toBeInTheDocument();
    expect(
      screen.getByText(/a source attached to a Memory Space or Workspace follows that resource/),
    ).toBeInTheDocument();
    expect(state.gateway.request).toHaveBeenCalledWith("fold_sources.list", {
      project: project.id,
      limit: 50,
    });

    fireEvent.click(screen.getAllByRole("button", { name: "Add Fold Source" })[0]!);
    const editor = screen.getByRole("dialog");
    expect(within(editor).getByRole("switch", { name: `Use in ${project.name}` })).toBeChecked();

    fireEvent.change(within(editor).getByLabelText("Display name"), {
      target: { value: "Research Index" },
    });
    fireEvent.change(within(editor).getByLabelText("Endpoint URL"), {
      target: { value: "https://research.example.com" },
    });
    fireEvent.change(within(editor).getByLabelText("Fold project ID"), {
      target: { value: "22222222-2222-4222-8222-222222222222" },
    });
    fireEvent.change(within(editor).getByLabelText("API key (optional)"), {
      target: { value: "secret-value" },
    });
    fireEvent.click(within(editor).getByRole("button", { name: "Add Fold Source" }));

    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith("fold_sources.create", {
        project: project.id,
        displayName: "Research Index",
        backend: "fold",
        endpointUrl: "https://research.example.com",
        foldProjectId: "22222222-2222-4222-8222-222222222222",
        credentialRef: { source: "vault", provider: "player-one", id: "captured-fold-key" },
        linkToProject: true,
      }),
    );
    expect(JSON.stringify(state.gateway.request.mock.calls)).not.toContain("secret-value");
  });

  it("draws both Kind radios as circles, the one not chosen as well as the one chosen", async () => {
    // The unchosen Fold Space radio was a rounded square beside the chosen, round Fold server one (roll 33).
    renderPanel();
    await screen.findByText("No standalone Fold sources");

    fireEvent.click(screen.getAllByRole("button", { name: "Add Fold Source" })[0]!);
    const editor = screen.getByRole("dialog");
    const server = within(editor).getByRole("radio", { name: "Fold server" });
    const space = within(editor).getByRole("radio", { name: "Fold Space" });
    expect(server).toBeChecked();
    expect(space).not.toBeChecked();
    for (const radio of [server, space]) expect(radio).toHaveClass("rounded-full", "[corner-shape:round]");
  });

  it("connects a Fold Space by its query address, space id and a token it will not save without", async () => {
    renderPanel();
    await screen.findByText("No standalone Fold sources");

    fireEvent.click(screen.getAllByRole("button", { name: "Add Fold Source" })[0]!);
    const editor = screen.getByRole("dialog");
    fireEvent.click(within(editor).getByRole("radio", { name: "Fold Space" }));

    fireEvent.change(within(editor).getByLabelText("Display name"), { target: { value: "Docs" } });
    fireEvent.change(within(editor).getByLabelText("Query address"), {
      target: { value: "https://query.spaces.example" },
    });
    fireEvent.change(within(editor).getByLabelText("Space id"), { target: { value: "docs-a1b2" } });
    fireEvent.change(within(editor).getByLabelText("Control address (optional)"), {
      target: { value: "https://control.spaces.example" },
    });
    fireEvent.click(within(editor).getByRole("button", { name: "Add Fold Source" }));
    expect(
      await within(editor).findByText("A Fold Space needs a personal access token with the fold area."),
    ).toBeInTheDocument();
    expect(state.gateway.request).not.toHaveBeenCalledWith("fold_sources.create", expect.anything());

    fireEvent.change(within(editor).getByLabelText("Personal access token"), {
      target: { value: "pasted-token-value" },
    });
    fireEvent.click(within(editor).getByRole("button", { name: "Add Fold Source" }));

    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith("fold_sources.create", {
        project: project.id,
        displayName: "Docs",
        backend: "fold-spaces",
        endpointUrl: "https://query.spaces.example",
        foldProjectId: "docs-a1b2",
        controlUrl: "https://control.spaces.example",
        credentialRef: { source: "vault", provider: "player-one", id: "captured-fold-key" },
        linkToProject: true,
      }),
    );
    expect(JSON.stringify(state.gateway.request.mock.calls)).not.toContain("pasted-token-value");
  });

  it("refuses a space id Fold Spaces would not take", async () => {
    renderPanel();
    await screen.findByText("No standalone Fold sources");
    fireEvent.click(screen.getAllByRole("button", { name: "Add Fold Source" })[0]!);
    const editor = screen.getByRole("dialog");
    fireEvent.click(within(editor).getByRole("radio", { name: "Fold Space" }));
    fireEvent.change(within(editor).getByLabelText("Display name"), { target: { value: "Docs" } });
    fireEvent.change(within(editor).getByLabelText("Query address"), {
      target: { value: "https://query.spaces.example" },
    });
    fireEvent.change(within(editor).getByLabelText("Space id"), { target: { value: "../Docs" } });
    fireEvent.change(within(editor).getByLabelText("Personal access token"), { target: { value: "t" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Add Fold Source" }));
    expect(await within(editor).findByText(/Enter the space id/)).toBeInTheDocument();
    expect(state.gateway.request).not.toHaveBeenCalledWith("fold_sources.create", expect.anything());
  });

  it("lists safe metadata and never prefills a saved API key while editing", async () => {
    state.gateway.request.mockImplementation((method: string) => {
      if (method === "fold_sources.list") {
        return Promise.resolve({
          ok: true,
          payload: {
            project: { id: project.id, name: project.name },
            items: [source],
            total: 1,
            nextCursor: null,
          },
        });
      }
      return Promise.resolve({ ok: true, payload: { ok: true } });
    });

    renderPanel();

    expect(await screen.findByText(source.displayName)).toBeInTheDocument();
    expect(screen.getByText("Endpoint: fold.example.com")).toBeInTheDocument();
    expect(screen.queryByText(source.foldProjectId)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View Fold project" })).toHaveAttribute(
      "href",
      `/admin/fold?project=${source.foldProjectId}`,
    );
    expect(screen.getByText("API key saved")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: `Edit ${source.displayName}` }));
    const editor = screen.getByRole("dialog");
    expect(within(editor).getByLabelText("API key (optional)")).toHaveValue("");
    expect(
      within(editor).getByPlaceholderText("Leave blank to keep the saved key"),
    ).toBeInTheDocument();

    fireEvent.change(within(editor).getByLabelText("Display name"), {
      target: { value: "Company Research" },
    });
    fireEvent.click(within(editor).getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith("fold_sources.update", {
        project: project.id,
        id: source.id,
        displayName: "Company Research",
        endpointUrl: source.endpointUrl,
        foldProjectId: source.foldProjectId,
        linkToProject: true,
      }),
    );
  });

  it("confirms deletion and explains that the remote Fold project is kept", async () => {
    state.gateway.request.mockImplementation((method: string) => {
      if (method === "fold_sources.list") {
        return Promise.resolve({
          ok: true,
          payload: {
            project: { id: project.id, name: project.name },
            items: [source],
            total: 1,
            nextCursor: null,
          },
        });
      }
      return Promise.resolve({ ok: true, payload: { ok: true } });
    });

    renderPanel();
    await screen.findByText(source.displayName);
    fireEvent.click(screen.getByRole("button", { name: `Delete ${source.displayName}` }));

    const confirmation = screen.getByRole("alertdialog");
    expect(
      within(confirmation).getByText(/This does not delete the Fold project/),
    ).toHaveTextContent(source.foldProjectId);
    fireEvent.click(within(confirmation).getByRole("button", { name: "Delete connection" }));

    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith("fold_sources.delete", {
        project: project.id,
        id: source.id,
        confirm: source.id,
      }),
    );
  });

  it("searches on the server, clears the search and loads the next page from a sentinel", async () => {
    const secondSource = {
      ...source,
      id: "manual-fold:source-b",
      displayName: "Research archive",
      foldProjectId: "33333333-3333-4333-8333-333333333333",
    };
    state.gateway.request.mockImplementation(
      (method: string, params: Record<string, unknown>) => {
        if (method !== "fold_sources.list") {
          return Promise.resolve({ ok: true, payload: { ok: true } });
        }
        if (params.query === "research") {
          return Promise.resolve({
            ok: true,
            payload: {
              project: { id: project.id, name: project.name },
              items: [secondSource],
              total: 1,
              nextCursor: null,
            },
          });
        }
        if (params.cursor === "page-two") {
          return Promise.resolve({
            ok: true,
            payload: {
              project: { id: project.id, name: project.name },
              items: [secondSource],
              total: 2,
              nextCursor: null,
            },
          });
        }
        return Promise.resolve({
          ok: true,
          payload: {
            project: { id: project.id, name: project.name },
            items: [source],
            total: 2,
            nextCursor: "page-two",
          },
        });
      },
    );

    renderPanel();
    expect(await screen.findByText(source.displayName)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
    const list = screen.getByRole("list", { name: "Standalone Fold sources" });
    expect(list).not.toHaveClass("overflow-y-auto");
    // The list is the project page's one surface card, like every table on it.
    expect(list).toHaveClass("rounded-xl", "bg-card", "shadow-surface", "divide-y");
    expect(state.intersectionOptions?.root).toBeNull();
    const toolbar = screen.getByTestId("project-list-toolbar");
    expect(toolbar).not.toHaveClass("sticky");
    expect(screen.queryByTestId("project-knowledge-toolbar")).not.toBeInTheDocument();
    expect(
      within(toolbar).getByRole("searchbox", {
        name: "Search added Fold Sources",
      }).closest("[data-shell-search-field]"),
    ).not.toBeNull();
    expect(
      within(toolbar).getByRole("button", {
        name: "Add Fold Source",
      }),
    ).toHaveClass("sm:h-8");
    expect(
      screen.getByRole("button", { name: `Edit ${source.displayName}` }),
    ).toHaveClass("sm:h-8");
    expect(
      screen.getByRole("button", { name: `Delete ${source.displayName}` }),
    ).toHaveClass("sm:h-8");
    expect(state.intersectionCallback).not.toBeNull();
    act(() => {
      state.intersectionCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    expect(await screen.findByText(secondSource.displayName)).toBeInTheDocument();
    expect(state.gateway.request).toHaveBeenCalledWith("fold_sources.list", {
      project: project.id,
      limit: 50,
      cursor: "page-two",
    });

    const search = screen.getByRole("searchbox", { name: "Search added Fold Sources" });
    fireEvent.change(search, { target: { value: "research" } });
    await waitFor(
      () =>
        expect(state.gateway.request).toHaveBeenCalledWith("fold_sources.list", {
          project: project.id,
          limit: 50,
          query: "research",
        }),
      { timeout: 1_500 },
    );
    fireEvent.change(search, { target: { value: "" } });
    expect(search).toHaveValue("");
  });
});
