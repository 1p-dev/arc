/**
 * Flowdown flow search provider for context_search.
 *
 * Builds per-directory in-memory indices of `FLOW.md` files and scores
 * queries against name / description / trigger / step names using the
 * same Snowball-stemmed keyword approach that skills-sync uses.
 *
 * Two scopes are supported on each call:
 *   - **agent workspace** -- the current agent's own `flows/` directory.
 *     Hits from here get a score boost, because the agent's own flows are
 *     almost always the right answer when they match.
 *   - **global / default workspace** -- shared flows living in the default
 *     workspace's `flows/` directory. Matched without a boost.
 *
 * When both paths resolve to the same directory, results are deduped by
 * absolute path -- the agent-local tag wins.
 *
 * Kept in plugin/src/ (not flowdown/lib/) so the Flowdown engine core
 * stays dep-light -- this file pulls in snowball-stemmers, which
 * flowdown/lib/ deliberately avoids.
 */

import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { newStemmer } from "snowball-stemmers";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { parseFlow } from "./lib/parser.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SearchableFlow {
  /** Declared flow name from `# Flow: <name>` */
  name: string;
  /** One-line description under the flow header */
  description: string;
  /** Trigger prose -- searchable but not displayed */
  trigger: string;
  /** Step headings, joined with spaces -- searchable for intent matches */
  stepNames: string[];
  /** Absolute path to the .flow.md */
  path: string;
  /** True when the hit comes from the agent's own workspace `flows/` dir. */
  isAgentLocal: boolean;
  /**
   * One-line entry-point summary for direct-callable flows. Empty when
   * the source has no `## Entry Point`. Shown in context_search results
   * so a consuming agent sees the call signature alongside the flow
   * name. Format: `(arg1, arg2?, arg3=default)`.
   */
  entryPointSummary: string;
  /**
   * Workspace UUID that owns this flow's directory, when the caller
   * supplied it via `FlowSearchOptions`. Populated at search time from
   * `agentWorkspaceId` / `globalWorkspaceId` based on `isAgentLocal`,
   * so an agent reading the result can use it directly for follow-up
   * calls (flow_describe, flow_runs_start, etc.).
   */
  workspaceId?: string;
}

export interface FlowSearchOptions {
  /** The calling agent's workspace local path. Its `flows/` dir is boosted. */
  agentWorkspacePath?: string;
  /**
   * The default / global workspace local path. Its `flows/` dir is searched
   * without a boost. Skipped if the same as `agentWorkspacePath`.
   */
  globalWorkspacePath?: string;
  /** Workspace id for `agentWorkspacePath` -- stamped onto agent-local hits. */
  agentWorkspaceId?: string;
  /** Workspace id for `globalWorkspacePath` -- stamped onto global hits. */
  globalWorkspaceId?: string;
}

interface IndexedFlow {
  flow: SearchableFlow;
  nameStems: string[];
  descStems: string[];
  triggerStems: string[];
  stepStems: string[];
  allStems: string[];
}

interface DirFlowIndex {
  /** Absolute path to the `flows/` directory that was scanned. */
  flowsDir: string;
  indexed: IndexedFlow[];
  builtAt: number;
}

// ---------------------------------------------------------------------------
// Cache (keyed by absolute flows/ directory, not workspace id)
// ---------------------------------------------------------------------------

/**
 * ONE index cache per process, on a global symbol rather than a module `const`.
 *
 * `plugin/src/tools/context-search.ts` reaches this module through the
 * `player-one-flowdown-tools` seam, which the plugin loader compiles in a graph of
 * its own. (`files_search` joined it in the runtime on 2026-08-30 and imports
 * this file directly; the seam still carries the cache for context_search.) Two caches would not fail loudly: `invalidateFlowSearchIndex`
 * called in one graph leaves the other's entry standing, so a flow edited on
 * disk keeps answering from the stale index until the 60-second TTL expires --
 * a search that quietly returns the previous version of a flow, which reads as
 * a slow index rather than as a bug.
 */
const INDEX_CACHE_KEY = Symbol.for("player-one.flowdown.search.dir-index");
const INDEX_TTL_MS = 60_000;

function indexCache(): Map<string, DirFlowIndex> {
  return resolveGlobalSingleton(INDEX_CACHE_KEY, () => new Map<string, DirFlowIndex>());
}

export function invalidateFlowSearchIndex(workspaceLocalPath?: string): void {
  const cache = indexCache();
  if (!workspaceLocalPath) {
    cache.clear();
    return;
  }
  const key = flowsDirFor(workspaceLocalPath);
  cache.delete(key);
}

function flowsDirFor(workspaceLocalPath: string): string {
  return nodePath.resolve(nodePath.join(workspaceLocalPath, "flows"));
}

// ---------------------------------------------------------------------------
// Stemmer
// ---------------------------------------------------------------------------

const englishStemmer = newStemmer("english");

function stem(word: string): string {
  return englishStemmer.stem(word.toLowerCase());
}

function tokenise(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/-/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1)
    .map(stem);
}

// ---------------------------------------------------------------------------
// Discovery + indexing
// ---------------------------------------------------------------------------

function walkFlowFiles(dir: string): string[] {
  const out: string[] = [];
  function visit(current: string) {
    let entries: nodeFs.Dirent[];
    try {
      entries = nodeFs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = nodePath.join(current, e.name);
      if (e.isFile() && e.name === "FLOW.md") {
        out.push(full);
      } else if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "scripts" && e.name !== "node_modules") {
        visit(full);
      }
    }
  }
  visit(dir);
  return out;
}

function entryForFile(file: string, isAgentLocal: boolean): SearchableFlow | null {
  try {
    const content = nodeFs.readFileSync(file, "utf-8");
    const flow = parseFlow(content, nodePath.basename(file));
    if (!flow.name) {
      return null;
    }
    return {
      name: flow.name,
      description: flow.description ?? "",
      trigger: flow.trigger ?? "",
      stepNames: flow.steps.map((s) => s.name),
      path: nodePath.resolve(file),
      isAgentLocal,
      entryPointSummary: flow.entryPoint ? buildEntryPointSummary(flow.entryPoint) : "",
    };
  } catch {
    return null;
  }
}

// Compact one-line signature for the search snippet. The parser
// captures raw bullets; we read them directly here rather than
// depending on the linter having run. Format:
// `(arg1, arg2?, arg3=default)` -- required without suffix, optional
// with `?`, default with `=value`.
const EP_SUMMARY_BULLET = /^-\s+`([^`]+)`\s*(?:\(([^)]*)\))?/;
function buildEntryPointSummary(entryPoint: { rawBullets: string[] }): string {
  if (entryPoint.rawBullets.length === 0) {
    return "()";
  }
  const parts: string[] = [];
  for (const raw of entryPoint.rawBullets) {
    const m = raw.match(EP_SUMMARY_BULLET);
    if (!m) {
      continue;
    }
    const name = m[1].trim();
    const mods = (m[2] || "").split(",").map((p) => p.trim());
    let required = false;
    let defaultValue: string | undefined;
    for (const p of mods) {
      if (/^required$/i.test(p)) {
        required = true;
      } else if (/^optional$/i.test(p)) {
        required = false;
      } else {
        const dm = p.match(/^default\s+(.+)$/i);
        if (dm) {
          defaultValue = dm[1].trim();
        }
      }
    }
    if (defaultValue !== undefined) {
      parts.push(`${name}=${defaultValue}`);
    } else if (required) {
      parts.push(name);
    } else {
      parts.push(`${name}?`);
    }
  }
  return `(${parts.join(", ")})`;
}

function buildDirIndex(flowsDir: string, isAgentLocal: boolean): DirFlowIndex {
  const indexed: IndexedFlow[] = [];
  if (nodeFs.existsSync(flowsDir)) {
    for (const file of walkFlowFiles(flowsDir)) {
      const flow = entryForFile(file, isAgentLocal);
      if (!flow) {
        continue;
      }
      const nameStems = tokenise(flow.name);
      const descStems = tokenise(flow.description);
      const triggerStems = tokenise(flow.trigger);
      const stepStems = flow.stepNames.flatMap(tokenise);
      indexed.push({
        flow,
        nameStems,
        descStems,
        triggerStems,
        stepStems,
        allStems: [...nameStems, ...descStems, ...triggerStems, ...stepStems],
      });
    }
  }
  return {
    flowsDir,
    indexed,
    builtAt: Date.now(),
  };
}

function getOrBuildDirIndex(workspaceLocalPath: string, isAgentLocal: boolean): DirFlowIndex {
  const flowsDir = flowsDirFor(workspaceLocalPath);
  const cache = indexCache();
  const existing = cache.get(flowsDir);
  if (existing && Date.now() - existing.builtAt < INDEX_TTL_MS) {
    // An index can be cached as "global" then re-queried as "agent-local" on
    // a different call. Re-tag the entries so the scorer sees the right
    // provenance without re-reading disk.
    if (existing.indexed.some((e) => e.flow.isAgentLocal !== isAgentLocal)) {
      for (const e of existing.indexed) {
        e.flow.isAgentLocal = isAgentLocal;
      }
    }
    return existing;
  }
  const index = buildDirIndex(flowsDir, isAgentLocal);
  cache.set(flowsDir, index);
  return index;
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/**
 * Agent-local flows get a score multiplier. 1.5x chosen by analogy with
 * skills-sync's 1.15x boost for workspace-local skills -- flows are rarer
 * and more targeted, so we weight provenance more aggressively.
 */
const AGENT_LOCAL_BOOST = 1.5;

/**
 * Score a flow against stemmed query words.
 *
 * Matches the skills-sync scorer:
 *   - exact stem match in combined text: +1
 *   - prefix match (>= 3 chars either side): +0.5
 *   - name match bonus: +2
 *   - description match bonus: +1
 *   - step-name match bonus: +0.5
 *   - normalise by query length
 *   - agent-local boost applied at the end
 */
function scoreFlow(entry: IndexedFlow, queryStemmed: string[]): number {
  if (queryStemmed.length === 0) {
    return 0;
  }

  let score = 0;
  for (const qStem of queryStemmed) {
    const inAll = entry.allStems.includes(qStem);
    const prefixMatch =
      !inAll &&
      entry.allStems.some((s) => (s.startsWith(qStem) && qStem.length >= 3) || (qStem.startsWith(s) && s.length >= 3));

    if (inAll || prefixMatch) {
      score += inAll ? 1 : 0.5;
      if (
        entry.nameStems.includes(qStem) ||
        entry.nameStems.some(
          (s) => (s.startsWith(qStem) && qStem.length >= 3) || (qStem.startsWith(s) && s.length >= 3),
        )
      ) {
        score += 2;
      }
      if (entry.descStems.includes(qStem)) {
        score += 1;
      }
      if (entry.stepStems.includes(qStem)) {
        score += 0.5;
      }
    }
  }

  const normalised = score / queryStemmed.length;
  return entry.flow.isAgentLocal ? normalised * AGENT_LOCAL_BOOST : normalised;
}

// ---------------------------------------------------------------------------
// Public search API
// ---------------------------------------------------------------------------

/**
 * Search flows in the given workspaces. Agent-local hits get a score
 * boost and always outrank an otherwise-equal global hit. If the two
 * workspace paths resolve to the same `flows/` dir, results are deduped
 * and treated as agent-local.
 *
 * Empty query returns empty array.
 */
export function searchFlows(query: string, opts: FlowSearchOptions, limit: number = 5): SearchableFlow[] {
  if (!query) {
    return [];
  }
  const queryStemmed = tokenise(query);
  if (queryStemmed.length === 0) {
    return [];
  }

  const agentDir = opts.agentWorkspacePath ? flowsDirFor(opts.agentWorkspacePath) : null;
  const globalDir = opts.globalWorkspacePath ? flowsDirFor(opts.globalWorkspacePath) : null;
  const sameDir = agentDir && globalDir && agentDir === globalDir;

  const entries: IndexedFlow[] = [];
  if (opts.agentWorkspacePath) {
    entries.push(...getOrBuildDirIndex(opts.agentWorkspacePath, true).indexed);
  }
  if (opts.globalWorkspacePath && !sameDir) {
    entries.push(...getOrBuildDirIndex(opts.globalWorkspacePath, false).indexed);
  }

  const scored = entries.map((entry) => ({ entry, score: scoreFlow(entry, queryStemmed) })).filter((r) => r.score > 0);

  // Dedupe by absolute path -- if the same file is in both dirs (unusual
  // but possible via symlinks), keep the agent-local variant.
  const byPath = new Map<string, { entry: IndexedFlow; score: number }>();
  for (const r of scored) {
    const key = r.entry.flow.path;
    const existing = byPath.get(key);
    if (!existing) {
      byPath.set(key, r);
    } else if (r.entry.flow.isAgentLocal && !existing.entry.flow.isAgentLocal) {
      byPath.set(key, r);
    } else if (r.score > existing.score) {
      byPath.set(key, r);
    }
  }

  return [...byPath.values()]
    .toSorted((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => {
      const f = r.entry.flow;
      const workspaceId = f.isAgentLocal ? opts.agentWorkspaceId : opts.globalWorkspaceId;
      return workspaceId ? { ...f, workspaceId } : f;
    });
}
