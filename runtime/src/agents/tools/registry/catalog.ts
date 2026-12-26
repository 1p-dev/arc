/**
 * The tool catalog: every tool an agent can discover, with the metadata
 * `tools_search`, `context_search`'s tool source, the `agent.tools.catalogue`
 * RPC and the not-found classifier read. Runtime-owned (plugin migration,
 * chunk 05); the plugin reaches it through `player-one/plugin-sdk/player-one-tool-registry`.
 *
 * Plugin tools are registered via `api.registerTool(factory)`. The plugin's
 * boot sequence wraps that call to record each tool's name/label/description/
 * parameters here (`recordPluginTool`); the wrapper moves with the boot
 * sequence in chunk 23.
 *
 * Native Player One built-in tools (read, write, edit, exec, web_search,
 * web_fetch, image_generate, oc_message, oc_browser, etc.) are NOT recorded
 * through that path -- the LLM still sees them via the API `tools` field on
 * every turn (Anthropic native tool calling). For those the catalog seeds a
 * hardcoded mirror with terse descriptions, so search results cover the full
 * surface area. The mirror is data with a contract of its own (the agent sees
 * these strings): it is pinned by platform-tests/unit/tool-registry-catalogue.test.ts
 * and differs from `agents/tool-catalog.ts` CORE_TOOL_DEFINITIONS in names
 * and descriptions (mirror-vs-catalog.test.ts measures the difference);
 * collapsing the two is a boundary change awaiting a ruling, not a move.
 *
 * ONE catalog per process. The plugin loader evaluates every module behind
 * a plugin-sdk seam a second time in a registry of its own, so a plain
 * module-scoped Map would leave the tools the boot wrapper recorded in one
 * copy and every reader looking at the other. The map lives on
 * `resolveGlobalSingleton`, seeded with the mirror exactly once, and
 * plugin-graph-singleton.test.ts proves the two graphs share it.
 */

import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { teachOwnerOnlyToolName } from "../policy/owner-only.js";
import { TEAMMATE_SEND_TOOL_NAME } from "../policy/teammate-tools.js";
import { tableSummaryFor } from "./tool-summaries.js";
import { listToolsets } from "./toolsets.js";

// Owner-only is NOT catalogue metadata: "is this NAME owner-only" has one
// owner, ../policy/owner-only.ts, which this catalogue teaches when a plugin
// tool registers with `ownerOnly: true` (below). A hand-kept flag here was a
// mirror of the runtime's set and drifted (whatsapp_login was never in it).
interface ToolEntry {
  name: string;
  label?: string;
  /** What teaches the call, written for the model: the schema's own description. */
  description: string;
  /**
   * What the tool is for and when it applies, in a line or two, written for the
   * hydrated `context_search` judge (it reads this, never the schema). The
   * lookup order is the factory's own `summary` on the tool it returns (kept by
   * `recordPluginTool`), then `TOOL_SUMMARIES` in `./tool-summaries.ts` by name
   * (the static mirror rows take theirs the same way), then none, when the
   * description stands in.
   */
  summary?: string;
  parameters?: unknown;
  /** "mcp" rows are never in this registry: an agent's MCP tools are its own (`./mcp-catalogue.ts`). */
  source: "plugin" | "player-one" | "mcp";
}

// ---------------------------------------------------------------------------
// Player One built-in tools (hardcoded -- they live in Player One core, not the
// plugin, but we want them findable via tools_search anyway). Descriptions
// kept short. The full schema for any built-in tool is on the model's native
// tools field every turn -- this is just for the search/list affordance.
// ---------------------------------------------------------------------------

const PLAYER_ONE_BUILTIN: ReadonlyArray<Omit<ToolEntry, "source">> = [
  { name: "read", description: "Read file contents" },
  { name: "write", description: "Create or overwrite files" },
  { name: "edit", description: "Make precise edits to files" },
  { name: "exec", description: "Run shell commands (pty available for TTY-required CLIs)" },
  { name: "process", description: "Manage background exec sessions" },
  { name: "web_search", description: "Search the web" },
  { name: "web_fetch", description: "Fetch and extract readable content from a URL" },
  {
    name: "gateway",
    description: "Restart, apply config, or run updates on the running gateway process",
  },
  {
    name: "image_generate",
    description: "Generate images with the configured image-generation model",
  },
  {
    name: "decide",
    description:
      "Ask a connected judgment model (TypeSafe Jev) typed questions about a piece of text and get probabilities back. Needs a judgment provider connected under Admin > Accounts & Pools",
  },
  {
    name: "embeddings",
    description:
      "Compare texts by meaning with the instance's embedding model: rank items against a query, find near-duplicates, or get the vectors",
  },
  {
    name: "connections",
    description:
      "What is connected (Google, Gmail, Microsoft, Dropbox, OneDrive, Box, email inboxes) and what each gives; use a connected account's API without its token; set one up or remove it (main agent only)",
  },
  {
    name: "channel_pairing",
    description: "List and approve pending inbound DM pairing requests for configured messaging channels",
  },
  {
    name: "channel_inbound",
    description:
      "Read and change what happens to an inbound message on a channel account, and dry-run an email account's inbound filters",
  },
  {
    name: "permission_request",
    description:
      "Ask the operator for more access for yourself or another agent (a permission mode, tools, or a sandboxed agent's workspaces or admin rights); they answer on a card",
  },
  {
    name: "webhook",
    description: "Create, list, and revoke persistent inbound webhook endpoints",
  },
  {
    name: "oc_browser",
    description: "Control a browser (status/start/stop/profiles/tabs/snapshot/screenshot/actions)",
  },
  {
    name: "oc_cron",
    description: "Manage gateway cron jobs (status/list/add/update/remove/run/wake)",
  },
  {
    name: "oc_image",
    description: "Analyze images with a vision model (single or batch up to 20)",
  },
  { name: "oc_message", description: "Send, delete, and manage messages via channel plugins" },
  {
    name: "oc_nodes",
    description:
      "Discover and control paired nodes and the user's own computers (status/describe/devices/forget/rename/screen_capture/displays/windows/notify/camera/photos/location/notifications). On a Sidekick computer, shell commands go through the exec tool with host node, not run or invoke.",
  },
  { name: "oc_pdf", description: "Analyze PDF documents with a model (single or batch up to 10)" },
  {
    name: "oc_resource_status",
    description:
      "Read the container's resource envelope: memory used vs limit (cgroup-aware), pressure state, CPU, top processes by memory, disk usage per mount with a space breakdown, and a recommendation. Check before spawning subagents or running memory- or disk-heavy commands.",
  },
  {
    name: "summarise_file",
    description:
      "Inspect and summarise large readable text, source, Word, Excel, PowerPoint, PDF, EPUB or MSG files from their original path. Supported documents are converted to a temporary on-disk Markdown file and read in bounded chunks, keeping their contents out of the current chat context.",
  },
  {
    name: "timer",
    description:
      "Schedule a bounded, restart-safe callback into the current chat, list the chat's pending timers, or cancel one early; one-shot timers auto-delete after the final run.",
  },
  {
    name: "teammate",
    description:
      "Start a chat with an agent, message an exact session, move a running session to another manager, reparent a division, or place finished sessions off the tree as top-level chats. Active recipients are steered and idle recipients start a turn.",
  },
  {
    name: TEAMMATE_SEND_TOOL_NAME,
    description:
      "Send a message to an exact existing agent session by sessionKey or label, to an agent on a connected instance by agentId, or in a shared chat by to. The send-only form of teammate: it starts no chat.",
  },
  {
    name: "chat_folders",
    description:
      "List and organise the current Project's chats in nested sidebar folders, including paging, assignment, reparenting, ordering and safe subtree deletion.",
  },
  {
    name: "phone_line",
    description:
      "Give this agent a telephone number: register a phone line (a key plus a webhook for a telephony provider such as Vapi), list, test, update and remove lines, prepare a chat for an outbound call, and control the live call (say, add-message, end).",
  },
  {
    name: "oc_session_status",
    description: "Show session status card (usage + time + cost). Also sets per-session model overrides.",
  },
  {
    name: "oc_sessions_history",
    description:
      "Read bounded session transcript data as a compact User/Agent chat by default. Accepts a canonical sessionKey or the session:...@entryId reference from context_search. Set includeSystem=true for typed system events or format='json' for the structured diagnostic payload. Start with aroundEntry, then follow the returned older/newer cursor; use range for an inclusive sequence range, turnRange for durable numbered turns, or limit for a bounded tail. maxBytes controls the message budget. Every returned message retains its __playerOne marker. Tool calls/results, assistant reasoning and per-turn metadata are omitted by default; opt in with includeTools, includeReasoning or includeTurnInfo.",
  },
  {
    name: "session_reports",
    description:
      "Fetch compaction history summaries for one visible session, including navigation anchors and covered entry or turn ranges",
  },
  { name: "oc_sessions_list", description: "List sessions with optional filters" },
  {
    name: "oc_sessions_spawn",
    description:
      "Deprecated compatibility: starts a legacy helper session. For an Arc agent chat or a coding harness use teammate(action=start); a harness is an agent of its own, started by its agentId.",
  },
  { name: "oc_subagents", description: "List, kill, or steer spawned sub-agents" },
  { name: "oc_tts", description: "Convert text to speech" },
  {
    name: "oc_agents_list",
    description:
      "Authoritative roster of Arc agents for teammate and task dispatch, each with role, domain and a one-line description. Supports agentId / detail / all",
  },
];

const registry = resolveGlobalSingleton<Map<string, ToolEntry>>(Symbol.for("player-one.tool-registry.catalog"), () => {
  const seeded = new Map<string, ToolEntry>();
  for (const t of PLAYER_ONE_BUILTIN) {
    const summary = tableSummaryFor(t.name);
    seeded.set(t.name, { ...t, ...(summary ? { summary } : {}), source: "player-one" });
  }
  return seeded;
});

// ---------------------------------------------------------------------------
// Plugin tool capture (called by the plugin's api.registerTool wrapper in
// plugin/index.ts, and by core-tools-install's recorder api)
// ---------------------------------------------------------------------------

export function recordPluginTool(def: {
  name?: string;
  label?: string;
  description?: string;
  /** The judge-facing summary a factory sets on its tool (`AnyAgentTool.summary`); it wins over the table. */
  summary?: string;
  parameters?: unknown;
  ownerOnly?: boolean;
}): void {
  if (!def?.name || typeof def.name !== "string") {
    return;
  }
  if (!def.description || typeof def.description !== "string") {
    return;
  }
  if (def.name === "teammate_message" || def.name === "teammate_broadcast") {
    return;
  }
  // A plugin tool's `ownerOnly: true` is its declaration; the boot probe is
  // the first place the gateway sees it, so the name set learns it here
  // (before any run constructs the tool) rather than the catalogue carrying
  // a flag of its own.
  if (def.ownerOnly === true) {
    teachOwnerOnlyToolName(def.name);
  }
  // The factory's own summary, one line, wins; without one the table's entry for
  // the name stands; a name neither knows carries none.
  const ownSummary = typeof def.summary === "string" ? def.summary.replace(/\s+/g, " ").trim() : "";
  const summary = ownSummary || tableSummaryFor(def.name);
  registry.set(def.name, {
    name: def.name,
    label: typeof def.label === "string" ? def.label : undefined,
    description: def.description,
    ...(summary ? { summary } : {}),
    parameters: def.parameters,
    source: "plugin",
  });
}

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------

export function listTools(): ToolEntry[] {
  return Array.from(registry.values()).toSorted((a, b) => a.name.localeCompare(b.name));
}

export function getTool(name: string): ToolEntry | undefined {
  return registry.get(name);
}

/** Words a request carries that name nothing: they matched half the catalogue
 *  by substring ("an" inside "manage", "for" inside "platform"). */
const SEARCH_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "of",
  "to",
  "in",
  "on",
  "at",
  "by",
  "for",
  "from",
  "with",
  "into",
  "is",
  "it",
  "its",
  "this",
  "that",
  "be",
  "as",
  "do",
  "does",
  "can",
  "will",
  "my",
  "me",
  "our",
  "your",
  "we",
  "you",
  "please",
  "up",
  "out",
  "one",
  "some",
  "any",
]);

function searchStem(word: string): string {
  const w = word.toLowerCase();
  if (w.length > 5 && w.endsWith("ing")) {
    return w.slice(0, -3);
  }
  if (w.length > 5 && w.endsWith("ion")) {
    // "creation" and "create" must meet: both become "creat".
    return w.slice(0, -3);
  }
  if (w.length > 4 && w.endsWith("ed")) {
    return w.slice(0, -2);
  }
  if (w.length > 4 && w.endsWith("es")) {
    return w.slice(0, -2);
  }
  if (w.length > 3 && w.endsWith("s")) {
    return w.slice(0, -1);
  }
  if (w.length > 4 && w.endsWith("e")) {
    // "create" -> "creat", "write" -> "writ": the same stem as their -ing,
    // -ed and -ion forms above.
    return w.slice(0, -1);
  }
  return w;
}

/**
 * Request verbs that mean a tool's name segment without using its word: "start
 * a job" is a `job_create`, "stop the job" a `job_cancel`. Keyed and valued by
 * stem. A synonym hit on a name segment scores 2 (a direct hit scores 3), so
 * the intent verb separates the job tools where every one of them carries
 * "job" and the descriptions all mention starting something.
 */
const SEARCH_SYNONYMS: ReadonlyMap<string, readonly string[]> = new Map([
  ["start", ["creat"]],
  ["make", ["creat"]],
  ["new", ["creat"]],
  ["begin", ["creat"]],
  ["launch", ["creat"]],
  ["spawn", ["creat"]],
  ["add", ["creat"]],
  ["stop", ["cancel"]],
  ["halt", ["cancel"]],
  ["abort", ["cancel"]],
  ["kill", ["cancel"]],
  ["end", ["cancel"]],
  ["remov", ["delet"]],
  ["drop", ["delet"]],
  ["purg", ["delet"]],
  ["destroy", ["delet"]],
  ["trash", ["delet"]],
  ["show", ["list"]],
  ["view", ["list"]],
  ["see", ["list"]],
  ["edit", ["updat"]],
  ["chang", ["updat"]],
  ["modif", ["updat"]],
  ["renam", ["updat"]],
  ["check", ["statu"]],
  ["progress", ["statu"]],
]);

/** The searchable words of a phrase: split on anything that is not a letter or
 *  digit, drop stopwords and one- or two-letter fragments, stem the rest. */
function searchWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !SEARCH_STOPWORDS.has(w))
    .map(searchStem);
}

/** Two stems name the same thing when one begins with the other ("creat" from
 *  "creating" against "create"; "job" against "jobs"). */
function stemsMatch(a: string, b: string): boolean {
  return a === b || (a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a)));
}

/**
 * Each tool's place in its toolset: the lowest index across every toolset that
 * lists it. A tool no toolset lists is absent.
 *
 * A request that names a family and nothing else -- `context_search` with
 * keywords "job haiku" and no question to read -- ties every job tool on the
 * name segment, and a tie broken on the name answered `debug_job_trace` then
 * `job_cancel`, with `job_create` nowhere in the two rows the [tools] group
 * shows (tenant-1a2b3c4e, 0.3.244 shakedown, abnormality 3). The words cannot
 * settle that tie, but the toolset table can: it is the catalogue's own account
 * of each family, and its member order is authored -- `job-admin` reads
 * "Create, list, close, and inspect jobs" and lists `job_create` first. So a
 * family tie -- both tools matched on a name segment -- is settled by that
 * order before the name, and the keyword path answers what the question path
 * answers for a job-shaped ask. A tie on description mentions alone is not a
 * family and still breaks by name. Derived per search from a constant table:
 * cheap, and nothing to hold.
 */
function toolsetPlaces(): Map<string, number> {
  const places = new Map<string, number>();
  for (const set of listToolsets()) {
    set.tools.forEach((tool, index) => {
      const known = places.get(tool);
      if (known === undefined || index < known) {
        places.set(tool, index);
      }
    });
  }
  return places;
}

/**
 * Keyword search over the catalogue. Each distinct request word scores once
 * per tool: 3 when it names a segment of the tool's name (`job` in
 * `job_create`), 2 when it appears in the label, 1 when it appears in the
 * description; a synonym of a name segment (`start` for `create`) adds 2, of
 * a label word 1; an exact name match adds 5 when the word reads as a name
 * (see `exactNameEligible`). Words are stemmed and matched by prefix, so
 * "creating jobs" and "job creation" find `job_create` ("Create Job") ahead
 * of the other job tools, which a bare "job" cannot separate (every job tool
 * carries it). Stopwords and fragments under three letters are ignored; "for"
 * and "a" used to hand the win to whichever description repeated them. Ties
 * break by source (plugin > Player One, since plugin tools are usually what the
 * operator just installed); a tie between two tools the request named by a
 * segment of their names (a family tie) then breaks by the tool's place in its
 * toolset (see `toolsetPlaces`); every tie breaks by name last.
 *
 * `extra` rows are scored beside the registry's: the calling agent's MCP
 * tools, which only the agent's own runs know (`./mcp-catalogue.ts`).
 */
export function searchTools(query: string, limit = 10, extra: readonly ToolEntry[] = []): ToolEntry[] {
  const rawTerms = new Set(query.toLowerCase().split(/\s+/).filter(Boolean));
  const terms = Array.from(new Set(searchWords(query)));
  if (terms.length === 0) {
    // An empty query lists the catalogue; a query made only of stopwords and
    // fragments names nothing and gets nothing.
    return rawTerms.size === 0 ? listTools().slice(0, limit) : [];
  }
  // A word that IS a tool's name earns the exact-name bonus only when it reads
  // as a name: it carries a separator (`job_create`) or the request is one or
  // two words long. Inside a sentence, "write" in "start a job to write
  // haikus" is a verb, and the bonus put the `write` tool ahead of every job
  // tool (mai, 2026-09-16).
  const exactNameEligible = (raw: string) => /[^a-z0-9]/.test(raw) || rawTerms.size <= 2;

  const scored: Array<{ entry: ToolEntry; score: number; nameHit: boolean }> = [];
  for (const entry of [...registry.values(), ...extra]) {
    const name = entry.name.toLowerCase();
    const nameStems = name
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .map(searchStem);
    const labelStems = searchWords(entry.label ?? "");
    const descriptionStems = searchWords(entry.description);
    let score = 0;
    let nameHit = false;
    if (rawTerms.has(name) && exactNameEligible(name)) {
      score += 5;
    }
    for (const term of terms) {
      if (nameStems.some((s) => stemsMatch(s, term))) {
        score += 3;
        nameHit = true;
      } else if (labelStems.some((s) => stemsMatch(s, term))) {
        score += 2;
      } else if (descriptionStems.some((s) => stemsMatch(s, term))) {
        score += 1;
      }
      const synonyms = SEARCH_SYNONYMS.get(term);
      if (synonyms) {
        if (nameStems.some((s) => synonyms.some((syn) => stemsMatch(s, syn)))) {
          score += 2;
        } else if (labelStems.some((s) => synonyms.some((syn) => stemsMatch(s, syn)))) {
          score += 1;
        }
      }
    }
    if (score > 0) {
      scored.push({ entry, score, nameHit });
    }
  }

  const places = toolsetPlaces();
  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    if (a.entry.source !== b.entry.source) {
      return a.entry.source === "plugin" ? -1 : 1;
    }
    if (a.nameHit && b.nameHit) {
      const placeA = places.get(a.entry.name) ?? Number.POSITIVE_INFINITY;
      const placeB = places.get(b.entry.name) ?? Number.POSITIVE_INFINITY;
      if (placeA !== placeB) {
        return placeA - placeB;
      }
    }
    return a.entry.name.localeCompare(b.entry.name);
  });

  return scored.slice(0, limit).map((s) => s.entry);
}

export type { ToolEntry };
