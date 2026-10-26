/** @vitest-environment jsdom */

import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { a2aPairCardTab } from "@/components/chat/A2aPairCard";
import {
  CONNECTIONS_BASE_PATH,
  CONNECTIONS_DEFAULT_TAB,
  CONNECTIONS_TAB_SLUGS,
  tabForHighlight,
  type ConnectionsTab,
} from "@/components/connections/tabs";
import { tabRoutePath } from "@/lib/tab-routes";

const routeFor = (tab: ConnectionsTab) =>
  tabRoutePath(CONNECTIONS_BASE_PATH, CONNECTIONS_DEFAULT_TAB, tab, CONNECTIONS_TAB_SLUGS);

/**
 * The three pairing cards in chat.
 *
 * Two properties matter more than the pixels. The card carries safe facts and
 * an id and never a code, so there must be nothing on it that could take one;
 * and its sentence is the runtime's, rendered as given, so the card must not be
 * paraphrasing what the runtime said.
 */

afterEach(cleanup);

function renderCard(type: string, text: string, data?: Record<string, unknown>) {
  return render(
    <MemoryRouter>
      <SystemNoticeCard system={{ type, severity: "info", data }} text={text} />
    </MemoryRouter>,
  );
}

describe("a2a pairing cards", () => {
  it("shows a request with the runtime's words and a way to the page", () => {
    const text = "Nordvik asked to use Researcher. Open Sharing to review it and enter the code they send you.";
    renderCard("a2a-pair-requested", text, { requestId: "req_in", direction: "export" });

    const card = screen.getByRole("status");
    expect(card).toHaveAttribute("data-a2a-pair-card", "requested");
    expect(card).toHaveTextContent(text);
    // A request somebody made of us is answered on the Requests tab, so the
    // button goes to that tab, by the page's own address for it.
    expect(within(card).getByRole("link", { name: "Open Requests" })).toHaveAttribute(
      "href",
      `${routeFor("requests")}?request=req_in`,
    );
    expect(routeFor("requests")).toBe("/admin/agent-sharing/requests");
  });

  it("sends a request THIS installation made to Pairing, where its row is", () => {
    renderCard("a2a-pair-requested", "Access to Researcher on Nordvik has been requested.", {
      requestId: "req_out",
      direction: "import",
    });
    expect(screen.getByRole("link", { name: "Open Pairing" })).toHaveAttribute(
      "href",
      `${routeFor("pairing")}?request=req_out`,
    );
  });

  it("agrees with the page about which tab holds a row, for every kind and direction", () => {
    // The page answers the same question from its loaded lists
    // (`tabForHighlight`); the card answers it from the notice. Two answers to
    // one question have to be the same answer.
    const incoming = { requestId: "r", holdsCode: false } as never;
    const outgoing = { requestId: "r", holdsCode: true } as never;
    expect(a2aPairCardTab("requested", "export")).toBe(tabForHighlight({ requests: [incoming], grants: [] }, { request: "r" }));
    expect(a2aPairCardTab("requested", "import")).toBe(tabForHighlight({ requests: [outgoing], grants: [] }, { request: "r" }));
    for (const kind of ["approved", "revoked"] as const) {
      for (const direction of ["export", "import"] as const) {
        const grant = { grantId: "g", direction } as never;
        expect(a2aPairCardTab(kind, direction)).toBe(tabForHighlight({ requests: [], grants: [grant] }, { grant: "g" }));
      }
    }
    // No direction on an older entry: the card names no tab and the page finds it.
    expect(a2aPairCardTab("requested", undefined)).toBeNull();
  });

  it("offers no way to enter a code", () => {
    renderCard("a2a-pair-requested", "Nordvik asked to use Researcher.", { requestId: "req_in" });

    const card = screen.getByRole("status");
    expect(within(card).queryByRole("textbox")).toBeNull();
    expect(within(card).queryByRole("button")).toBeNull();
  });

  it("carries a grant id on the approved and revoked cards", () => {
    renderCard("a2a-pair-approved", "Nordvik can now use Researcher.", {
      grantId: "grant_1",
      direction: "export",
    });
    // Both directions of approval are on Pairing since the sharing round.
    expect(screen.getByRole("link", { name: "Open Pairing" })).toHaveAttribute(
      "href",
      `${routeFor("pairing")}?grant=grant_1`,
    );
    cleanup();

    renderCard("a2a-pair-revoked", "Nordvik can no longer use Researcher.", {
      grantId: "grant_1",
      direction: "export",
    });
    const card = screen.getByRole("status");
    expect(card).toHaveAttribute("data-a2a-pair-card", "revoked");
    expect(card).toHaveTextContent("Nordvik can no longer use Researcher.");
  });

  it("control: a type with no branch of its own draws nothing", () => {
    // Proves the three cases above are reached by their type rather than by
    // some generic fallback that would render any system entry.
    const { container } = renderCard("a2a-pair-imagined", "Should not be drawn.", {});
    expect(container).toBeEmptyDOMElement();
  });

  it("still links to the page when the entry carries no id", () => {
    // Wire data: a card written by an older build, or one whose data was lost,
    // must not render a dead button or throw.
    renderCard("a2a-pair-approved", "A connection was approved.", {});
    expect(screen.getByRole("link", { name: "Open Sharing" })).toHaveAttribute("href", CONNECTIONS_BASE_PATH);
  });
});
