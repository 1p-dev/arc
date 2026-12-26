import type {
  CoderEffectivePool,
  CoderProjectRef,
  EffectivePoolSource,
  HarnessCoderOverviewRow,
} from "@/gateway/harnessManager";
import type { HarnessSettingsFault } from "@/gateway/harnessPool";
import { POOL_DEPENDS_ON_PROJECT } from "./coder-session-why";
import { settingsFaultLabel, settingsFaultTitle } from "./harness-settings-fault-words";

const POOL_UNAVAILABLE = "Pool unavailable";

export type CoderPaysWith = {
  /** The pool's name, or what stands in its place. */
  name: string;
  /** Where that pool is set. */
  from: string;
  /** No chat this row speaks for has a pool that can be read. */
  unavailable: boolean;
  /** Only some of the projects this row speaks for have a pool that can be read, so a new chat depends on the project. */
  unavailableInSome?: true;
  /** The projects couldn't be read, so whether a new chat has a pool that can be read isn't known either. */
  unknown?: true;
  /** One line per project, when its projects don't all pay from the same pool, or can't for different reasons. */
  perProject?: string[];
  /** What is wrong with the harness's saved settings, when that stops the chats of any project this row speaks for. */
  settingsFault?: HarnessSettingsFault;
};

function provenanceLabel(source: EffectivePoolSource | undefined, sourceProjectName?: string): string {
  if (source === "session") return "from session";
  if (source === "project") return sourceProjectName ? `from ${sourceProjectName}` : "from project";
  if (source === "agent") return "from coder";
  if (source === "harness") return "from harness";
  if (source === "legacy") return "legacy list";
  return "from harness";
}

/** A pool that can't be read, in a few words: the harness's damaged or unread settings when they are the reason. */
export function unavailablePoolLabel(settingsFault: HarnessSettingsFault | undefined): string {
  return settingsFault ? settingsFaultLabel(settingsFault, true) : POOL_UNAVAILABLE;
}

function poolLabel(pool: CoderEffectivePool | undefined, harnessName: string): string {
  if (pool?.unreadable) {
    return pool.settingsFault ? settingsFaultTitle(harnessName, pool.settingsFault, true) : POOL_UNAVAILABLE;
  }
  if (pool?.source === "legacy") return "Legacy account list";
  return pool?.poolName ?? POOL_UNAVAILABLE;
}

function onePool(pool: CoderEffectivePool | undefined, harnessName: string): CoderPaysWith {
  const unavailable = pool?.unreadable === true;
  const settingsFault = unavailable ? pool?.settingsFault : undefined;
  return {
    name: settingsFault ? `${poolLabel(pool, harnessName)}.` : poolLabel(pool, harnessName),
    from: unavailable ? POOL_UNAVAILABLE : provenanceLabel(pool?.source, pool?.sourceProjectName),
    unavailable,
    ...(settingsFault ? { settingsFault } : {}),
  };
}

/** Of the pools that can't be read, the one that says why, since that one can be put right; else the first. */
function unreadableToName(pools: readonly CoderEffectivePool[]): CoderEffectivePool | undefined {
  const unreadable = pools.filter((pool) => pool.unreadable);
  return unreadable.find((pool) => pool.settingsFault) ?? unreadable[0];
}

/** Two answers are one pool when they name the same one; every unreadable answer counts as the same. */
function poolIdentity(pool: CoderEffectivePool): string {
  if (pool.unreadable) return "unreadable";
  return pool.source === "legacy" ? "legacy" : `pool:${pool.poolId ?? ""}`;
}

/** The runtime's answer for each of a coder's projects, or null when it didn't send one for every project. */
function poolsByProject(
  coder: HarnessCoderOverviewRow,
): Array<{ project: CoderProjectRef; pool: CoderEffectivePool }> | null {
  const answers = coder.projects.flatMap((project) => {
    const pool = coder.effectivePoolByProject?.[project.id];
    return pool ? [{ project, pool }] : [];
  });
  return answers.length > 0 && answers.length === coder.projects.length ? answers : null;
}

/**
 * Whether an answer for the Default Project holds in every other one: only when the agent's own pool setting can't be
 * read, since the runtime stops there before it looks at a project's pool (`session-pool-rule.ts`, rule 3). With a
 * `poolId` the setting was read and the pool it names wasn't, and a project that doesn't allow that pool uses its own.
 */
function unreadInEveryProject(pool: CoderEffectivePool | undefined): boolean {
  return pool?.unreadable === true && pool.source === "agent" && !pool.poolId;
}

/**
 * With the projects unread, `coder.effectivePool` is the answer for the Default Project and says nothing about the
 * coder's own. Damaged harness settings are still named: they are true of the harness, though not of every chat.
 */
function paysWithProjectsUnread(coder: HarnessCoderOverviewRow): CoderPaysWith {
  const pool = coder.effectivePool;
  if (unreadInEveryProject(pool)) return onePool(pool, coder.harnessName);
  const settingsFault = pool?.unreadable ? pool.settingsFault : undefined;
  return {
    name: POOL_DEPENDS_ON_PROJECT,
    from: "projects couldn't be read",
    unavailable: false,
    unknown: true,
    ...(settingsFault ? { settingsFault } : {}),
  };
}

/**
 * What pays for an endpoint-routed coder's chats, as the runtime worked it out.
 *
 * For a coder in several projects `coder.effectivePool` is the answer for the Default Project, not for the projects it
 * is in, so this reads `effectivePoolByProject`: the picked project's pool, the one pool they all share, or
 * "Each project's pool" with a line for each.
 */
export function coderPaysWith(params: {
  coder: HarnessCoderOverviewRow;
  selectedProject: CoderProjectRef | null;
  projectsUnreadable?: boolean;
}): CoderPaysWith {
  const { coder, selectedProject, projectsUnreadable = false } = params;
  if (projectsUnreadable) return paysWithProjectsUnread(coder);
  if (selectedProject) {
    return onePool(coder.effectivePoolByProject?.[selectedProject.id] ?? coder.effectivePool, coder.harnessName);
  }
  const answers = coder.projects.length > 1 ? poolsByProject(coder) : null;
  if (!answers) return onePool(coder.effectivePool, coder.harnessName);

  const pools = answers.map(({ pool }) => pool);
  const perProject = answers.map(({ project, pool }) => `${project.name}: ${poolLabel(pool, coder.harnessName)}`);
  const unreadable = unreadableToName(pools);
  if (pools.every((pool) => poolIdentity(pool) === poolIdentity(pools[0]))) {
    if (unreadable) {
      const sameReason = pools.every((pool) => Boolean(pool.settingsFault) === Boolean(unreadable.settingsFault));
      return { ...onePool(unreadable, coder.harnessName), ...(sameReason ? {} : { perProject }) };
    }
    const shared = onePool({ ...pools[0], sourceProjectName: undefined }, coder.harnessName);
    const sameSource = pools.every((pool) => pool.source === pools[0].source);
    return sameSource ? shared : { ...shared, from: "in all its projects" };
  }
  return {
    name: "Each project's pool",
    from: "",
    unavailable: false,
    perProject,
    ...(unreadable ? { unavailableInSome: true as const } : {}),
    ...(unreadable?.settingsFault ? { settingsFault: unreadable.settingsFault } : {}),
  };
}

/**
 * The pool that can't be read, if any chat the coder can have in its projects would meet one. With the projects unread
 * it is one that holds in every project, or the harness's damaged settings.
 */
export function coderUnavailablePool(
  coder: HarnessCoderOverviewRow,
  projectsUnreadable = false,
): CoderEffectivePool | undefined {
  if (coder.transportMode !== "endpoint-routed") return undefined;
  if (projectsUnreadable) {
    const pool = coder.effectivePool;
    return unreadInEveryProject(pool) || (pool?.unreadable && pool.settingsFault) ? pool : undefined;
  }
  const answers = coder.projects.length > 1 ? poolsByProject(coder) : null;
  if (answers) return unreadableToName(answers.map(({ pool }) => pool));
  return coder.effectivePool?.unreadable ? coder.effectivePool : undefined;
}
