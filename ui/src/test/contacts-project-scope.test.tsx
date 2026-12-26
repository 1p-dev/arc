/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  project: {
    enabled: true,
    ready: true,
    allProjects: false,
    scopeProjectId: "project-a" as string | undefined,
    requireProjectId: vi.fn<() => string | null>(),
  },
  membership: {
    ready: true,
    value: {
      "list-a": ["project-a"],
      "list-b": ["project-b"],
    } as Record<string, string[]>,
  },
  search: "",
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.project }));
vi.mock("@/contexts/HeaderSearchContext", () => ({
  useHeaderSearch: () => ({ query: state.search }),
}));
vi.mock("@/hooks/useProjectLinks", () => ({
  isEntityInProject: (membership: Record<string, string[]> | null, entityId: string, projectId: string) =>
    membership?.[entityId]?.includes(projectId) ?? false,
  useProjectLinksState: () => ({
    membership: state.membership.value,
    ready: state.membership.ready,
  }),
}));
vi.mock("@/hooks/useProjectActionGuard", () => ({
  useProjectActionGuard: () => ({ disabled: false, reason: null }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/components/projects/EntityProjectsTab", () => ({ EntityProjectsTab: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { TooltipProvider } from "@/components/ui/tooltip";
import { GatewayContext } from "@/gateway/store";
import Contacts from "@/pages/Contacts";

const lists = [
  { id: "list-a", name: "Project A list", description: null, createdAt: "", updatedAt: "" },
  { id: "list-b", name: "Project B list", description: null, createdAt: "", updatedAt: "" },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

function Tree({ request, path = "/manage/contacts" }: { request: ReturnType<typeof vi.fn>; path?: string }) {
  const gateway = {
    status: "connected",
    request,
    on: () => () => {},
  };
  return (
    <MemoryRouter initialEntries={[path]}>
      <GatewayContext.Provider value={gateway as never}>
        <TooltipProvider delayDuration={0}>
          <Contacts />
        </TooltipProvider>
      </GatewayContext.Provider>
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  state.project.enabled = true;
  state.project.ready = true;
  state.project.allProjects = false;
  state.project.scopeProjectId = "project-a";
  state.project.requireProjectId.mockReturnValue("project-a");
  state.membership.ready = true;
  state.search = "";
});

afterEach(cleanup);

describe("Contacts project scope", () => {
  it("only reads when it opens: the lists are filed where they are made", async () => {
    const request = vi.fn((method: string) => Promise.resolve(
      method === "contacts.lists.list"
        ? { ok: true, payload: { lists } }
        : { ok: true, payload: { contacts: [] } },
    ));
    render(<Tree request={request} />);
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "contacts.list",
      expect.objectContaining({ listId: "list-a" }),
    ));
    expect(request.mock.calls.map(([method]) => method)).not.toContain("project.entities.reconcile");
  });

  it("hides the old list immediately and ignores its late response after switching projects", async () => {
    const projectA = deferred<{ ok: true; payload: { contacts: Array<Record<string, unknown>> } }>();
    const projectB = deferred<{ ok: true; payload: { contacts: Array<Record<string, unknown>> } }>();
    const request = vi.fn((method: string, params: { listId?: string }) => {
      if (method === "contacts.lists.list") {
        return Promise.resolve({ ok: true, payload: { lists } });
      }
      if (method === "contacts.list" && params.listId === "list-a") return projectA.promise;
      if (method === "contacts.list" && params.listId === "list-b") return projectB.promise;
      throw new Error(`Unexpected request ${method}`);
    });

    const view = render(<Tree request={request} />);
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "contacts.list",
      expect.objectContaining({ listId: "list-a" }),
    ));

    state.project.scopeProjectId = "project-b";
    state.project.requireProjectId.mockReturnValue("project-b");
    view.rerender(<Tree request={request} />);
    expect(screen.queryByText("Contact A")).not.toBeInTheDocument();
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "contacts.list",
      expect.objectContaining({ listId: "list-b" }),
    ));

    await act(async () => {
      projectB.resolve({
        ok: true,
        payload: {
          contacts: [{
            id: "contact-b",
            listId: "list-b",
            displayName: "Contact B",
            kind: "team",
            isPrimary: false,
            tags: [],
            channels: [],
          }],
        },
      });
    });
    expect(await screen.findByText("Contact B")).toBeInTheDocument();

    await act(async () => {
      projectA.resolve({
        ok: true,
        payload: {
          contacts: [{
            id: "contact-a",
            listId: "list-a",
            displayName: "Contact A",
            kind: "team",
            isPrimary: false,
            tags: [],
            channels: [],
          }],
        },
      });
    });
    expect(screen.getByText("Contact B")).toBeInTheDocument();
    expect(screen.queryByText("Contact A")).not.toBeInTheDocument();
  });
});

describe("a link to one contact", () => {
  const contactA = {
    id: "contact-a",
    listId: "list-a",
    displayName: "Contact A",
    kind: "external",
    isPrimary: false,
    tags: [],
    channels: [],
  };

  it("opens that list with the contact's editor open", async () => {
    const request = vi.fn((method: string) => {
      if (method === "contacts.lists.list") return Promise.resolve({ ok: true, payload: { lists } });
      if (method === "contacts.list") return Promise.resolve({ ok: true, payload: { contacts: [contactA] } });
      throw new Error(`Unexpected request ${method}`);
    });
    render(<Tree request={request} path="/manage/contacts?list=list-a&contact=contact-a" />);

    expect(await screen.findByDisplayValue("Contact A")).toBeInTheDocument();
    expect(request).not.toHaveBeenCalledWith("contacts.get", expect.anything());
  });

  it("reads the contact on its own, once, when the loaded page does not hold it", async () => {
    const request = vi.fn((method: string) => {
      if (method === "contacts.lists.list") return Promise.resolve({ ok: true, payload: { lists } });
      if (method === "contacts.list") return Promise.resolve({ ok: true, payload: { contacts: [] } });
      if (method === "contacts.get") return Promise.resolve({ ok: true, payload: { contact: contactA } });
      throw new Error(`Unexpected request ${method}`);
    });
    render(<Tree request={request} path="/manage/contacts?list=list-a&contact=contact-a" />);

    expect(await screen.findByDisplayValue("Contact A")).toBeInTheDocument();
    expect(request.mock.calls.filter(([method]) => method === "contacts.get")).toEqual([
      ["contacts.get", { id: "contact-a" }],
    ]);
  });
});
