import path from "node:path";
import { listSkillCommandsForAgentsInSlices } from "player-one/plugin-sdk/command-auth";
import type { PlayerOneConfig } from "player-one/plugin-sdk/config-runtime";
import {
  formatErrorMessage,
  readJsonFile,
  waitForPublishedBootWindowToClear,
  writeJsonAtomic,
} from "player-one/plugin-sdk/infra-runtime";
import { danger, logVerbose, type RuntimeEnv, warn } from "player-one/plugin-sdk/runtime-env";
import { resolveStateDir } from "player-one/plugin-sdk/state-paths";

/**
 * Which per-skill slash commands a Discord account registers, and when that
 * is worked out (#882).
 *
 * Discord allows an application 100 commands. The rule is unchanged: when
 * every skill command fits beside the base set (the native commands, which
 * include `/skill`, and the plugin commands) each skill gets its own command;
 * when they do not all fit, none do, and `/skill` dispatches every skill by
 * name. What changed is when the skills are read. The provider used to list
 * every agent's skills on its start path, synchronously, and on tenant-1a2b3c4e
 * that was 2.3 s holding the event loop during the boot to find 197 commands
 * and throw the 161 skill commands away. Now:
 *
 * - the start path reads the plan the last boot decided (this file's JSON),
 *   never the skills, and registers that set;
 * - after the boot the skills are listed in slices, one workspace at a time,
 *   and the set is decided again;
 * - Discord's commands are rebuilt and deployed only when that decision
 *   differs from the plan the start path registered.
 *
 * Reading the plan rather than starting from the base set matters: deploying
 * the base set at start and the skill commands a minute later would delete
 * and re-create every skill command on every boot, against Discord's daily
 * limit on command creates.
 */

export const DISCORD_MAX_COMMANDS = 100;

export type DiscordSkillCommandSpec = Awaited<ReturnType<typeof listSkillCommandsForAgentsInSlices>>[number];

export type DiscordSkillCommandPlan = {
  version: 1;
  /** The skill commands registered, or null when they did not all fit and `/skill` dispatches them. */
  skillCommands: DiscordSkillCommandSpec[] | null;
  /** How many skill commands there were when this was decided. */
  skillCount: number;
  /** How many base commands they had to fit beside. */
  baseCount: number;
  decidedAt: string;
};

/**
 * The registration rule: every skill command, when all of them fit beside the
 * base set; otherwise none (null), and `/skill` carries them.
 */
export function decideSkillCommands(
  baseCount: number,
  skillCommands: readonly DiscordSkillCommandSpec[],
): DiscordSkillCommandSpec[] | null {
  return baseCount + skillCommands.length <= DISCORD_MAX_COMMANDS ? [...skillCommands] : null;
}

/** The skill commands a plan registers: none for a missing plan or one that did not fit. */
export function registeredSkillCommands(plan: DiscordSkillCommandPlan | null): DiscordSkillCommandSpec[] {
  return plan?.skillCommands ?? [];
}

/** Whether two decisions register the same commands, whatever order they were listed in. */
export function sameSkillCommandDecision(
  left: readonly DiscordSkillCommandSpec[] | null,
  right: readonly DiscordSkillCommandSpec[] | null,
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  const canonical = (specs: readonly DiscordSkillCommandSpec[]) =>
    JSON.stringify(specs.toSorted((a, b) => a.name.localeCompare(b.name)));
  return canonical(left) === canonical(right);
}

export function skillCommandPlanPath(accountId: string, env: NodeJS.ProcessEnv = process.env): string {
  const safeId = accountId.replace(/[^A-Za-z0-9_-]/g, "_") || "default";
  return path.join(resolveStateDir(env), "discord", `skill-commands.${safeId}.json`);
}

/** The last decided plan, or null when there is none or it cannot be read as one. */
export async function readSkillCommandPlan(
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DiscordSkillCommandPlan | null> {
  const plan = await readJsonFile<Partial<DiscordSkillCommandPlan>>(skillCommandPlanPath(accountId, env));
  if (!plan || plan.version !== 1 || !(plan.skillCommands === null || Array.isArray(plan.skillCommands))) {
    return null;
  }
  return plan as DiscordSkillCommandPlan;
}

export async function writeSkillCommandPlan(
  accountId: string,
  plan: DiscordSkillCommandPlan,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await writeJsonAtomic(skillCommandPlanPath(accountId, env), plan, { trailingNewline: true });
}

/**
 * The skill-command pass that runs after the boot (#882): list every agent's
 * skill commands in slices, decide the set against Discord's limit, and
 * rebuild and deploy only when the decision differs from what the start path
 * registered. Never throws: a failure leaves the start path's set in place.
 */
export async function refreshDiscordSkillCommands(params: {
  accountId: string;
  cfg: PlayerOneConfig;
  runtime: RuntimeEnv;
  baseCount: number;
  startupPlan: DiscordSkillCommandPlan | null;
  isStopped: () => boolean;
  apply: (skillCommands: DiscordSkillCommandSpec[]) => Promise<void>;
  waitForBoot?: () => Promise<unknown>;
  listSkillCommands?: typeof listSkillCommandsForAgentsInSlices;
}): Promise<void> {
  const waitForBoot = params.waitForBoot ?? (() => waitForPublishedBootWindowToClear());
  const listSkillCommands = params.listSkillCommands ?? listSkillCommandsForAgentsInSlices;
  try {
    await waitForBoot();
    if (params.isStopped()) {
      return;
    }
    const startedAt = Date.now();
    const skillCommands = await listSkillCommands({ cfg: params.cfg });
    if (params.isStopped()) {
      return;
    }
    const decided = decideSkillCommands(params.baseCount, skillCommands);
    const total = params.baseCount + skillCommands.length;
    if (decided === null) {
      params.runtime.log?.(
        warn(`discord: ${total} commands exceeds limit; removing per-skill commands and keeping /skill.`),
      );
    }
    const startupDecision = params.startupPlan ? params.startupPlan.skillCommands : undefined;
    const unchanged = startupDecision !== undefined && sameSkillCommandDecision(startupDecision, decided);
    logVerbose(
      `discord: listed ${skillCommands.length} skill command(s) in ${Date.now() - startedAt}ms after the boot; ` +
        `${decided === null ? "over the limit, /skill only" : `${decided.length} registered`}; ` +
        `${unchanged ? "unchanged since the last boot" : "rebuilding"}`,
    );
    if (unchanged) {
      return;
    }
    await writeSkillCommandPlan(params.accountId, {
      version: 1,
      skillCommands: decided,
      skillCount: skillCommands.length,
      baseCount: params.baseCount,
      decidedAt: new Date().toISOString(),
    });
    await params.apply(decided ?? []);
  } catch (err) {
    params.runtime.error?.(danger(`discord: skill command refresh failed: ${formatErrorMessage(err)}`));
  }
}
