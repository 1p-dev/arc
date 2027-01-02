/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Who the operator is, read from their contact card and nowhere else
 * (operator ruling, 2026-09-23). The provider reads `contacts.operator.get`
 * and every reader takes it: the sidebar's user card, the chat's user row (its
 * own tests mock this hook), Admin > User and Admin > Branding, which link to
 * the card instead of editing a profile.
 */

vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/contexts/SiteSettingsContext", () => ({
  useSiteSettings: () => ({
    settings: { siteName: "Acme", siteDescription: "Example", hasSiteLogo: false, hasSiteIcon: false },
    ready: true,
    update: vi.fn(),
  }),
}));

import { SidebarRailCard } from "@/components/sidebar/SidebarRailCard";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  notifyOperatorCardChanged,
  OperatorIdentityProvider,
  useOperatorIdentity,
} from "@/contexts/OperatorIdentityContext";
import { GatewayContext } from "@/gateway/store";
import AdminSite from "@/pages/admin/AdminSite";
import AdminUser from "@/pages/admin/AdminUser";

const CARD_PICTURE = "/__avatars__/shared/contact-0123456789abcdef0123456789abcdef01234567?v=1";

function gateway(identities: Array<Record<string, unknown>>) {
  let read = 0;
  const request = vi.fn((method: string) => {
    if (method !== "contacts.operator.get") throw new Error(`Unexpected request ${method}`);
    const identity = identities[Math.min(read, identities.length - 1)];
    read += 1;
    return Promise.resolve({ ok: true, payload: { identity } });
  });
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  return {
    status: "connected",
    error: null,
    httpBaseUrl: "",
    onStatus: () => () => undefined,
    request,
    on: (event: string, handler: (payload: unknown) => void) => {
      const set = handlers.get(event) ?? new Set();
      set.add(handler);
      handlers.set(event, set);
      return () => set.delete(handler);
    },
    emit: (event: string, payload: unknown) => {
      for (const handler of handlers.get(event) ?? []) handler(payload);
    },
  };
}

function Probe() {
  const operator = useOperatorIdentity();
  return (
    <div>
      <span data-testid="name">{operator.displayName}</span>
      <span data-testid="line">{operator.description ?? ""}</span>
      <span data-testid="picture">{operator.avatarUrl ?? ""}</span>
      <span data-testid="card">{operator.cardPath}</span>
    </div>
  );
}

function Tree({ client, children }: { client: ReturnType<typeof gateway>; children: ReactNode }) {
  return (
    <MemoryRouter>
      <GatewayContext.Provider value={client as never}>
        <TooltipProvider delayDuration={0}>
          <OperatorIdentityProvider>{children}</OperatorIdentityProvider>
        </TooltipProvider>
      </GatewayContext.Provider>
    </MemoryRouter>
  );
}

afterEach(cleanup);

describe("the operator's identity comes from their contact card", () => {
  it("reads the card's name, line and picture, and links to the card", async () => {
    const client = gateway([
      { contactId: "contact_card", displayName: "Ada Example", description: "Head of AI", avatarRef: CARD_PICTURE },
    ]);
    render(<Tree client={client}><Probe /></Tree>);
    await waitFor(() => expect(screen.getByTestId("name")).toHaveTextContent("Ada Example"));
    expect(screen.getByTestId("line")).toHaveTextContent("Head of AI");
    expect(screen.getByTestId("picture").textContent).toContain(CARD_PICTURE);
    expect(screen.getByTestId("card")).toHaveTextContent("/manage/contacts?list=list_main&contact=contact_card");
    expect(client.request).toHaveBeenCalledWith("contacts.operator.get", {});
  });

  it("reads the card again when it changes", async () => {
    const client = gateway([
      { contactId: "contact_card", displayName: "Operator" },
      { contactId: "contact_card", displayName: "Ada Example", description: "Head of design" },
    ]);
    render(<Tree client={client}><Probe /></Tree>);
    await waitFor(() => expect(screen.getByTestId("name")).toHaveTextContent("Operator"));
    act(() => notifyOperatorCardChanged());
    await waitFor(() => expect(screen.getByTestId("name")).toHaveTextContent("Ada Example"));
    expect(screen.getByTestId("line")).toHaveTextContent("Head of design");
  });

  it("reads the card again when the runtime says it changed, and not for any other contact", async () => {
    const client = gateway([
      { contactId: "contact_card", displayName: "Operator" },
      { contactId: "contact_card", displayName: "Ada Example", avatarRef: CARD_PICTURE },
    ]);
    render(<Tree client={client}><Probe /></Tree>);
    await waitFor(() => expect(screen.getByTestId("name")).toHaveTextContent("Operator"));
    expect(client.request).toHaveBeenCalledTimes(1);

    act(() => client.emit("contacts.changed", { ids: ["contact_betsy"] }));
    await Promise.resolve();
    expect(client.request).toHaveBeenCalledTimes(1);

    // Renamed and given a picture by an agent, or in another tab.
    act(() => client.emit("contacts.changed", { ids: ["contact_betsy", "contact_card"] }));
    await waitFor(() => expect(screen.getByTestId("name")).toHaveTextContent("Ada Example"));
    expect(screen.getByTestId("picture").textContent).toContain(CARD_PICTURE);
    expect(client.request).toHaveBeenCalledTimes(2);
  });

  it("refuses a picture that is not this instance's own path", async () => {
    const client = gateway([{ contactId: "c", displayName: "Ada Example", avatarRef: "https://elsewhere.example/face.png" }]);
    render(<Tree client={client}><Probe /></Tree>);
    await waitFor(() => expect(screen.getByTestId("name")).toHaveTextContent("Ada Example"));
    expect(screen.getByTestId("picture")).toHaveTextContent("");
  });

  it("the person's entry on the app rail shows their name on hover on desktop, keeps first name in the drawer, and opens the panel", async () => {
    const client = gateway([{ contactId: "contact_card", displayName: "Ada Example", description: "Head of AI", avatarRef: CARD_PICTURE }]);
    const view = render(<Tree client={client}><nav data-app-rail="desktop"><SidebarRailCard presentation="desktop" /></nav></Tree>);
    const entry = await screen.findByRole("button", { name: "Ada, account" });
    expect(entry.querySelector("[data-app-rail-name]")).toBeNull();
    expect(entry).not.toHaveAttribute("title");
    expect(entry).toHaveAttribute("aria-haspopup", "dialog");
    expect(entry.querySelector("img")?.getAttribute("src")).toContain(CARD_PICTURE);
    fireEvent.keyDown(document, { key: "Tab" });
    act(() => entry.focus());
    expect(document.querySelector("[data-app-rail-label-text]")).toHaveTextContent(/^Ada Example$/);

    view.rerender(<Tree client={client}><nav data-app-rail="drawer"><SidebarRailCard presentation="drawer" /></nav></Tree>);
    const drawerEntry = await screen.findByRole("button", { name: "Ada, account" });
    expect(drawerEntry.querySelector("[data-app-rail-name]")).toHaveTextContent(/^Ada$/);
    expect(drawerEntry).not.toHaveAttribute("title");
    expect(drawerEntry).toHaveAttribute("aria-haspopup", "dialog");
  });
});

describe("Admin no longer edits the operator's profile", () => {
  // User shows the card itself with a button to it; Branding keeps the line.
  for (const [label, Page, linkName] of [
    ["Admin > User", AdminUser, "Open your contact card"],
    ["Admin > Branding", AdminSite, "Your name, picture and timezone are on your contact card"],
  ] as const) {
    it(`${label} has no profile fields and links to the operator's card`, async () => {
      const client = gateway([{ contactId: "contact_card", displayName: "Ada Example" }]);
      render(<Tree client={client}><Page /></Tree>);
      const link = await screen.findByRole("link", { name: linkName });
      await waitFor(() =>
        expect(link).toHaveAttribute("href", "/manage/contacts?list=list_main&contact=contact_card"),
      );
      expect(screen.queryByText("Your profile")).not.toBeInTheDocument();
      expect(screen.queryByLabelText("Avatar image file")).not.toBeInTheDocument();
      expect(screen.queryByPlaceholderText("Head of AI")).not.toBeInTheDocument();
    });
  }
});
