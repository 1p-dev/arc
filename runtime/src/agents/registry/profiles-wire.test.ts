/**
 * The `agents.profiles` wire shape, pinned against a tenant-shaped fixture.
 *
 * The fixture reproduces the instance that raised this: 105 forged agents, each
 * carrying a pack-style card and a per-agent tools policy whose `alsoAllow`
 * lists the agent's whole tool set (~106 names). Unsplit, that response was a
 * 236 KB websocket frame on every chat open, 76% of it `toolsConfig`. The
 * budget below fails on that shape and passes on the roster projection.
 */
import { describe, expect, it } from "vitest";
import type { AgentProfile } from "./builtin-profiles.js";
import {
  AGENT_ROSTER_PROFILE_KEYS,
  buildAgentsProfilesResponse,
  readAgentsProfilesDetailFlag,
  toAgentRosterProfile,
  type AgentsProfilesDetailResponse,
  type AgentToolsConfig,
} from "./profiles-wire.js";

const ROSTER_BUDGET_BYTES = 64 * 1024;
const AGENT_COUNT = 105;
const TOOLS_PER_AGENT = 106;
const SKILLS_PER_AGENT = 15;

const DETAIL_ONLY_KEYS = [
  "toolsConfig",
  "provisionSkills",
  "preloadSkills",
  "capabilities",
  "antiPatterns",
  "searchKeywords",
  "avatarAsset",
  "voice",
] as const;

function bytesOf(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** A forged-agent card in the shape the account-executive pack produces. */
function packCard(i: number): AgentProfile {
  return {
    agentId: `agent-${i}`,
    name: `Agent ${i}`,
    domain: "sales",
    role: "worker",
    capabilities: [
      "Structure discovery to quantify pain, root cause, and why now before pitching",
      "Score MEDDPICC on verifiable evidence and expose the gaps",
      "Reach the economic buyer early and multithread a tested champion",
      "Diagnose and handle objections: price, timing, authority, status quo",
      "Frame value-based pricing and deal structure over discount-first offers",
      "Close on a co-owned Mutual Action Plan, not hope",
      "Forecast honestly by inspecting deals, and coach reps on the same discipline",
    ],
    strengths:
      "Qualifies like a surgeon and kills happy ears on contact: treats do nothing as the real competitor and would rather lose early than slow-bleed a dead deal.",
    antiPatterns: [
      "spray-and-pray outreach",
      "feature-dumping instead of mapping to quantified pain",
      "accepting a pipeline number without inspecting the deals",
      "committing on happy ears",
      "letting a single thread carry an enterprise deal",
    ],
    searchKeywords: [
      "close rate",
      "win business",
      "negotiate pricing",
      "handle objections",
      "champion building",
      "economic buyer",
      "mutual action plan",
      "meddpicc",
      "quota attainment",
      "pipeline forecast",
      "value based pricing",
      "b2b negotiation",
    ],
    preloadSkills: ["sales-pricing-strategist", "meddpicc-qualification", "mutual-action-plan"],
    description:
      "Owns complex B2B deals end to end: discovery, MEDDPICC qualification, multithreading a tested champion, objection handling, value-based pricing, and closing on a Mutual Action Plan, plus an evidence-backed forecast.",
    emoji: "♟️",
    avatarAsset: "account-executive.webp",
    model: i % 3 === 0 ? "anthropic/claude-opus-5" : undefined,
  };
}

function tenantFixture(count = AGENT_COUNT) {
  const profiles: AgentProfile[] = [];
  const provisionSkills = new Map<string, string[]>();
  const toolsConfig = new Map<string, AgentToolsConfig>();
  for (let i = 0; i < count; i += 1) {
    const card = packCard(i);
    profiles.push(card);
    provisionSkills.set(
      card.agentId,
      Array.from({ length: SKILLS_PER_AGENT }, (_, k) => `skill-${k}-for-${card.agentId}`),
    );
    toolsConfig.set(card.agentId, {
      profile: "coding",
      alsoAllow: Array.from({ length: TOOLS_PER_AGENT }, (_, k) => `flowdown_check_capability_${k}`),
      deny: i % 10 === 0 ? ["exec"] : undefined,
    });
  }
  const globalToolsConfig: AgentToolsConfig = { profile: "full", deny: ["sessions_spawn"] };
  return { profiles, provisionSkills, toolsConfig, globalToolsConfig };
}

describe("agents.profiles wire shape", () => {
  it("the roster stays inside its byte budget on a 105-agent tenant, and the detail record does not", () => {
    const fixture = tenantFixture();
    const roster = buildAgentsProfilesResponse({ ...fixture, detail: false });
    const detail = buildAgentsProfilesResponse({ ...fixture, detail: true });

    // The instrument must be able to trip: the same agents, unprojected, blow
    // the budget by a wide margin (this is the frame the incident was about).
    expect(bytesOf(detail)).toBeGreaterThan(3 * ROSTER_BUDGET_BYTES);
    expect(bytesOf(roster)).toBeLessThan(ROSTER_BUDGET_BYTES);
  });

  it("the roster carries only the roster keys, never the detail-only ones", () => {
    const fixture = tenantFixture(8);
    const roster = buildAgentsProfilesResponse({ ...fixture, detail: false });
    expect(roster.profiles).toHaveLength(8);
    expect("globalToolsConfig" in roster).toBe(false);
    for (const row of roster.profiles) {
      const keys = Object.keys(row);
      for (const key of keys) {
        expect(AGENT_ROSTER_PROFILE_KEYS, `unexpected roster key ${key}`).toContain(key);
      }
      for (const key of DETAIL_ONLY_KEYS) {
        expect(row, `roster must not carry ${key}`).not.toHaveProperty(key);
      }
    }
  });

  it("detail: true adds provision skills, tools config and the global tools config", () => {
    const fixture = tenantFixture(3);
    const detail = buildAgentsProfilesResponse({ ...fixture, detail: true }) as AgentsProfilesDetailResponse;
    expect(detail.globalToolsConfig).toEqual(fixture.globalToolsConfig);
    for (const row of detail.profiles) {
      expect(row).toHaveProperty("provisionSkills", fixture.provisionSkills.get(row.agentId));
      expect(row).toHaveProperty("toolsConfig", fixture.toolsConfig.get(row.agentId));
      expect(row.capabilities).toHaveLength(7);
      expect(row.searchKeywords).toHaveLength(12);
    }
  });

  it("an agent without an entry in the config maps gets empty skills and a null tools config", () => {
    const fixture = tenantFixture(1);
    const detail = buildAgentsProfilesResponse({
      profiles: [packCard(99)],
      detail: true,
      provisionSkills: fixture.provisionSkills,
      toolsConfig: fixture.toolsConfig,
      globalToolsConfig: {},
    });
    expect(detail.profiles[0]).toMatchObject({ provisionSkills: [], toolsConfig: null });
  });

  it("the roster projection keeps optional fields only when present", () => {
    const withModel = toAgentRosterProfile(packCard(0));
    const withoutModel = toAgentRosterProfile(packCard(1));
    expect(withModel).toEqual({
      agentId: "agent-0",
      name: "Agent 0",
      domain: "sales",
      role: "worker",
      strengths: packCard(0).strengths,
      description: packCard(0).description,
      model: "anthropic/claude-opus-5",
      emoji: "♟️",
    });
    expect(withoutModel).not.toHaveProperty("model");
  });

  it("only `detail: true` opts into the full record", () => {
    expect(readAgentsProfilesDetailFlag({ detail: true })).toBe(true);
    expect(readAgentsProfilesDetailFlag({ detail: "true" })).toBe(false);
    expect(readAgentsProfilesDetailFlag({ detail: 1 })).toBe(false);
    expect(readAgentsProfilesDetailFlag({})).toBe(false);
    expect(readAgentsProfilesDetailFlag(undefined)).toBe(false);
    expect(readAgentsProfilesDetailFlag(null)).toBe(false);
  });
});
