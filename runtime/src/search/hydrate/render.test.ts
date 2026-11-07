/**
 * The hydrated result in its order (sections/01-the-call.md, "What the result
 * holds"): the account line, the tools attached, the skills, the notes whole
 * or in part, the pointers with their sizes, the footer; and the one line
 * alone when nothing useful was found.
 */
import { describe, expect, it } from "vitest";
import type { HydrateAccount } from "./plan.js";
import { accountLine, formatSize, NOTHING_USEFUL_LINE, renderHydratedResult, type HydratedResult } from "./render.js";

const ACCOUNT: HydrateAccount = {
  candidateCount: 12,
  topProbability: 0.92,
  strongLeftForSize: 0,
  alreadyHad: 0,
  usedBytes: 9_000,
  aimBytes: 50_000,
};

function result(overrides: Partial<HydratedResult> = {}): HydratedResult {
  return {
    model: "jev-1",
    account: ACCOUNT,
    alreadyHad: [],
    attached: [],
    refused: [],
    skills: [],
    notes: [],
    pointers: [],
    footer: [],
    ...overrides,
  };
}

const FULL = result({
  attached: [{ name: "browser_locate", description: "Find the element to click." }],
  refused: [{ name: "gateway_admin", reason: "owner only" }],
  skills: [
    { name: "telegram-reports", probability: 0.91, body: "# Telegram reports\n\nSend the daily sales summary.\n" },
  ],
  notes: [
    {
      reference: "/space/memory/sales.md:3-9",
      probability: 0.84,
      space: "memory space sales, shared",
      text: "Sales close at six.",
    },
    {
      reference: "fold:docs guide/reports.md:1-400",
      probability: 0.75,
      text: "The report opens with the totals.",
      partial: true,
    },
  ],
  pointers: [
    { probability: 0.72, kind: "chat", id: "chat:main/aa/1", label: "Last week's summary", sizeBytes: 2_400 },
    { probability: 0.61, kind: "tool, needs tools_load", id: "sheets_read", label: "Read a sheet" },
  ],
  footer: ["Searched: fold:docs 3, full text 2.", "Not searched: fold:old (unreachable)."],
});

describe("renderHydratedResult", () => {
  it("puts the parts in the plan's order: account, tools, skills, notes, pointers, footer", () => {
    const text = renderHydratedResult(FULL);
    const order = [
      "Judged by jev-1, 12 candidates.",
      "## Tools attached",
      "## telegram-reports/SKILL.md",
      "## /space/memory/sales.md:3-9",
      "## fold:docs guide/reports.md:1-400",
      "## Also found",
      "Searched: fold:docs 3",
      "Not searched: fold:old",
    ].map((part) => text.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    expect(text.startsWith("Judged by jev-1, 12 candidates.\n")).toBe(true);
  });

  it("writes terse headers: tools one a line, a skill with its probability, a note with its space", () => {
    const text = renderHydratedResult(FULL);
    expect(text).toContain(
      "## Tools attached\n- browser_locate: Find the element to click.\n- gateway_admin: not attached, owner only",
    );
    expect(text).toContain(
      "## telegram-reports/SKILL.md (0.91)\n# Telegram reports\n\nSend the daily sales summary.\n\n",
    );
    expect(text).toContain("## /space/memory/sales.md:3-9 [memory space sales, shared] (0.84)\nSales close at six.");
  });

  it("says a partial note is its opening and that the rest is at the reference", () => {
    expect(renderHydratedResult(FULL)).toContain(
      "## fold:docs guide/reports.md:1-400 (0.75, opening; the rest is at the reference)\nThe report opens with the totals.",
    );
  });

  it("shows each pointer's size in kilobytes, and none when it is unknown", () => {
    const lines = renderHydratedResult(FULL).split("\n");
    const chat = lines.find((line) => line.includes("chat:main/aa/1"));
    const tool = lines.find((line) => line.includes("sheets_read"));
    expect(chat).toMatch(/^0\.72 {2}chat +chat:main\/aa\/1 +Last week's summary \(2 kB\)$/);
    expect(tool).toMatch(/Read a sheet$/);
  });

  it("shows a size alone when the label only repeats the id, and never zero", () => {
    const text = renderHydratedResult(
      result({ pointers: [{ probability: 0.8, kind: "file", id: "/w/a.md", label: "/w/a.md", sizeBytes: 300 }] }),
    );
    expect(text).toMatch(/\/w\/a\.md +\(1 kB\)$/m);
    expect(formatSize(300)).toBe("1 kB");
    expect(formatSize(12_600)).toBe("13 kB");
  });

  it("is the nothing-useful line alone, with the footer, when nothing was found to judge", () => {
    const text = renderHydratedResult(
      result({
        model: "nothing",
        account: { ...ACCOUNT, candidateCount: 0, topProbability: null },
        footer: ["Searched: fold:docs 0."],
      }),
    );
    expect(text).toBe(`${NOTHING_USEFUL_LINE} Nothing was found to judge.\n\nSearched: fold:docs 0.`);
  });

  it("is the nothing-useful line with the account when nothing judged was worth returning", () => {
    const text = renderHydratedResult(result({ account: { ...ACCOUNT, topProbability: 0.31 } }));
    expect(text).toBe(
      `${NOTHING_USEFUL_LINE} Judged by jev-1, 12 candidates; probabilities were low overall (best 0.31).`,
    );
  });

  it("does not call a set the session already holds nothing useful", () => {
    const text = renderHydratedResult(result({ alreadyHad: ["telegram-reports", "browser_locate"] }));
    expect(text).not.toContain(NOTHING_USEFUL_LINE);
    expect(text).toBe(
      "Judged by jev-1, 12 candidates; already loaded this session, so left out: telegram-reports, browser_locate.",
    );
  });
});

describe("accountLine", () => {
  it("says the best was under the bar that loads anything", () => {
    expect(accountLine(result({ account: { ...ACCOUNT, topProbability: 0.63 } }))).toBe(
      "Judged by jev-1, 12 candidates; the best scored 0.63, under the 0.70 needed to load anything.",
    );
  });

  it("uses the bands it is given", () => {
    const line = accountLine(
      result({ account: { ...ACCOUNT, topProbability: 0.63 }, thresholds: { upper: 0.6, lower: 0.4 } }),
    );
    expect(line).toBe("Judged by jev-1, 12 candidates.");
  });

  it("says what strong was left out for size, with the bytes used against the aim", () => {
    expect(accountLine(result({ account: { ...ACCOUNT, strongLeftForSize: 1, usedBytes: 49_200 } }))).toBe(
      "Judged by jev-1, 12 candidates; 1 strong item was left as a pointer for size (49 kB used of a 50 kB aim).",
    );
    expect(accountLine(result({ account: { ...ACCOUNT, strongLeftForSize: 2 } }))).toContain(
      "2 strong items were left as pointers for size",
    );
  });

  it("names a group whose judge did not answer", () => {
    expect(accountLine(result({ unjudged: [{ group: "memory", reason: "timed out" }] }))).toBe(
      "Judged by jev-1, 12 candidates; memory went unjudged (timed out).",
    );
  });

  it("says nothing was judged when no probability came back", () => {
    expect(accountLine(result({ account: { ...ACCOUNT, topProbability: null } }))).toBe(
      "Judged by jev-1, 12 candidates; nothing was judged.",
    );
  });
});
