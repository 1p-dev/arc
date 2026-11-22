/**
 * Seeding `claude` and `codex` (`seeded.ts`), from `ensureCoreAgents`, which
 * registers them in its one write of the config with the core agents.
 *
 * A seeded agent is made as any harness agent is: its registration (with the
 * harness profile's tool policy), its contact card named for its harness, its
 * home with an `AGENTS.md`, a chosen `harness` profile row with the profile's
 * tool override, and its `agent_harness` row. Coming back after its
 * registration went missing for a boot, it keeps what is stored under its id
 * (`keepsStoredRecord`): a chosen row, a tool override and a harness row the
 * operator changed are its own.
 *
 * A seeded agent first seeded gets the agents page's "Harnesses" tag
 * (`tag.ts`) and joins every project (`projects.ts`), once: one coming back
 * with its harness row is not tagged or joined again, so a person who took the
 * tag off, or a project that removed it, keeps it that way.
 *
 * Its picture is its harness's logo (`picture.ts`), kept on every boot by
 * `ensureCoreAgents` the way a core agent's follows its built-in asset: set
 * when the card has none or an older copy of the logo, and never over one the
 * operator chose.
 *
 * An agent of the id that is already registered and was never a harness agent
 * (somebody's own `claude`, made before this build) is left as it is, and said
 * once a boot: its id's harness chats keep resolving as harness chats either
 * way (`agents/harness-permissions/session.ts`).
 */

import { harnessDefinition } from "../../canon/harnesses/index.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { planProfiledCreation, profiledToolPolicy } from "../agent-profiles/creation.js";
import { readAgentProfileRow } from "../agent-profiles/store.js";
import { settleNewAgentRecord } from "../agent-record/settle.js";
import { genericProfileStrengths, readAgentProfile, writeAgentProfile } from "../agent-registry.js";
import type { ResolvedToolConfig } from "../tools/policy/agent-groups.js";
import { DEFAULT_HARNESS_INSTRUCTIONS, seedHarnessHome } from "./home.js";
import { joinEveryProject } from "./projects.js";
import type { SeededHarnessAgent } from "./seeded.js";
import { type AgentHarnessRow, defaultAgentHarnessRow, getAgentHarness, setAgentHarness } from "./store.js";
import { giveHarnessAgentTag, HARNESS_AGENT_TAG } from "./tag.js";

type SeedLogger = { info: (msg: string) => void; warn: (msg: string) => void };

/** The harness profile's tool override, and the registered policy it resolves to. */
function harnessToolPlan(): {
  override: ReturnType<typeof planProfiledCreation>["toolConfig"];
  tools: ResolvedToolConfig;
} {
  const plan = planProfiledCreation({ profile: "harness", deny: [] });
  return { override: plan.toolConfig, tools: profiledToolPolicy(plan) };
}

/** The registration `ensureCoreAgents` adds for a seeded agent it does not find. */
export function seededHarnessAgentEntry(
  seed: SeededHarnessAgent,
  paths: { workspace: string; agentDir: string },
): Record<string, unknown> {
  return {
    id: seed.agentId,
    workspace: paths.workspace,
    agentDir: paths.agentDir,
    skills: [],
    tools: harnessToolPlan().tools,
  };
}

/** The name a seeded agent's card is made with: its harness's. */
export function seededHarnessAgentName(seed: SeededHarnessAgent): string {
  return harnessDefinition(seed.harness).displayName;
}

/**
 * After the config write that registered `seed`: its home, profile row, tool
 * override and harness row. Never throws; what failed is logged, and the next
 * boot's pass over a registered seed writes a missing harness row. The home
 * is seeded only when the agent is first seeded: one coming back with its
 * harness row keeps its home as it is, so an AGENTS.md somebody removed is
 * not written again.
 */
export async function settleSeededHarnessAgent(
  seed: SeededHarnessAgent,
  workspace: string,
  log: SeedLogger,
): Promise<void> {
  const ownRow = readOwnProfileRow(seed.agentId, log);
  const alreadyHarness = ownRow?.provenance === "chosen" && ownRow.profile === "harness";
  const ownHarness = readOwnHarness(seed.agentId, log);
  // Only a row known to be absent is a first seeding. One that could not be
  // read may be there: nothing is written over it, and the home, the tag and
  // the projects are left as they are (security review of lane H, L4).
  const firstSeeding = ownHarness.state === "none";
  if (firstSeeding) {
    try {
      const { written } = await seedHarnessHome({ home: workspace, instructions: DEFAULT_HARNESS_INSTRUCTIONS });
      if (written.length > 0) {
        log.info(`agent-harness: seeded ${seed.agentId}'s home with ${written.join(", ")}`);
      }
    } catch (error) {
      log.warn(`agent-harness: ${seed.agentId}'s home could not be seeded: ${formatErrorMessage(error)}`);
    }
  }
  const { notes } = await settleNewAgentRecord(seed.agentId, {
    keepsStoredRecord: true,
    ...(alreadyHarness ? {} : { chosen: { profile: "harness", toolOverride: harnessToolPlan().override } }),
    ...(firstSeeding ? { harness: defaultAgentHarnessRow(seed.agentId, seed.harness) } : {}),
  });
  for (const note of notes) {
    log.warn(`agent-harness: ${seed.agentId}: ${note}`);
  }
  await describeSeededAgent(seed, log);
  if (firstSeeding) {
    try {
      giveHarnessAgentTag(seed.agentId);
    } catch (error) {
      log.warn(`agent-harness: ${seed.agentId} was not tagged ${HARNESS_AGENT_TAG}: ${formatErrorMessage(error)}`);
    }
    try {
      const joined = joinEveryProject(seed.agentId);
      if (joined > 0) {
        log.info(`agent-harness: ${seed.agentId} joined ${joined} project(s), as General is in every project`);
      }
    } catch (error) {
      log.warn(`agent-harness: ${seed.agentId} did not join every project: ${formatErrorMessage(error)}`);
    }
  }
}

/**
 * Every boot, for a seed that was already registered: a seeded agent whose
 * harness row went missing gets its default one back, and an agent of the id
 * that is no harness agent is named in the log. True when the agent is the
 * seeded harness agent, so the boot keeps its picture (`picture.ts`); false
 * for an ordinary agent of the id, whose picture is its own, or when its row
 * could not be read.
 */
export async function checkRegisteredSeed(seed: SeededHarnessAgent, log: SeedLogger): Promise<boolean> {
  const ownRow = readOwnProfileRow(seed.agentId, log);
  if (ownRow === null) {
    return false;
  }
  if (!(ownRow?.provenance === "chosen" && ownRow.profile === "harness")) {
    log.info(
      `agent-harness: evt=seeded-harness-id-taken agent=${seed.agentId}: registered as an ordinary agent, so it is not made a harness agent`,
    );
    return false;
  }
  // A row that is there, or that could not be read and so may be, is not written over (review L4).
  if (readOwnHarness(seed.agentId, log).state === "none") {
    try {
      await setAgentHarness(defaultAgentHarnessRow(seed.agentId, seed.harness));
      log.info(`agent-harness: restored ${seed.agentId}'s missing harness row (${seed.harness})`);
    } catch (error) {
      log.warn(`agent-harness: ${seed.agentId}'s harness row could not be restored: ${formatErrorMessage(error)}`);
    }
  }
  await describeSeededAgent(seed, log);
  return true;
}

/** What a seeded agent's gallery card says it is: what its harness is, from the canon's definition. */
export function seededHarnessAgentDescription(seed: SeededHarnessAgent): string {
  return harnessDefinition(seed.harness).description;
}

/**
 * The description an earlier build gave a seeded agent in place of the generic line, which is still a default and not
 * a person's text: it said how the agent works in Arc, and not what its harness is.
 */
function retiredSeededDescription(seed: SeededHarnessAgent): string {
  return `Coding agent on ${harnessDefinition(seed.harness).displayName}: give it a task and it works in its own folder.`;
}

/**
 * A seeded agent's strengths, which the gallery card and the coordinator read, say what its harness is in place of a
 * default: no strengths at all, the generic line every agent nobody described gets ("Specialist in general tasks."),
 * or the description an earlier build gave it (`retiredSeededDescription`). Replaced only while it is still one of
 * those, so once: what a person wrote, blanked or changed later is never touched, and once the text is replaced there
 * is nothing left to replace. Never throws: a profile that cannot be read or written is logged and left as it is.
 */
export async function describeSeededAgent(seed: SeededHarnessAgent, log: SeedLogger): Promise<void> {
  try {
    const profile = readAgentProfile(seed.agentId);
    const description = seededHarnessAgentDescription(seed);
    const defaults = [genericProfileStrengths("general"), retiredSeededDescription(seed)];
    // An empty string is a person's blank, kept as they left it: only no strengths at all, or a default, is replaced.
    if (
      profile?.strengths !== undefined &&
      (profile.strengths === description || !defaults.includes(profile.strengths))
    ) {
      return;
    }
    await writeAgentProfile({
      domain: "general",
      role: "worker",
      capabilities: ["general-specialist"],
      antiPatterns: [],
      preloadSkills: [],
      ...profile,
      agentId: seed.agentId,
      strengths: description,
    });
    log.info(`agent-harness: ${seed.agentId} was given its harness's description`);
  } catch (error) {
    log.warn(`agent-harness: ${seed.agentId}'s description could not be set: ${formatErrorMessage(error)}`);
  }
}

/** Its profile row, undefined when it has none, or null when the read failed (logged). */
function readOwnProfileRow(agentId: string, log: SeedLogger): ReturnType<typeof readAgentProfileRow> | null {
  try {
    return readAgentProfileRow(agentId);
  } catch (error) {
    log.warn(`agent-harness: ${agentId}'s profile row could not be read: ${formatErrorMessage(error)}`);
    return null;
  }
}

/** Its harness row: there, known to be absent, or not readable now (logged), which is neither. */
function readOwnHarness(
  agentId: string,
  log: SeedLogger,
): { state: "row"; row: AgentHarnessRow } | { state: "none" } | { state: "unreadable" } {
  try {
    const row = getAgentHarness(agentId);
    return row ? { state: "row", row } : { state: "none" };
  } catch (error) {
    log.warn(`agent-harness: ${agentId}'s harness row could not be read: ${formatErrorMessage(error)}`);
    return { state: "unreadable" };
  }
}
