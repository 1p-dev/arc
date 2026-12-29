/** @vitest-environment jsdom */

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { INBOX_ICON } from "@/components/nav/nav-tree";
import { NEW_CHAT_TITLE } from "@/components/session-helpers";
import { ChatRowBody, type ChatRowBodyProps } from "@/components/sidebar/recent-chats/ChatRowBody";
import { chatRowTime } from "@/components/sidebar/recent-chats/chat-row-time";
import { dateLabel } from "@/components/sidebar/recent-chats/session-rows";
import { getProjectInitialsColor } from "@/lib/project-avatar";

afterEach(cleanup);

const KEY = "agent:nova:aa:tides";
function draw(props: Partial<ChatRowBodyProps> = {}) {
  render(<button type="button"><ChatRowBody sessionKey={KEY} title="Tide tables" agentName="Nova" {...props} /></button>);
  const row = screen.getByRole("button");
  const part = (name: string) => row.querySelector<HTMLElement>(`[data-sidebar-chat-${name}]`);
  return { row, part, picture: row.querySelector<HTMLElement>("[data-entry-picture]")! };
}

describe("a chat's two-line row", () => {
  it("names the agent before the start of its last reply", () => {
    const { part } = draw({ lastReply: "High water is at nine." });
    expect(part("line-two")).toHaveTextContent("Nova: High water is at nine.");
    // Beside a reply the name is cut first.
    expect(part("agent")).toHaveClass("max-w-[35%]", "truncate");
    // The colon is cut with the name, so it never stands apart from the "…".
    expect(part("agent")?.textContent).toBe("Nova:");
  });

  it("is the agent's name alone with no reply, and the reply alone when the agent is gone", () => {
    const { part } = draw({ lastReply: null });
    expect(part("line-two")?.textContent).toBe("Nova");
    expect(part("agent")).not.toHaveClass("max-w-[35%]");
    cleanup();
    expect(draw({ agentName: undefined, lastReply: "Done." }).part("line-two")?.textContent).toBe("Done.");
  });

  it("has the title's letters, in a colour that outlives a rename", () => {
    const { picture } = draw();
    expect(picture).toHaveTextContent("TT");
    expect(picture).toHaveClass("h-10", "w-10", "rounded-full", ...getProjectInitialsColor(KEY).split(" "));
    cleanup();
    expect(draw({ title: "Harbour walk" }).picture).toHaveClass(...getProjectInitialsColor(KEY).split(" "));
  });

  it("takes the agent's letters while the chat has no title of its own", () => {
    expect(draw({ title: NEW_CHAT_TITLE }).picture).toHaveTextContent("NO");
  });

  it("shows the mark in the count's place when the chat waits for the person, and says both", () => {
    const { container: iconBox } = render(<INBOX_ICON />);
    const expectedSvg = iconBox.querySelector("svg")?.innerHTML;
    cleanup();
    const { row, part } = draw({ needsYou: true, unreadCount: 3 });
    const mark = part("needs-you");
    expect(mark).not.toBeNull();
    expect(mark).not.toHaveTextContent("!");
    expect(mark?.querySelector("svg")?.innerHTML).toBe(expectedSvg);
    expect(part("unread-badge")).toBeNull();
    expect(row).toHaveAccessibleName(/^Tide tables ?, needs you/);
    expect(within(row).getByText("3 unread agent messages")).toHaveClass("sr-only");
  });

  it("shows the count when nothing waits, and neither on a read chat", () => {
    expect(draw({ unreadCount: 3 }).part("unread-badge")).toHaveTextContent("3");
    cleanup();
    const { part } = draw();
    expect(part("unread-badge")).toBeNull();
    expect(part("needs-you")).toBeNull();
  });
});

describe("chatRowTime", () => {
  const now = new Date(2026, 11, 23, 15, 0).getTime();
  const at = (day: number, hour = 9, minute = 5) => new Date(2026, 11, day, hour, minute).getTime();

  it("is the clock today, the weekday within the week, then the date", () => {
    expect(chatRowTime(at(23), now)).toBe("09:05");
    expect(chatRowTime(at(22, 23, 59), now)).toBe("Tue");
    expect(chatRowTime(at(17), now)).toBe("Thu");
    // A week ago has today's weekday.
    expect(chatRowTime(at(16), now)).toBe("Dec 16");
  });

  it("is a clock exactly under the Today heading", () => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    for (const time of [start.getTime(), start.getTime() - 1]) {
      expect(/^\d\d:\d\d$/.test(chatRowTime(time))).toBe(dateLabel(time) === "Today");
    }
  });

  it("is nothing for a chat with no time", () => {
    expect(chatRowTime(null, now)).toBe("");
  });
});
