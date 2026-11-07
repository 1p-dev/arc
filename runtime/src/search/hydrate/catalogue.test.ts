import { describe, expect, it } from "vitest";
import type { Candidate } from "../context-search-candidates.js";
import { catalogueCandidates, mergeCatalogue } from "./catalogue.js";

function candidate(kind: Candidate["kind"], id: string, extra: Partial<Candidate> = {}): Candidate {
  return {
    kind,
    id,
    label: id,
    text: `${id}: about ${id}`,
    source: kind,
    sources: [kind],
    budgetSource: kind,
    ...extra,
  };
}

describe("the whole catalogue joins the candidates", () => {
  it("replaces the strands' skill and tool hits with the catalogue's rows, keeping the caller's exact flag", () => {
    const sent = [
      candidate("skill", "schedule-router", { exact: "name" }),
      candidate("tool", "cron"),
      candidate("note", "/notes/a.md:1-5"),
    ];
    const catalogue = [
      candidate("skill", "schedule-router"),
      candidate("skill", "telegram-bot"),
      candidate("tool", "cron"),
    ];
    const merged = mergeCatalogue(sent, catalogue);
    expect(merged.map((c) => c.id)).toEqual(["/notes/a.md:1-5", "schedule-router", "telegram-bot", "cron"]);
    expect(merged.find((c) => c.id === "schedule-router")?.exact).toBe("name");
    expect(merged.find((c) => c.id === "cron")?.exact).toBeUndefined();
  });

  it("keeps a skill the strands found that the catalogue does not list", () => {
    const sent = [candidate("skill", "workspace-only")];
    const merged = mergeCatalogue(sent, [candidate("skill", "telegram-bot")]);
    expect(merged.map((c) => c.id)).toEqual(["workspace-only", "telegram-bot"]);
  });

  it("leaves the candidates alone when the catalogue is empty", () => {
    const sent = [candidate("skill", "a"), candidate("chat", "agent:main:aa:x@1")];
    expect(mergeCatalogue(sent, [])).toEqual(sent);
  });

  it("builds candidates from catalogue rows with their summary as the judged text and their size", () => {
    const rows = [
      {
        provider: "skills",
        path: "/skills/telegram-bot/SKILL.md",
        snippet: "Telegram bots",
        rank: {
          name: "telegram-bot",
          description: "Telegram bots.",
          summary: "Sending to a Telegram bot.",
          sizeBytes: 6000,
        },
      },
      {
        provider: "tools",
        type: "player-one",
        path: "cron",
        snippet: "Schedule",
        rank: { name: "cron", description: "Schedule a recurring job.", sizeBytes: 3000 },
      },
    ];
    const built = catalogueCandidates(rows);
    expect(built.map((c) => [c.kind, c.id, c.sizeBytes])).toEqual([
      ["skill", "telegram-bot", 6000],
      ["tool", "cron", 3000],
    ]);
    expect(built[0].text).toContain("Sending to a Telegram bot.");
  });
});
