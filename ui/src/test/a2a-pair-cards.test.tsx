/** @vitest-environment jsdom */

import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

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
    const text = "Nordvik asked to use Researcher. Open Connections to review it and enter the code they send you.";
    renderCard("a2a-pair-requested", text, { requestId: "req_in", direction: "export" });

    const card = screen.getByRole("status");
    expect(card).toHaveAttribute("data-a2a-pair-card", "requested");
    expect(card).toHaveTextContent(text);
    expect(within(card).getByRole("link", { name: "Open Connections" })).toHaveAttribute(
      "href",
      "/admin/connections?request=req_in",
    );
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
    expect(screen.getByRole("link", { name: "Open Connections" })).toHaveAttribute(
      "href",
      "/admin/connections?grant=grant_1",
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
    expect(screen.getByRole("link", { name: "Open Connections" })).toHaveAttribute(
      "href",
      "/admin/connections",
    );
  });
});
