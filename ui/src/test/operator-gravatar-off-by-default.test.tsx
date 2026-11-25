/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The operator's Gravatar is off unless they turn it on (A-1125-41, Frank
 * 25 Nov 2026: "gravatar yes"). Off, nothing names gravatar.com: no URL is
 * built, so no picture asks for one, and their face is the card's picture or
 * their initials. The switch on Admin > User writes the card.
 */

vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));

import { SidebarUserCard } from "@/components/sidebar/SidebarUserCard";
import { TooltipProvider } from "@/components/ui/tooltip";
import { OperatorIdentityProvider, useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { GatewayContext } from "@/gateway/store";
import AdminUser from "@/pages/admin/AdminUser";

const EMAIL_NAME = "ada@example.com";

function gateway(gravatar: boolean | undefined) {
  const request = vi.fn((method: string, params?: Record<string, unknown>) => {
    if (method === "contacts.operator.get") {
      return Promise.resolve({
        ok: true,
        payload: {
          identity: { contactId: "contact_card", displayName: EMAIL_NAME },
          ...(gravatar === undefined ? {} : { gravatar }),
        },
      });
    }
    if (method === "contacts.update") return Promise.resolve({ ok: true, payload: { contact: { id: params?.id } } });
    throw new Error(`Unexpected request ${method}`);
  });
  return {
    status: "connected",
    error: null,
    httpBaseUrl: "",
    onStatus: () => () => undefined,
    request,
    on: () => () => undefined,
  };
}

function Probe() {
  const operator = useOperatorIdentity();
  return (
    <span data-testid="probe" data-ready={String(operator.ready)}>
      {operator.gravatarUrl ?? "none"}
    </span>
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

function gravatarSources(): string[] {
  return Array.from(document.querySelectorAll("img"))
    .map((img) => img.getAttribute("src") ?? "")
    .filter((src) => src.includes("gravatar.com"));
}

afterEach(cleanup);

describe("the operator's Gravatar is off by default (A-1125-41)", () => {
  for (const [label, stored] of [
    ["never set", undefined],
    ["turned off", false],
  ] as const) {
    it(`builds no Gravatar URL and draws none when it is ${label}, though the name is an email`, async () => {
      const client = gateway(stored);
      render(
        <Tree client={client}>
          <Probe />
          <SidebarUserCard />
          <AdminUser />
        </Tree>,
      );
      await waitFor(() => expect(screen.getByTestId("probe")).toHaveAttribute("data-ready", "true"));
      // Give the hash effect its turn; it must not produce a URL.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.getByTestId("probe")).toHaveTextContent("none");
      expect(gravatarSources()).toEqual([]);
    });
  }

  it("uses the Gravatar once the operator turned it on", async () => {
    render(
      <Tree client={gateway(true)}>
        <Probe />
      </Tree>,
    );
    await waitFor(() => expect(screen.getByTestId("probe").textContent).toMatch(/^https:\/\/gravatar\.com\/avatar\//));
  });

  it("the switch on Admin > User writes the card", async () => {
    const client = gateway(undefined);
    render(
      <Tree client={client}>
        <Probe />
        <AdminUser />
      </Tree>,
    );
    await waitFor(() => expect(screen.getByTestId("probe")).toHaveAttribute("data-ready", "true"));
    const toggle = screen.getByRole("switch", { name: "Use my Gravatar" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(client.request).toHaveBeenCalledWith("contacts.update", { id: "contact_card", gravatar: true }),
    );
  });
});
