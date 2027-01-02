/**
 * First-ask coverage against the real shipped skills when hydrated
 * context_search skips the whole catalogue on the Player One plan's own model
 * and judges up to TRIAL_SKILLS_CAP (30) keyword strand hits.
 *
 * Uses the same query-to-keywords handoff as `sources/plan.ts` (`params.keywords
 * ?? params.query ?? ""`) and filters `channel-*` via `isChannelSkill`, matching
 * what `context-search-hydrated.ts` sends to the judge.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AGENT_PROFILES } from "../agents/agent-profiles/table.js";
import { resetSkillCatalogForTest } from "../agents/skills/catalog/wiring.js";
import {
  clearWorkspaceSkillScanCache,
  ensureOrchestrationSkills,
  resetSearchIndexForTest,
  searchSkills,
} from "../agents/skills/sync.js";
import { resolvePlayerOneBundledContentDir } from "../canon/bundled-content-dir.js";
import { TRIAL_SKILLS_CAP } from "./context-search-hydrated.js";
import { RANKED_SOURCE_CAPS } from "./context-search-rankers.js";
import { isChannelSkill } from "./hydrate/catalogue.js";

const SHIPPED = resolvePlayerOneBundledContentDir("");
const LOG = { info: () => {}, warn: () => {} };
const MAIN_PREFIX_HELD = new Set(AGENT_PROFILES.main.forceLoadedSkills);
const MAIN_HINTED = new Set(AGENT_PROFILES.main.hintedSkills);

type AskCase = {
  label: string;
  query: string;
  keywords?: string;
  expected: readonly string[];
};

const BARE_ASKS: readonly AskCase[] = [
  { label: "a website", query: "a website", expected: ["website-builder"] },
  { label: "e-mail", query: "e-mail", expected: ["email-connect", "email-send"] },
  { label: "a reminder", query: "a reminder", expected: ["schedule-router", "cron-scheduling"] },
  { label: "research", query: "research", expected: ["deep-research-pro", "academic-deep-research"] },
  { label: "a file", query: "a file", expected: ["attachment", "sidekick-router"] },
  { label: "a picture", query: "a picture", expected: ["image-generation", "media-production-router"] },
  { label: "Sidekick", query: "Sidekick", expected: ["sidekick-router"] },
  { label: "Slack", query: "Slack", expected: ["slack-connect", "slack"] },
  { label: "a skill of their own", query: "a skill of their own", expected: ["skill-router"] },
  { label: "a phone call", query: "a phone call", expected: ["phone-lines", "voice-call"] },
];

const SENTENCE_ASKS_FOUND: readonly AskCase[] = [
  { label: "create a website for me", query: "create a website for me", expected: ["website-builder"] },
  {
    label: "a landing page for my bakery (with extracted keywords)",
    query: "a landing page for my bakery",
    keywords: "landing page bakery",
    expected: ["website-builder"],
  },
  { label: "check my email", query: "check my email", expected: ["email-connect", "email-send"] },
  {
    label: "remind me tomorrow at nine",
    query: "remind me tomorrow at nine",
    expected: ["schedule-router", "cron-scheduling"],
  },
  { label: "look at this PDF", query: "look at this PDF", expected: ["pdf", "pdf-read"] },
  { label: "draw a logo", query: "draw a logo", expected: ["image-generation", "media-production-router"] },
  { label: "help me in my browser", query: "help me in my browser", expected: ["sidekick-router", "playwright"] },
  { label: "connect my Slack", query: "connect my Slack", expected: ["slack-connect", "slack"] },
  { label: "answer my phone calls", query: "answer my phone calls", expected: ["phone-lines", "voice-call"] },
];

/** Sentence queries outside the top 30 keyword strand hits. */
const OUT_OF_BAND_SENTENCE_ASKS: readonly AskCase[] = [
  {
    label: "a landing page for my bakery (query only)",
    query: "a landing page for my bakery",
    expected: ["website-builder"],
  },
  {
    label: "make a spreadsheet of my expenses (query only)",
    query: "make a spreadsheet of my expenses",
    expected: ["google-workspace", "editing-documents", "understand-router"],
  },
  {
    label: "make a spreadsheet of my expenses (keywords: spreadsheet expenses)",
    query: "make a spreadsheet of my expenses",
    keywords: "spreadsheet expenses",
    expected: ["google-workspace", "editing-documents", "understand-router"],
  },
];

let home: string;
const saved: Record<string, string | undefined> = {};

async function skillStrandHits(params: { query?: string; keywords?: string }, limit: number): Promise<string[]> {
  // Same handoff as sources/plan.ts (`keywords: params.keywords ?? params.query ?? ""`).
  const strandKeywords = params.keywords ?? params.query ?? "";
  const rawHits = await searchSkills(
    strandKeywords,
    limit,
    undefined,
    "main",
    MAIN_HINTED,
    undefined,
    MAIN_PREFIX_HELD,
  );
  return rawHits.filter((skill) => !isChannelSkill(skill.name)).map((skill) => skill.name);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "first-asks-skills-"));
  for (const key of ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_WORKSPACE_DIR"]) {
    saved[key] = process.env[key];
  }
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
  delete process.env.PLAYER_ONE_WORKSPACE_DIR;
  mkdirSync(join(home, ".1p"), { recursive: true });
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  await ensureOrchestrationSkills(LOG, [SHIPPED]);
}, 30_000);

afterAll(() => {
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(home, { recursive: true, force: true });
});

describe("first asks against the real shipped skills without the whole catalogue", () => {
  it.each(BARE_ASKS)("keeps the right skill among top 30 strand hits for bare ask: $label", async (testCase) => {
    const surviving = await skillStrandHits(testCase, TRIAL_SKILLS_CAP);
    for (const skill of testCase.expected) {
      expect(surviving, `ask=${JSON.stringify(testCase.label)} hits=${JSON.stringify(surviving)}`).toContain(skill);
    }
  });

  it.each(SENTENCE_ASKS_FOUND)(
    "keeps the right skill among top 30 strand hits for sentence ask: $label",
    async (testCase) => {
      const surviving = await skillStrandHits(testCase, TRIAL_SKILLS_CAP);
      for (const skill of testCase.expected) {
        expect(surviving, `ask=${JSON.stringify(testCase.label)} hits=${JSON.stringify(surviving)}`).toContain(skill);
      }
    },
  );

  it("recovers website-builder for natural website asks only because the trial cap is 30 instead of 10", async () => {
    expect(await skillStrandHits({ query: "create a website for me" }, RANKED_SOURCE_CAPS.skills)).not.toContain(
      "website-builder",
    );
    expect(await skillStrandHits({ query: "create a website for me" }, TRIAL_SKILLS_CAP)).toContain("website-builder");

    expect(
      await skillStrandHits(
        { query: "a landing page for my bakery", keywords: "landing page bakery" },
        RANKED_SOURCE_CAPS.skills,
      ),
    ).not.toContain("website-builder");
    expect(
      await skillStrandHits(
        { query: "a landing page for my bakery", keywords: "landing page bakery" },
        TRIAL_SKILLS_CAP,
      ),
    ).toContain("website-builder");
  });

  it.each(OUT_OF_BAND_SENTENCE_ASKS)("excludes out-of-band sentence queries at cap 30: $label", async (testCase) => {
    const surviving = await skillStrandHits(testCase, TRIAL_SKILLS_CAP);
    for (const skill of testCase.expected) {
      expect(surviving).not.toContain(skill);
    }
  });
});
