/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Contacts page draws every contact with the People & agents tab's rule
 * (`lib/contactFace.ts`): their picture, else the anonymous person for a
 * person, else the generated face seeded on the contact for an agent. On the
 * rows and in the editor, so the same party wears the same face everywhere.
 */

const state = vi.hoisted(() => ({
  project: {
    enabled: false,
    ready: true,
    allProjects: true,
    scopeProjectId: undefined as string | undefined,
    requireProjectId: () => null,
  },
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.project }));
vi.mock("@/contexts/HeaderSearchContext", () => ({ useHeaderSearch: () => ({ query: "" }) }));
vi.mock("@/hooks/useProjectLinks", () => ({
  isEntityInProject: () => true,
  useProjectLinksState: () => ({ membership: {}, ready: true }),
}));
vi.mock("@/hooks/useProjectActionGuard", () => ({
  useProjectActionGuard: () => ({ disabled: false, reason: null }),
}));
vi.mock("@/monitors/projects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/monitors/projects")>();
  return { ...actual, reconcileProjectEntities: vi.fn(() => Promise.resolve()) };
});
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/components/projects/EntityProjectsTab", () => ({ EntityProjectsTab: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { TooltipProvider } from "@/components/ui/tooltip";
import { GatewayContext } from "@/gateway/store";
import { PERSON_AVATAR_URL, getAgentAvatarUrl } from "@/lib/agentAvatar";
import Contacts from "@/pages/Contacts";

const PICTURE = "/__avatars__/shared/contact-0123456789abcdef?v=1";

function contact(id: string, displayName: string, extra: Record<string, unknown>) {
  return {
    id,
    listId: "list_main",
    workspaceId: "default",
    displayName,
    kind: "external",
    isAgent: false,
    isPrimary: false,
    metadata: null,
    tags: [],
    channels: [],
    ...extra,
  };
}

const CONTACTS = [
  contact("contact_pic", "Pictured Pat", { isAgent: true, avatarRef: PICTURE }),
  contact("contact_person", "Plain Person", {}),
  contact("contact_agent", "Faceless Agent", { isAgent: true }),
  // Not ours: refused, so the fallback for an agent.
  contact("contact_remote", "Remote Ref", { isAgent: true, avatarRef: "https://peer.example/face.png" }),
];

function Tree({ request }: { request: ReturnType<typeof vi.fn> }) {
  return (
    <MemoryRouter initialEntries={["/manage/contacts"]}>
      <GatewayContext.Provider value={{ status: "connected", request } as never}>
        <TooltipProvider delayDuration={0}>
          <Contacts />
        </TooltipProvider>
      </GatewayContext.Provider>
    </MemoryRouter>
  );
}

function gateway() {
  return vi.fn((method: string) => {
    if (method === "contacts.lists.list") {
      return Promise.resolve({
        ok: true,
        payload: { lists: [{ id: "list_main", name: "Main", description: null, createdAt: "", updatedAt: "" }] },
      });
    }
    if (method === "contacts.list") return Promise.resolve({ ok: true, payload: { contacts: CONTACTS } });
    throw new Error(`Unexpected request ${method}`);
  });
}

function faceOn(root: ParentNode, id: string): string | null | undefined {
  return root.querySelector(`[data-contact-face="${id}"]`)?.getAttribute("src");
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(cleanup);

describe("Contacts page faces", () => {
  it("draws each row with its picture, the anonymous person, or the contact's generated face", async () => {
    render(<Tree request={gateway()} />);
    await screen.findByText("Pictured Pat");

    expect(faceOn(document, "contact_pic")).toBe(PICTURE);
    expect(faceOn(document, "contact_person")).toBe(PERSON_AVATAR_URL);
    expect(faceOn(document, "contact_agent")).toBe(getAgentAvatarUrl({ id: "contact:contact_agent" }));
    expect(faceOn(document, "contact_agent")).toContain("/__avatars__/generated/");
    expect(faceOn(document, "contact_remote")).toBe(getAgentAvatarUrl({ id: "contact:contact_remote" }));
  });

  it("draws the same face in the editor as on the row", async () => {
    render(<Tree request={gateway()} />);
    for (const [name, id] of [
      ["Pictured Pat", "contact_pic"],
      ["Plain Person", "contact_person"],
      ["Faceless Agent", "contact_agent"],
    ] as const) {
      fireEvent.click(await screen.findByText(name));
      const editor = await screen.findByRole("dialog");
      await waitFor(() => expect(faceOn(editor, id)).toBeTruthy());
      expect(faceOn(editor, id)).toBe(faceOn(document.body, id));
      fireEvent.click(within(editor).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    }
  });
});
