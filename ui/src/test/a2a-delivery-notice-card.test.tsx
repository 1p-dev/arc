/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

/**
 * What the chat says about a message to another installation that will not be
 * answered.
 *
 * The runtime's entry text carries its own detail after a colon, which can be a
 * socket error, a machine token or an address. The line a person reads is chosen
 * from the STATE and the detail never reaches the screen. Transcripts written
 * before the two middle states were retired still hold them, and must read as
 * nothing rather than as raw text or a crash.
 */

afterEach(cleanup);

const RUNTIME_TEXT =
  "That message did not reach the other instance: peer_unreachable connect ECONNREFUSED 10.0.0.7:443 grant_4f1c";

function renderEntry(data: Record<string, unknown> | undefined, text = RUNTIME_TEXT) {
  return render(
    <MemoryRouter>
      <SystemNoticeCard system={{ type: "a2a-delivery-failed", severity: "warn", data }} text={text} />
    </MemoryRouter>,
  );
}

describe("a message to another installation that will not be answered", () => {
  it("says it did not go through, in a person's words", () => {
    renderEntry({ a2aDelivery: "failed" });
    expect(screen.getByRole("status")).toHaveTextContent("That message did not go through to the other installation.");
  });

  it("says when nothing could be established", () => {
    renderEntry({ a2aDelivery: "unknown" }, "Whether that message arrived cannot be established: no task handle");
    expect(screen.getByRole("status")).toHaveTextContent(
      "Player One could not confirm that message reached the other installation.",
    );
  });

  it("never shows the runtime's detail: no token, no address, no id", () => {
    const { container } = renderEntry({ a2aDelivery: "failed" });
    for (const leak of ["peer_unreachable", "ECONNREFUSED", "10.0.0.7", "grant_4f1c", "instance:"]) {
      expect(container.textContent).not.toContain(leak);
    }
  });

  it("draws nothing for the two retired states an old transcript still holds", () => {
    for (const a2aDelivery of ["pending", "recovered"]) {
      const { container } = renderEntry({ a2aDelivery });
      expect(container).toBeEmptyDOMElement();
      cleanup();
    }
  });

  it("draws nothing, and does not throw, for data that will not read", () => {
    for (const data of [undefined, {}, { a2aDelivery: { state: "failed" } }, { a2aDelivery: 7 }, { a2aDelivery: "later" }]) {
      const { container } = renderEntry(data as Record<string, unknown> | undefined);
      expect(container).toBeEmptyDOMElement();
      cleanup();
    }
  });

  it("control: the sentence belongs to this entry type, not to any entry carrying the field", () => {
    const { container } = render(
      <MemoryRouter>
        <SystemNoticeCard system={{ type: "a2a-imagined", severity: "warn", data: { a2aDelivery: "failed" } }} text="x" />
      </MemoryRouter>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
