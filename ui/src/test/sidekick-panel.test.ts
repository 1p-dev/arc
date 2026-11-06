// The pure parts of the side panel: which agents get a chip, how one agent's
// chats are split and dated, the face the panel wears, what it remembers
// between openings, and the fragment the pin writes for the shell to read
// (private-repo/1p/plans/sidekick/sections/24-side-panel.md).

import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SIDEKICK_PANEL_STATE,
  readSidekickPanelState,
  sidekickAgentChips,
  sidekickFontStack,
  sidekickHashCloses,
  sidekickHashPinned,
  sidekickHashWithClose,
  sidekickHashWithPinned,
  sidekickRelativeTime,
  sidekickStorageKey,
  SIDEKICK_SITE_FONT_STACK,
  writeSidekickPanelState,
} from "@/lib/sidekick-panel";

const HOUR = 3_600_000;
const NOW = new Date("2026-09-11T12:00:00").getTime();

function agent(id: string, name = id) {
  return { id, name, isDefault: false };
}

describe("sidekickAgentChips", () => {
  const agents = [agent("mai"), agent("dina"), agent("nora"), agent("main", "Player One")];

  it("ranks by the site's own recency algorithm, most recent first", () => {
    const chips = sidekickAgentChips(
      agents,
      {
        nora: { count: 1, lastUsedAt: NOW - HOUR },
        dina: { count: 1, lastUsedAt: NOW - 10 * HOUR },
        mai: { count: 1, lastUsedAt: NOW - 100 * HOUR },
      },
      null,
    );
    // `main` is pinned to the front by rankAgentsByUsage on every surface, so
    // the panel shows what the agent selector and the agents page show.
    expect(chips.map((chip) => chip.id)).toEqual(["main", "nora", "dina", "mai"]);
  });

  it("leaves the open agent out: the row is shortcuts to the others", () => {
    const chips = sidekickAgentChips(agents, {}, "nora");
    expect(chips.map((chip) => chip.id)).toEqual(["main", "dina", "mai"]);
  });

  it("ignores an agent that is no longer in the list", () => {
    expect(sidekickAgentChips(agents, {}, "gone").map((chip) => chip.id)).toEqual([
      "main",
      "dina",
      "mai",
      "nora",
    ]);
  });

  it("shows five faces and no more, which is what the 320 px bar holds", () => {
    // The names moved into the hover popup (operator, 2026-09-13), so the bar
    // fits five overlapping faces plus the "+" where it fitted three chips.
    const many = [...agents, agent("bay"), agent("zoe"), agent("ines")];
    expect(sidekickAgentChips(many, {}, "ines").map((chip) => chip.id)).toEqual([
      
      "main",
      "bay",
      "dina",
      "mai",
      "nora",
    ]);
  });

  it("never asks for more chips than there are agents", () => {
    expect(sidekickAgentChips([agent("mai")], {}, null)).toHaveLength(1);
    // The open agent is never a shortcut, so alone it leaves the row empty.
    expect(sidekickAgentChips([agent("mai")], {}, "mai")).toHaveLength(0);
  });
});

describe("sidekickRelativeTime", () => {
  it("reads minutes, then hours, then the day, then the date", () => {
    expect(sidekickRelativeTime(NOW - 30_000, NOW)).toBe("now");
    expect(sidekickRelativeTime(NOW - 2 * 60_000, NOW)).toBe("2m");
    expect(sidekickRelativeTime(NOW - 18 * 60_000, NOW)).toBe("18m");
    expect(sidekickRelativeTime(NOW - HOUR, NOW)).toBe("1h");
    expect(sidekickRelativeTime(NOW - 3 * HOUR, NOW)).toBe("3h");
  });

  it("counts calendar days, so last night reads Yesterday", () => {
    // 11pm the night before, seen at midday: 13 hours, but yesterday.
    const lastNight = new Date("2026-09-10T23:00:00").getTime();
    expect(sidekickRelativeTime(lastNight, NOW)).toBe("Yesterday");
  });

  it("names the weekday inside a week and the date beyond it", () => {
    expect(sidekickRelativeTime(new Date("2026-09-07T10:00:00").getTime(), NOW)).toBe("Mon");
    expect(sidekickRelativeTime(new Date("2026-09-03T10:00:00").getTime(), NOW)).toBe("3 Sep");
    expect(sidekickRelativeTime(new Date("2025-12-03T10:00:00").getTime(), NOW)).toBe("3 Dec 2025");
  });

  it("says nothing about a chat with no timestamp", () => {
    expect(sidekickRelativeTime(null, NOW)).toBe("");
  });
});

describe("sidekickFontStack", () => {
  it("follows the operating system the URL reports", () => {
    expect(sidekickFontStack("macOS", "os")).toContain("-apple-system");
    expect(sidekickFontStack("Darwin 24", "os")).toContain("SF Pro Text");
    expect(sidekickFontStack("Windows", "os")).toContain("Segoe UI");
  });

  it("falls back to the site's own face rather than guessing", () => {
    expect(sidekickFontStack("Plan 9", "os")).toBe(SIDEKICK_SITE_FONT_STACK);
    expect(sidekickFontStack(undefined, "os")).toBe(SIDEKICK_SITE_FONT_STACK);
  });

  it("goes back to Inter when the operator asks for it", () => {
    expect(sidekickFontStack("Windows", "inter")).toBe(SIDEKICK_SITE_FONT_STACK);
    expect(sidekickFontStack("macOS", "inter")).toBe(SIDEKICK_SITE_FONT_STACK);
  });
});

describe("what the panel remembers", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("keeps the last agent, the last chat and the font per surface", () => {
    writeSidekickPanelState("sidekick-desktop", { agentId: "mai", sessionKey: "agent:mai:aa:1" });
    writeSidekickPanelState("sidekick-desktop", { font: "inter" });
    expect(readSidekickPanelState("sidekick-desktop")).toEqual({
      agentId: "mai",
      sessionKey: "agent:mai:aa:1",
      font: "inter",
      pinned: false,
    });
    // A second surface has its own slot: one person can have the desktop panel
    // and the extension's open at once.
    expect(readSidekickPanelState("sidekick-browser")).toEqual(DEFAULT_SIDEKICK_PANEL_STATE);
    expect(sidekickStorageKey(null)).toBe("aa:sidekickPanel:unknown");
  });

  it("survives junk in storage", () => {
    localStorage.setItem(sidekickStorageKey("sidekick-desktop"), "{{{");
    expect(readSidekickPanelState("sidekick-desktop")).toEqual(DEFAULT_SIDEKICK_PANEL_STATE);
    localStorage.setItem(sidekickStorageKey("sidekick-desktop"), JSON.stringify({ agentId: 7, font: "x" }));
    expect(readSidekickPanelState("sidekick-desktop")).toEqual(DEFAULT_SIDEKICK_PANEL_STATE);
  });
});

// The pin is state the PAGE holds and the SHELL has to honour, so it is
// mirrored into the page URL's fragment -- the one channel both shells already
// watch. The exact token matters: they match `pinned`, not `pinned=`.
describe("the pin's fragment", () => {
  it("adds and removes the token", () => {
    expect(sidekickHashWithPinned("", true)).toBe("#pinned");
    expect(sidekickHashWithPinned("#pinned", false)).toBe("");
    expect(sidekickHashWithPinned("#pinned", true)).toBe("#pinned");
    expect(sidekickHashWithPinned("", false)).toBe("");
  });

  it("leaves anything else in the fragment exactly as it was", () => {
    expect(sidekickHashWithPinned("#section-3", true)).toBe("#section-3&pinned");
    expect(sidekickHashWithPinned("#section-3&pinned", false)).toBe("#section-3");
    expect(sidekickHashWithPinned("#a&b", true)).toBe("#a&b&pinned");
  });

  it("leaves no bare `#` behind, which would read as a change on every stamp", () => {
    expect(sidekickHashWithPinned("#", false)).toBe("");
    expect(sidekickHashWithPinned("#&", false)).toBe("");
  });

  it("reads its own writing back, with or without the leading hash", () => {
    expect(sidekickHashPinned("#pinned")).toBe(true);
    expect(sidekickHashPinned("pinned")).toBe(true);
    expect(sidekickHashPinned("#section-3&pinned")).toBe(true);
    expect(sidekickHashPinned("#section-3")).toBe(false);
    expect(sidekickHashPinned("")).toBe(false);
    // The shells match the token, so a query-shaped spelling is not it.
    expect(sidekickHashPinned("#pinned=1")).toBe(false);
    expect(sidekickHashPinned("#unpinned")).toBe(false);
  });

  it("is remembered per surface, beside the font", () => {
    expect(readSidekickPanelState("sidekick-desktop").pinned).toBe(false);
    writeSidekickPanelState("sidekick-desktop", { pinned: true });
    expect(readSidekickPanelState("sidekick-desktop").pinned).toBe(true);
    // Another surface keeps its own answer.
    expect(readSidekickPanelState("sidekick-browser").pinned).toBe(false);
  });
});

describe("the close request on the address", () => {
  it("adds and removes the token beside whatever else is there", () => {
    expect(sidekickHashWithClose("", true)).toBe("#close");
    expect(sidekickHashWithClose("#pinned", true)).toBe("#pinned&close");
    expect(sidekickHashWithClose("#pinned&close", false)).toBe("#pinned");
    expect(sidekickHashWithClose("#close", false)).toBe("");
  });

  it("reads the token as a whole part", () => {
    expect(sidekickHashCloses("#close")).toBe(true);
    expect(sidekickHashCloses("#pinned&close")).toBe(true);
    expect(sidekickHashCloses("#closed")).toBe(false);
    expect(sidekickHashCloses("")).toBe(false);
  });
});
