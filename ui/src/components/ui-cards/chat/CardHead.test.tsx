/** @vitest-environment jsdom */
/**
 * The head over a composed card (CardHead.tsx): its line takes inline Markdown as a form's description does (recipes
 * batch 2, L), reached lazily from the card chunk so the chat page carries nothing new.
 */
import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CardHead } from "./CardHead";

describe("CardHead", () => {
  it("draws the line's bold, code and allowed links, and keeps its words while the renderer loads", async () => {
    const { container } = render(<CardHead head={{ title: "Archive the old list?", summary: "**1,204 subscribers** in `old-list`, see [the policy](https://example.org/policy)" }} />);
    const line = container.querySelector(".uc-head-sub") as HTMLElement;
    expect(line.textContent).toBe("1,204 subscribers in old-list, see the policy");
    await waitFor(() => expect(line.querySelector("strong")?.textContent).toBe("1,204 subscribers"), { timeout: 15_000 });
    expect(line.querySelector("code")?.textContent).toBe("old-list");
    expect(screen.getByRole("link", { name: "the policy" })).toHaveAttribute("href", "https://example.org/policy");
    expect(line.querySelector("p")).toBeNull();
  });

  it("draws a plain line as it is, a link with a refused scheme as its words", async () => {
    const { container } = render(<CardHead head={{ title: "Stays", summary: "Fri 17 to Mon 20 Oct · 1 room" }} />);
    expect(container.querySelector(".uc-head-sub")?.textContent).toBe("Fri 17 to Mon 20 Oct · 1 room");
    const refused = render(<CardHead head={{ title: null, summary: "[open](javascript:alert(1))" }} />);
    await waitFor(() => expect(refused.container.querySelector(".uc-head-sub span")).not.toBeNull(), { timeout: 15_000 });
    expect(refused.container.querySelector(".uc-head-sub a")).toBeNull();
  });
});
