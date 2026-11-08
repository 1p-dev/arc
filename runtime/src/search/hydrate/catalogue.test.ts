import { describe, expect, it } from "vitest";
import { isDiscoveryTool } from "../../agents/tools/registry/discovery-tools.js";
import type { Candidate } from "../context-search-candidates.js";
import {
  catalogueCandidates,
  dropLoadableSkillFiles,
  isSearchableCandidate,
  mergeCatalogue,
  skillNameOfFileHit,
} from "./catalogue.js";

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

  it("builds candidates from catalogue rows with a skill's description as the judged text, and their size", () => {
    const rows = [
      {
        provider: "skills",
        path: "/skills/telegram-bot/SKILL.md",
        snippet: "Telegram bots",
        rank: {
          name: "telegram-bot",
          description: "Sending to a Telegram bot.",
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

describe("a skill's own file reached as a note", () => {
  const note = (id: string, fileKey?: string) =>
    ({
      kind: "note",
      id,
      label: id,
      text: "",
      source: "fold",
      sources: ["fold"],
      budgetSource: "fold",
      fileKey,
    }) as Candidate;

  it("names the skill by its folder, with or without the line span", () => {
    expect(skillNameOfFileHit(note("fold:1p runtime/assets/skill-data/email-draft/SKILL.md:1-25"))).toBe("email-draft");
    expect(skillNameOfFileHit(note("/home/x/.1p/skills/panels/SKILL.md"))).toBe("panels");
    expect(skillNameOfFileHit(note("x:1-4", "/repo/skills/a/SKILL.md"))).toBe("a");
  });

  it("names none for a note that only mentions skills, nor for a skill row", () => {
    expect(skillNameOfFileHit(note("/notes/SKILL.md-review.md:1-9"))).toBeUndefined();
    expect(skillNameOfFileHit(note("/notes/how-skills-load.md:1-9"))).toBeUndefined();
    expect(skillNameOfFileHit({ ...note("email-draft"), kind: "skill" } as Candidate)).toBeUndefined();
  });

  it("drops the hit of a skill the agent can load, and keeps one this instance does not have", async () => {
    const mine = note("fold:1p runtime/assets/skill-data/email-draft/SKILL.md:1-25");
    const theirs = note("fold:acme skills/acme-invoicing/SKILL.md:1-40");
    const plain = note("/notes/sales.md:1-20");
    const loadable = async (name: string) => name === "email-draft";
    expect(await dropLoadableSkillFiles([mine, theirs, plain], loadable)).toEqual([theirs, plain]);
    expect(await dropLoadableSkillFiles([mine], undefined)).toEqual([mine]);
  });
});

describe("discovery tools", () => {
  it("are the tools that find and load, and nothing else", () => {
    for (const name of ["context_search", "tools_search", "tools_load", "skills_search", "skills_load"]) {
      expect(isDiscoveryTool(name), name).toBe(true);
    }
    expect(isDiscoveryTool("job_create")).toBe(false);
  });
});

describe("channel skills", () => {
  it("are never a search candidate: the runtime attaches them by channel", () => {
    expect(isSearchableCandidate(candidate("skill", "channel-email"))).toBe(false);
    expect(isSearchableCandidate(candidate("skill", "channel-webchat"))).toBe(false);
    expect(isSearchableCandidate(candidate("skill", "email-send"))).toBe(true);
    expect(isSearchableCandidate(candidate("tool", "tools_search"))).toBe(false);
    expect(isSearchableCandidate(candidate("tool", "oc_message"))).toBe(true);
  });
});
