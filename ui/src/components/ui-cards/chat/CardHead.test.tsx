/** @vitest-environment jsdom */
/**
 * The head over a composed card (CardHead.tsx): its line takes inline Markdown as a form's description does (recipes
 * batch 2, L), reached lazily from the card chunk so the chat page carries nothing new.
 */
import fs from "node:fs";
import path from "node:path";
import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import AnsweredTag from "../components/AnsweredTag";
import { host } from "../components/test-host";
import { CardHead } from "./CardHead";

/** chat.css's top-level rules as `{ selector, body }`, comments taken out. */
function chatRules(): Array<{ selector: string; body: string }> {
  const text = fs.readFileSync(path.resolve(__dirname, "../styles/chat.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({ selector: match[1].trim(), body: match[2] }));
}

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

  // Operator, 2026-11-07: an answered email card (its title hidden) drew its summary's last word against the tag's tick.
  it("keeps the answered tag's own room at its top end: an unseen copy of the tag, which the text wraps before", () => {
    const tag = <AnsweredTag {...host({ id: "answered-room" })} ghost text="Changes asked" />;
    const { container } = render(<CardHead head={{ title: null, summary: "No changes received yet. Edit the fields, or tell me what you want changed." }} room={tag} />);
    const head = container.querySelector('[data-ui-cards="head"]') as HTMLElement;
    const room = head.firstElementChild as HTMLElement;
    expect(room).toHaveClass("uc-head-room");
    // Its word drawn by the stylesheet, so the page's words hold the tag's once.
    expect(room.querySelector("[data-word]")).toHaveAttribute("data-word", "Changes asked");
    expect(room).not.toHaveTextContent("Changes asked");
    // Unseen and unheard: no tag a screen reader or the focus can take, and no button.
    expect(room.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(room.querySelector('[data-view="AnsweredTag"]')).toBeNull();
    expect(room.querySelector("button")).toBeNull();
    // As wide as the tag: the same parts, its round × drawn as a span of the button's own class.
    expect(room.querySelector(".uc-answered .uc-answered-change")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Change answer" })).toBeNull();
  });

  it("keeps room for the icon that shows the card somewhere else, alone and after the tag's, and none where there is no icon", () => {
    const rooms = (props: Partial<Parameters<typeof CardHead>[0]>) => {
      const { container } = render(<CardHead head={{ title: "Stays", summary: null }} {...props} />);
      return [...container.querySelectorAll(".uc-head-room > *")].map((part) => part.className);
    };
    const tag = <AnsweredTag {...host({ id: "answered-room" })} ghost text="Answered" />;
    expect(rooms({})).toEqual([]);
    expect(rooms({ iconRoom: true })).toEqual(["uc-place-room"]);
    expect(rooms({ iconRoom: true, room: tag })).toEqual(["uc-answered", "uc-place-room"]);
  });

  it("floats the room at the head's top end with the usual gap, the head holding it; no fixed width is kept for the tag", () => {
    const rules = chatRules();
    const body = (selector: string) => rules.find((rule) => rule.selector === selector)?.body ?? "";
    expect(body(".ui-card .uc-head-room")).toMatch(/float:\s*right/);
    expect(body(".ui-card .uc-head-room")).toMatch(/margin-inline-start:\s*12px/);
    expect(body(".ui-card .uc-head-room")).toMatch(/visibility:\s*hidden/);
    expect(body(".ui-card .uc-head:has(> .uc-head-room)")).toMatch(/display:\s*flow-root/);
    expect(body(".ui-card .uc-head-room [data-word]::after")).toMatch(/content:\s*attr\(data-word\)/);
    // The fixed room (112 px) was narrower than "Changes asked": the head no longer takes it.
    expect(rules.filter((rule) => /padding-inline-end/.test(rule.body) && /\.uc-head\b(?!-)/.test(rule.selector))).toEqual([]);
  });
});
