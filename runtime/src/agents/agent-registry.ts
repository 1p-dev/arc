// The agent registry: one cached map of "which agents exist on this instance
// and what are they", joining the registration authority with each agent's
// capability profile.
//
// Registration comes ONLY from the composed `agents.list` (agent-scope's
// listAgentEntries). Profiles enrich a registered agent; they never manufacture
// one. A stale or orphaned profile.json stays inert, which is the same
// invariant agent-scope and the plugin's registry already enforce.
//
// Why this exists: profiles used to live in a module-scoped Map inside the
// plugin, hydrated once at boot. An agent created out of process -- by another
// writer, a restore, an import -- never entered that Map, so every
// profile-backed surface (the coordinator's agent-selection block, the
// context_search `agents` provider) reported it as non-existent until the next
// runtime restart, while agents_list (which re-reads config each call) listed
// it correctly. Reading profiles here, validated against the file on every
// call, removes the drift by construction.
//
// Caching: each profile is kept keyed on its absolute path and revalidated
// with a single stat per read (mtime, size, ctime, inode), mirroring the
// config snapshot cache in config/io.ts. Any write invalidates it
// automatically, including writes from another process -- the case that caused
// the original bug. clearAgentProfileCache() is the explicit reset for
// in-process writes and test isolation.
//
// DELIBERATELY NOT A WATCHER. Do not "optimise" this into fs.watch/inotify: a
// watch per agent per state dir consumes an inotify instance and watch
// descriptor each, and this runtime has already been taken down once by
// inotify exhaustion (the config-watcher ENOSPC incident). Stat-on-read costs
// one syscall, holds no kernel resource, needs no teardown, and cannot leak
// when an agent is deleted. This module opens no handles, creates no files and
// allocates no inodes -- it only stats and reads. The cache is bounded by
// (agents x state dirs), and entries are dropped as soon as a file goes away.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { resolvePlayerOneAgentDir, resolvePlayerOneAgentsDir } from "../canon/paths.js";
// Type-only import: erased at compile time, so it cannot reintroduce the
// runtime cycle that agent-files' invalidation call would otherwise create.
import type { AgentEntry } from "../config/agent-files.js";
import type { PlayerOneConfig } from "../config/config.js";
import { readAgentCardName } from "../flowdown/runtime/agent-card-names.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { runTasksWithConcurrency } from "../utils/run-with-concurrency.js";
import { agentNameFrom } from "./agent-name.js";
import { isRegisteredAgentId, listAgentEntries, listAgentIds } from "./agent-scope.js";
import { isActiveSandboxMode } from "./sandbox/sandboxed-agents.js";

export const AGENT_PROFILE_BASENAME = "profile.json";

/** The routing card an agent carries, as written by writeAgentProfile. Every
 *  field is optional here: a partial or hand-edited profile must degrade
 *  rather than throw. It carries no name and no emoji: they are the agent's
 *  contact card's (`agents/agent-name.ts`, `agents/agent-emoji.ts`), and a
 *  `name` or `emoji` an older build wrote here is dropped on read and on
 *  write. */
export type AgentProfileRecord = {
  agentId: string;
  domain?: string;
  role?: string;
  capabilities?: string[];
  strengths?: string;
  antiPatterns?: string[];
  searchKeywords?: string[];
  preloadSkills?: string[];
  description?: string;
  avatarAsset?: string;
};

export type AgentRegistryRecord = {
  agentId: string;
  /** The registration entry from the composed agents.list. Always present --
   *  the map is keyed by registered agents. */
  entry: AgentEntry;
  /** The agent's profile.json, or null when it carries none. */
  profile: AgentProfileRecord | null;
  name: string;
  /** Its contact card's emoji, or undefined. */
  emoji?: string;
  /** Profile role, or undefined when the agent carries no profile. Callers use
   *  this to keep non-worker agents out of dispatch routing. */
  role?: string;
  domain?: string;
  sandbox: boolean;
  /** One-line summary for listings. Empty when the agent carries no profile. */
  brief: string;
};

type ProfileCacheEntry = {
  agentId: string;
  mtimeMs: number;
  sizeBytes: number;
  ctimeMs: number;
  ino: number;
  profile: AgentProfileRecord | null;
};

/** Keyed by absolute profile path, NOT agent id: the path is env-derived, so
 *  two state dirs (multi-tenant, a migration, a restore-verify) hold the same
 *  agent ids and would otherwise serve each other's profiles. */
const profileCache = new Map<string, ProfileCacheEntry>();

/** Profiles live beside the registration file at
 *  `<state>/agents/<id>/profile.json`, derived here exactly as the plugin's
 *  persistAgentProfile derives it. An `agents.list[].agentDir` override moves
 *  the registration file only; the profile path is deliberately not derived
 *  from it, so reader and writer cannot disagree.
 *
 *  Built from the canon's agent dir rather than agent-files' resolveAgentsDir
 *  so that agent-files can invalidate this cache on delete without an import
 *  cycle. */
export function agentProfilePath(agentId: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolvePlayerOneAgentDir(normalizeAgentId(agentId), env), AGENT_PROFILE_BASENAME);
}

/**
 * Write an agent's profile to its own directory as profile.json: the writer
 * beside the reader, so the two derive the path from one place. The next read
 * sees the new bytes through the stat check; nothing is invalidated by hand.
 */
export async function writeAgentProfile(
  profile: AgentProfileRecord,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const {
    name: _nameIsTheCards,
    emoji: _emojiIsTheCards,
    ...card
  } = profile as AgentProfileRecord & { name?: unknown; emoji?: unknown };
  const filePath = agentProfilePath(card.agentId, env);
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, JSON.stringify(card, null, 2) + "\n", "utf-8");
}

/**
 * Every profile.json under the agents dir, in directory order, skipping
 * directories without one and files that do not parse or carry no agentId.
 * The boot hydration's view of what is already on disk.
 */
export async function listPersistedAgentProfiles(env: NodeJS.ProcessEnv = process.env): Promise<AgentProfileRecord[]> {
  const agentsDir = resolvePlayerOneAgentsDir(env);
  let dirs: string[];
  try {
    dirs = await fsp.readdir(agentsDir);
  } catch {
    return [];
  }
  // Several at a time, in directory order: one after another these were an
  // await per agent at boot, each waiting its turn on a loop the rest of the
  // boot was holding (agent-profile-hydration, 19 to 27 s of wall on
  // tenant-1a2b3c4e, #878's boot).
  const reads = await runTasksWithConcurrency({
    tasks: dirs.map((dir) => async (): Promise<AgentProfileRecord | null> => {
      try {
        const profile = JSON.parse(await fsp.readFile(path.join(agentsDir, dir, AGENT_PROFILE_BASENAME), "utf-8"));
        return profile && profile.agentId ? (profile as AgentProfileRecord) : null;
      } catch {
        // No profile.json for this agent -- skip
        return null;
      }
    }),
    limit: 8,
  });
  return reads.results.filter((profile): profile is AgentProfileRecord => profile !== null);
}

/**
 * Read one agent's profile, served from cache when the file is byte-stable.
 *
 * Costs a single stat on every call. That stat is the point: it is what makes
 * an out-of-process write visible immediately instead of at the next restart.
 */
export function readAgentProfile(agentId: string, env: NodeJS.ProcessEnv = process.env): AgentProfileRecord | null {
  const id = normalizeAgentId(agentId);
  const filePath = agentProfilePath(id, env);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    // ENOENT is the ordinary "this agent has no profile" case (built-ins,
    // freshly created agents). Anything else -- EACCES, EMFILE under fd
    // pressure -- must NOT be reported as "no profile": that silently strips
    // role, domain and description from the roster and fails open into
    // "no role" for dispatch routing. Serve the last good read instead.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      profileCache.delete(filePath);
      return null;
    }
    return profileCache.get(filePath)?.profile ?? null;
  }

  const cached = profileCache.get(filePath);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.sizeBytes === stat.size &&
    // ctime and inode catch the writes mtime+size miss: a same-length field
    // edit on a 1s-granularity mount, and any mtime-preserving restore
    // (rsync -a, cp -p, tar -x, a snapshot restore), which all move ctime.
    cached.ctimeMs === stat.ctimeMs &&
    cached.ino === stat.ino
  ) {
    return cached.profile;
  }

  let profile: AgentProfileRecord | null = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as unknown;
    if (parsed && typeof parsed === "object") {
      const {
        name: _nameIsTheCards,
        emoji: _emojiIsTheCards,
        ...candidate
      } = parsed as AgentProfileRecord & { name?: unknown; emoji?: unknown };
      // A profile that disagrees with its directory is not this agent's card.
      // Treat it as absent rather than letting it describe the wrong agent.
      if (!candidate.agentId || normalizeAgentId(candidate.agentId) === id) {
        profile = { ...candidate, agentId: id };
      }
    }
  } catch {
    // Malformed or unreadable profile: the agent still exists, it just has no
    // card. Caching the null keeps a broken file from being re-parsed on
    // every call while its mtime is unchanged.
    profile = null;
  }

  profileCache.set(filePath, {
    agentId: id,
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino,
    profile,
  });
  return profile;
}

/** Drop cached profiles. Pass an agentId for a single agent, omit it to clear
 *  everything. Call after an in-process write; external writes are caught by
 *  the per-read stat without this. Clears the agent across every state dir,
 *  since the cache is path-keyed. */
export function clearAgentProfileCache(agentId?: string): void {
  if (agentId === undefined) {
    profileCache.clear();
    return;
  }
  const id = normalizeAgentId(agentId);
  for (const [filePath, entry] of profileCache) {
    if (entry.agentId === id) {
      profileCache.delete(filePath);
    }
  }
}

/** Abbreviations that end in a full stop mid-sentence. Without these, prose
 *  like "Handles U.S. tax filings" truncates to "Handles U.S." -- and profile
 *  strengths routinely carry e.g. / i.e. / vs. / Dr. / Inc. */
const SENTENCE_SAFE_ABBREVIATIONS = new Set([
  "e.g",
  "i.e",
  "etc",
  "vs",
  "approx",
  "dr",
  "mr",
  "mrs",
  "ms",
  "st",
  "inc",
  "ltd",
  "co",
  "no",
  "fig",
  "al",
]);

/** True when the full stop at `index` closes a sentence rather than an
 *  abbreviation or an initial. */
function isSentenceBoundary(text: string, index: number): boolean {
  if (text[index] !== ".") {
    return true;
  } // "!" and "?" never abbreviate here
  const preceding = text.slice(0, index);
  const lastWord = (preceding.match(/[^\s]+$/)?.[0] ?? "").toLowerCase();
  // "U.S." / "A." -- a trailing single letter, optionally dotted.
  if (/(^|\.)[a-z]$/.test(lastWord)) {
    return false;
  }
  if (SENTENCE_SAFE_ABBREVIATIONS.has(lastWord.replace(/^\W+/, ""))) {
    return false;
  }
  return true;
}

/** First sentence of an agent's strengths, capped, for one-line listings.
 *  Profiles carry multi-paragraph prose; a roster must not. */
export function briefFromProfile(profile: AgentProfileRecord | null, maxChars = 140): string {
  // `||` not `??`: persistAgentProfile declares `strengths` required, so an
  // agent forged without strengths text stores "" rather than undefined and
  // would never fall through to description.
  const source = (profile?.strengths || profile?.description || "").replace(/\s+/g, " ").trim();
  if (!source) {
    return "";
  }

  let firstSentence = source;
  const terminator = /[.!?](\s|$)/g;
  let match: RegExpExecArray | null;
  while ((match = terminator.exec(source)) !== null) {
    if (isSentenceBoundary(source, match.index)) {
      firstSentence = source.slice(0, match.index + 1);
      break;
    }
  }

  if (firstSentence.length <= maxChars) {
    return firstSentence;
  }
  // Cap the RESULT at maxChars, ellipsis included, so callers can size a
  // column against it.
  const budget = Math.max(1, maxChars - 3);
  const truncated = firstSentence.slice(0, budget);
  const lastSpace = truncated.lastIndexOf(" ");
  const cut = lastSpace > budget / 2 ? truncated.slice(0, lastSpace) : truncated;
  // Never split a surrogate pair: a lone high surrogate renders as a tofu box.
  const safe = /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
  return `${safe.trimEnd()}...`;
}

/** Resolve the registration entry backing an id, matching listAgentIds'
 *  first-wins rule. Returns a minimal entry for the platform's bootstrap
 *  `main`, which listAgentIds admits with no array row behind it. */
function entryForRegisteredId(cfg: PlayerOneConfig, agentId: string): AgentEntry {
  for (const entry of listAgentEntries(cfg)) {
    if (entry?.id && normalizeAgentId(entry.id) === agentId) {
      return entry;
    }
  }
  return { id: agentId } as AgentEntry;
}

/** Reserved system agents whose role is fixed by what they ARE, not by an
 *  operator-editable card. Passthrough's card has been seen carrying
 *  `role: worker`, which advertises the relay endpoint as an ordinary
 *  teammate; engram's is likewise not a worker. */
const RESERVED_AGENT_ROLES: Record<string, string> = {
  passthrough: "passthrough",
  engram: "engram",
};

function buildRecord(cfg: PlayerOneConfig, agentId: string, env: NodeJS.ProcessEnv): AgentRegistryRecord {
  const entry = entryForRegisteredId(cfg, agentId);
  const profile = readAgentProfile(agentId, env);
  // Its name and emoji are its contact card's, read once.
  const card = readAgentCardName(agentId);
  return {
    agentId,
    entry,
    profile,
    name: agentNameFrom({ agentId, card }),
    ...(card?.emoji ? { emoji: card.emoji } : {}),
    role: RESERVED_AGENT_ROLES[agentId] ?? profile?.role,
    domain: profile?.domain,
    // The block's VALUE, never its presence: `sandbox: {mode: "off"}` is the
    // explicit opt-OUT marker, so an agent carrying it must classify exactly
    // like one with no sandbox key at all. `!!entry.sandbox` reported it as
    // sandboxed, and agents_list then reported it as not dispatchable, so
    // every coordinator reading the roster was told an ordinary agent could
    // not take delegated work (#649; host.example.com's own `main` carried that block,
    // 4bc76147c).
    sandbox: isActiveSandboxMode(entry.sandbox),
    brief: briefFromProfile(profile),
  };
}

/**
 * The registry map: every registered agent, with its profile attached.
 *
 * Keyed off listAgentIds -- the platform's admission projection -- NOT the raw
 * array. That matters: a malformed row (no `id`, or a non-canonical one like
 * "Wanda") normalises to `main` and would otherwise overwrite the real main's
 * record with another agent's name, workspace and tools. Order follows
 * listAgentIds so callers keep configuration order.
 */
export function loadAgentRegistry(
  cfg: PlayerOneConfig,
  opts: { env?: NodeJS.ProcessEnv } = {},
): Map<string, AgentRegistryRecord> {
  const env = opts.env ?? process.env;
  const registry = new Map<string, AgentRegistryRecord>();
  for (const agentId of listAgentIds(cfg)) {
    registry.set(agentId, buildRecord(cfg, agentId, env));
  }
  return registry;
}

/** Single-agent lookup with the same join as loadAgentRegistry, without
 *  building the whole map (one stat, not one per registered agent). Returns
 *  null for an unregistered id, so profile metadata can never admit an
 *  agent. */
export function getAgentRegistryRecord(
  cfg: PlayerOneConfig,
  agentId: string,
  opts: { env?: NodeJS.ProcessEnv } = {},
): AgentRegistryRecord | null {
  const id = normalizeAgentId(agentId);
  if (!isRegisteredAgentId(cfg, id)) {
    return null;
  }
  return buildRecord(cfg, id, opts.env ?? process.env);
}
