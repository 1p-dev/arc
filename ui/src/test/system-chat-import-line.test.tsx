/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

// The line at the top of an imported chat (operator, 2026-11-12): where the
// chat came from and when, in the person's words. The entry's text is the
// agent's and is never shown.

const MODEL_TEXT =
  "[System message] This chat was imported from ChatGPT on 2026-11-12. The replies before this point were written by ChatGPT, not by you; carry the conversation on from here.";

function day(date: Date): string {
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

describe("SystemNoticeCard chat-import", () => {
  it("says where the chat came from and when, from the entry's data", () => {
    const importedAt = Date.parse("2026-11-12T09:30:00Z");
    render(
      <SystemNoticeCard
        system={{ type: "chat-import", severity: "info", data: { source: "ChatGPT", importedAt } }}
        text={MODEL_TEXT}
      />,
    );
    const line = screen.getByTestId("chat-import-line");
    expect(line.textContent).toBe(`Imported from ChatGPT on ${day(new Date(importedAt))}`);
    expect(screen.queryByText(/not by you/)).toBeNull();
  });

  it("reads the day from the runtime's sentence for an entry written before the data carried it", () => {
    render(<SystemNoticeCard system={{ type: "chat-import", severity: "info", data: { source: "Claude" } }} text={MODEL_TEXT} />);
    expect(screen.getByTestId("chat-import-line").textContent).toBe(
      `Imported from Claude on ${day(new Date(2026, 10, 12))}`,
    );
  });

  it("still says the chat was imported when the entry names neither", () => {
    render(<SystemNoticeCard system={{ type: "chat-import", severity: "info" }} text="[System message] something else" />);
    expect(screen.getByTestId("chat-import-line").textContent).toBe("Imported from another assistant");
  });

  it("draws the source as text, never as markup", () => {
    render(
      <SystemNoticeCard
        system={{ type: "chat-import", severity: "info", data: { source: "<img src=x onerror=alert(1)>" } }}
        text=""
      />,
    );
    const line = screen.getByTestId("chat-import-line");
    expect(line.querySelector("img")).toBeNull();
    expect(line.textContent).toContain("<img src=x onerror=alert(1)>");
  });
});
