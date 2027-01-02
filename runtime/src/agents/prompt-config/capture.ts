import * as crypto from "crypto";
/**
 * What was actually sent to the model, kept for the operator -- off unless an
 * operator turns it on.
 *
 * A hot cache in front of disk, never the store: disk holds every capture (a
 * per-session file plus the agent-level "latest"), and the cache is bounded so
 * an evicted entry is simply read back.
 *
 * Two things changed on 2026-09-14, both operator rulings:
 *
 *  - The feature is GATED on `diagnostics.promptCapture`, default false.
 *    Nothing is captured, cached or written while it is off, and the surfaces
 *    that read captures say so rather than showing an empty list.
 *  - Captures no longer live in the agent's WORKSPACE. They sat at
 *    `<workspace>/captures/` and `<workspace>/.prompt-capture.json`, which is
 *    customer-visible file tree: Fold indexed them from workspace-root
 *    attachments (16,141 files, ~1.9 GB on 2026-09-14, one
 *    workspace holding 8,111), cloud sync uploaded them to the customer's
 *    drive, and memory search returned Player One's own prompt text. They now live
 *    beside the other per-agent diagnostics, under the agent's STATE directory
 *    -- the same neighbourhood as `model-copy/` (`sessions/model-copy-capture.ts`),
 *    which is on the PVC, is attached to no Fold project, is synced to no drive
 *    and is nobody's file tree. `workspaces/prompt-capture-cleanup.ts` removes
 *    what the old location left behind on existing tenants.
 *
 * Moved out of `plugin/src/prompt-capture.ts` by chunk 13; the seam that
 * carried it (`player-one-prompt-capture`) died with chunk 23's cutover, its last
 * plugin consumer.
 */
import * as fs from "fs/promises";
import * as nodePath from "path";
import { resolvePlayerOneAgentDir } from "../../canon/paths.js";
import { createConfigIO, getRuntimeConfigSnapshot } from "../../config/io.js";
import { writeFileAtomic } from "../../infra/atomic-write.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { textFromUnknown } from "../../shared/unknown-text.js";

/**
 * Per-agent capture directory, under the agent's own state directory:
 *
 *   <stateDir>/agents/<agentId>/prompt-capture/<sha256(sessionKey)[0,32]>.json
 *   <stateDir>/agents/<agentId>/prompt-capture/latest.json
 *
 * One file per session, so an operator can inspect a specific session's prompt
 * without whichever session ran most recently having overwritten it, plus the
 * agent-level "latest" copy. The `sessionKey` field on the JSON says which
 * session a snapshot belonged to -- so a caller does not mistake one session's
 * tool loadout for "the agent's base prompt".
 */
export const PROMPT_CAPTURE_DIRNAME = "prompt-capture";

/** The agent-level "latest" capture, inside that directory. */
export const PROMPT_CAPTURE_LATEST_FILENAME = "latest.json";

/** What every reader says when the switch is off. One sentence, one spelling. */
export const PROMPT_CAPTURE_DISABLED_REASON = "prompt capture is off (diagnostics.promptCapture)";

/**
 * The switch, shared across BOTH module graphs.
 *
 * Player One evaluates this module twice: once in the gateway and once in the plugin
 * loader's graph, where the `llm_input` hook that writes captures actually
 * runs. The config module is evaluated twice with it, and the plugin graph's
 * copy holds no runtime snapshot at all -- so a switch read straight off
 * `getRuntimeConfigSnapshot()` answers "off" in the one graph that does the
 * capturing, on an instance the operator switched on. The cache below has been
 * on `globalThis` since 2026-05-18 for the same reason;
 * `capture.plugin-graph-singleton.test.ts` drives both graphs and pins it.
 *
 * So the switch lives in one symbol-keyed cell that both graphs resolve, and
 * `at` is when it was last read from a config.
 */
const promptCaptureSwitch = resolveGlobalSingleton(Symbol.for("player-one.prompt-capture.switch.v1"), () => ({
  enabled: false,
  at: 0,
}));

/** How long the plugin graph trusts the cell before reading the config itself. */
const SWITCH_MAX_AGE_MS = 15_000;

function publishPromptCaptureSwitch(enabled: boolean): boolean {
  promptCaptureSwitch.enabled = enabled;
  promptCaptureSwitch.at = Date.now();
  return enabled;
}

/**
 * Is the feature on?
 *
 * The gateway graph holds the runtime config snapshot, which a config write
 * replaces in process (`config/io.ts`'s `setRuntimeConfigSnapshot`), so it
 * answers from memory and keeps the shared cell current -- an operator flipping
 * `diagnostics.promptCapture` through the ordinary config RPC needs no restart.
 * The plugin graph has no snapshot: it takes the cell, and re-reads the config
 * file itself when nothing has refreshed the cell for 15 seconds. That is the
 * same shape the workspace lookup in `sessions/llm-capture-hooks.ts` already
 * uses on this path, for the same reason: a bounded staleness beats either a
 * config load per turn or a switch only a restart can move.
 *
 * Unknown reads as OFF. The feature is opt-in diagnostics; defaulting an
 * unknown to "write 200 KB per turn into the customer's instance" is exactly
 * the mistake this ruling corrects.
 */
export function isPromptCaptureEnabled(): boolean {
  const snapshot = getRuntimeConfigSnapshot();
  if (snapshot) {
    return publishPromptCaptureSwitch(snapshot.diagnostics?.promptCapture === true);
  }
  if (Date.now() - promptCaptureSwitch.at <= SWITCH_MAX_AGE_MS) {
    return promptCaptureSwitch.enabled;
  }
  try {
    return publishPromptCaptureSwitch(createConfigIO().loadConfig()?.diagnostics?.promptCapture === true);
  } catch {
    // An unreadable config is not a reason to start capturing, nor to stop if
    // the last answer was yes: keep what the cell holds and try again later.
    promptCaptureSwitch.at = Date.now();
    return promptCaptureSwitch.enabled;
  }
}

/** The directory captures for this agent live in. */
export function promptCaptureDir(agentId: string): string {
  return nodePath.join(resolvePlayerOneAgentDir(agentId), PROMPT_CAPTURE_DIRNAME);
}

/**
 * How many per-session captures survive in one agent's capture directory.
 *
 * Nothing deleted one until #730: a production tenant carried 589 captures
 * (94 MB) across four workspace-root Fold projects, and 8,111 (143 MB) in a
 * single passthrough workspace. The Observe views list recent sessions, so a
 * small cap costs nothing anybody asked for, and `model-copy/` has capped
 * itself the same way (`pruneModelCopyCaptures`) all along.
 */
export const CAPTURES_KEEP = 20;

/**
 * Age bound applied alongside the count cap. An agent that ran twice in August
 * should not still be handing the operator an August prompt dump as if it
 * described the agent today; the agent-level "latest" file is what answers
 * "what does this agent send now".
 */
export const CAPTURES_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** The names this module writes: `<sha256(sessionKey)[0,32]>.json`, nothing else. */
const SESSION_CAPTURE_FILE_RE = /^[0-9a-f]{32}\.json$/;

export interface CapturedTool {
  name: string;
  description: string;
  schema: unknown;
}

export interface CapturedLlmInput {
  systemPrompt: string;
  userPrompt: string;
  historyCount: number;
  provider: string;
  model: string;
  imagesCount: number;
  tools: CapturedTool[];
  capturedAt: number;
  /** Session this capture belongs to. Same value across every turn of the
   *  same conversation. Null only for very old captures written before the
   *  field existed. */
  sessionKey?: string | null;
  /** Actual input token count from the provider's response, filled in by
   *  the `llm_output` hook once usage data is available. Null until the
   *  first response lands; stale captures (still running) will still be
   *  null even though capturedAt is set. Prefer this over UI char-based
   *  estimates when present. */
  inputTokens?: number | null;
  /** Actual output token count from the provider's response. Same
   *  nullability semantics as inputTokens. */
  outputTokens?: number | null;
}

function hashSessionKey(sessionKey: string): string {
  return crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 32);
}

function sessionCapturePath(agentId: string, sessionKey: string): string {
  return nodePath.join(promptCaptureDir(agentId), `${hashSessionKey(sessionKey)}.json`);
}

function latestCapturePath(agentId: string): string {
  return nodePath.join(promptCaptureDir(agentId), PROMPT_CAPTURE_LATEST_FILENAME);
}

/**
 * Reduce a raw Pi SDK tool definition to the three fields the UI needs.
 * Pi tools are class instances with closures and runtime state attached; we
 * only want the name, human description, and JSON parameter schema so the
 * capture file stays small and serialisable.
 */
export function summariseTool(raw: any): CapturedTool | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const name = typeof raw.name === "string" ? raw.name : "";
  if (!name) {
    return null;
  }
  const description = typeof raw.description === "string" ? raw.description : "";
  const schema = raw.parameters ?? raw.inputSchema ?? raw.input_schema ?? raw.schema ?? null;
  return { name, description, schema };
}

export function summariseTools(raw: unknown): CapturedTool[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: CapturedTool[] = [];
  for (const t of raw) {
    const s = summariseTool(t);
    if (s) {
      out.push(s);
    }
  }
  return out;
}

/**
 * The cache is on globalThis because Player One evaluates the plugin function
 * separately for hooks (agent runner) and runtime methods (server context),
 * creating separate closures. Without a shared reference the llm_input hook
 * would write to one Map while the RPC handler reads from another.
 *
 * Keyed by `${agentId}::${sessionKey || ""}` so different sessions of the
 * same agent don't overwrite each other in memory. The "" fallback covers
 * pre-sessionKey captures and synthetic hook firings without a session.
 */
export function getLlmInputCache(): Map<string, CapturedLlmInput> {
  const g = globalThis as any;
  if (!g.__llmInputCache) {
    g.__llmInputCache = new Map<string, CapturedLlmInput>();
  }
  return g.__llmInputCache as Map<string, CapturedLlmInput>;
}

/**
 * Retention fix (private-repo/1p/plans/gateway-memory-retention/): this Map is a hot cache,
 * not the store -- disk holds every capture (per-session file plus agent-level
 * latest, see saveCapturedToDisk / loadCaptureFromDisk). Unbounded, it kept
 * one full system prompt (~200KB) plus tool schemas alive per (agent, session)
 * pair ever seen, and one-shot session keys made that grow with uptime: it was
 * one of the three retainers behind the runtime heap-OOM restarts. All writes
 * go through this bounded setter; eviction is oldest-write-first and evicted
 * entries are served from disk on demand.
 */
const LLM_INPUT_CACHE_MAX_ENTRIES = 64;

/**
 * Latest system prompt per agent, for interning. Captures for the same agent
 * carry byte-identical prompts between config changes, so a value compare
 * against the pooled copy lets every cache entry share one string instead of
 * holding its own ~200KB duplicate. The compare is O(length) with an O(1)
 * length-mismatch reject -- microseconds against the LLM call it rides on.
 * Bounded by the number of agents; a changed prompt replaces the pooled entry
 * and the old string lives only as long as entries that still reference it.
 */
const internedSystemPromptByAgent = resolveGlobalSingleton(
  Symbol.for("player-one.prompt-capture.interned-system-prompts.v1"),
  () => new Map<string, string>(),
);

export function setLlmInputCapture(cacheKey: string, data: CapturedLlmInput): void {
  // The switch guards the CACHE as well as the disk. Off, a ~200 KB system
  // prompt per (agent, session) pair must not accumulate in the heap either:
  // an unbounded version of this Map was one of the three retainers behind the
  // runtime heap-OOM restarts, and a bounded one still holds 64 of them.
  if (!isPromptCaptureEnabled()) {
    return;
  }
  const agentId = cacheKey.split("::", 1)[0] ?? cacheKey;
  const pooled = internedSystemPromptByAgent.get(agentId);
  if (pooled !== undefined && pooled === data.systemPrompt) {
    data.systemPrompt = pooled;
  } else if (data.systemPrompt) {
    internedSystemPromptByAgent.set(agentId, data.systemPrompt);
  }
  const cache = getLlmInputCache();
  // Delete-then-set keeps insertion order as recency order, so the eviction
  // below drops the stalest key rather than the busiest.
  if (cache.has(cacheKey)) {
    cache.delete(cacheKey);
  }
  cache.set(cacheKey, data);
  while (cache.size > LLM_INPUT_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
}

export function captureCacheKey(agentId: string, sessionKey?: string | null): string {
  return `${agentId}::${sessionKey || ""}`;
}

function parseCapture(parsed: any): CapturedLlmInput | null {
  if (!parsed || typeof parsed.systemPrompt !== "string" || typeof parsed.capturedAt !== "number") {
    return null;
  }
  return {
    systemPrompt: parsed.systemPrompt,
    userPrompt: parsed.userPrompt ?? "",
    historyCount: parsed.historyCount ?? 0,
    provider: parsed.provider ?? "",
    model: parsed.model ?? "",
    imagesCount: parsed.imagesCount ?? 0,
    tools: Array.isArray(parsed.tools) ? parsed.tools : [],
    capturedAt: parsed.capturedAt,
    sessionKey: typeof parsed.sessionKey === "string" ? parsed.sessionKey : null,
    inputTokens: typeof parsed.inputTokens === "number" ? parsed.inputTokens : null,
    outputTokens: typeof parsed.outputTokens === "number" ? parsed.outputTokens : null,
  };
}

/**
 * Read a persisted capture. When `sessionKey` is supplied, reads that session's
 * file under the agent's capture directory; when omitted, the agent-level
 * "latest" (whichever session most recently fired). Null while the switch is
 * off -- there is nothing current to read, and the old workspace location is
 * not consulted: `workspaces/prompt-capture-cleanup.ts` deletes it.
 */
export async function loadCaptureFromDisk(agentId: string, sessionKey?: string): Promise<CapturedLlmInput | null> {
  if (!isPromptCaptureEnabled()) {
    return null;
  }
  try {
    const path = sessionKey ? sessionCapturePath(agentId, sessionKey) : latestCapturePath(agentId);
    const raw = await fs.readFile(path, "utf-8");
    const full = parseCapture(JSON.parse(raw));
    if (full) {
      const cacheKey = captureCacheKey(agentId, full.sessionKey ?? sessionKey);
      setLlmInputCapture(cacheKey, full);
      return full;
    }
  } catch {
    /* missing or invalid */
  }
  return null;
}

/**
 * Keep the agent's capture directory bounded: the newest `keep` files by mtime
 * survive, anything past `maxAgeMs` does not, and `keepFile` is never taken.
 *
 * Only files this module writes are candidates. Something else in the
 * directory -- an operator's note, an export, a future sibling format -- is
 * not ours to delete, which is why the name has to match the hash shape and
 * not merely end in `.json`.
 *
 * `keepFile` is the capture the caller has just written. It is the newest file
 * in the directory by construction, but only until two writes land in the same
 * millisecond, and a copied or clock-skewed workspace can hand it an mtime
 * older than the bound; protecting it by name means a session can always read
 * back the capture its own turn produced.
 *
 * Never throws: this runs behind a fire-and-forget write on the LLM path, and
 * a directory that cannot be read is simply not pruned.
 */
export async function pruneSessionCaptures(
  capturesDir: string,
  options: { keep?: number; maxAgeMs?: number; now?: number; keepFile?: string } = {},
): Promise<string[]> {
  const keep = options.keep ?? CAPTURES_KEEP;
  const maxAgeMs = options.maxAgeMs ?? CAPTURES_MAX_AGE_MS;
  const now = options.now ?? Date.now();
  const protectedName = options.keepFile ? nodePath.basename(options.keepFile) : null;

  let names: string[];
  try {
    names = (await fs.readdir(capturesDir)).filter((name) => SESSION_CAPTURE_FILE_RE.test(name));
  } catch {
    return [];
  }

  const dated = (
    await Promise.all(
      names.map(async (name) => {
        try {
          const stat = await fs.stat(nodePath.join(capturesDir, name));
          return { name, at: stat.mtimeMs };
        } catch {
          return undefined;
        }
      }),
    )
  ).filter((entry): entry is { name: string; at: number } => entry !== undefined);

  // Newest first. The name is the tiebreak so a directory whose captures share
  // an mtime millisecond prunes the same way every time rather than by
  // whatever order the filesystem happened to enumerate.
  dated.sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));

  const removed: string[] = [];
  for (const [index, entry] of dated.entries()) {
    if (entry.name === protectedName) {
      continue;
    }
    const tooMany = index >= keep;
    const tooOld = maxAgeMs > 0 && now - entry.at > maxAgeMs;
    if (!tooMany && !tooOld) {
      continue;
    }
    try {
      await fs.unlink(nodePath.join(capturesDir, entry.name));
      removed.push(entry.name);
    } catch {
      // A capture removed underneath us is exactly what we wanted.
    }
  }
  return removed;
}

/**
 * Per-directory write queues, shared across both the gateway and plugin-loader
 * module graphs. Serialising writes per capture directory prevents an earlier
 * capture (`llm_input` or an overlapping turn) from finishing after a newer one
 * (`llm_output` or a later turn) and overwriting it on disk. Entries remove
 * themselves once the tail settles so the map never retains idle directories.
 */
const promptCaptureWriteQueues = resolveGlobalSingleton(
  Symbol.for("player-one.prompt-capture.write-queues.v1"),
  () => new Map<string, Promise<void>>(),
);

/**
 * Persist a capture (fire-and-forget, errors logged). Writes TWO files under
 * `<stateDir>/agents/<agentId>/prompt-capture/`:
 *
 *   1. `<sha256(sessionKey)[0,32]>.json` -- per session, so one session's
 *      prompt survives every other session writing its own.
 *   2. `latest.json` -- the agent-level "latest" view (whichever session fired
 *      most recently). It carries `sessionKey` in the JSON so a caller can tell
 *      which session it belongs to and not read it as "the base".
 *
 * Paths and payload are snapshotted synchronously before queuing, writes run
 * one at a time per capture directory, and each file is replaced atomically so
 * concurrent readers never see a truncated file and an older write cannot
 * overtake a newer one.
 *
 * A no-op while `diagnostics.promptCapture` is off, which is the default: the
 * writer is the whole cost of this feature, so the switch is checked here and
 * not only at the hook.
 */
export function saveCapturedToDisk(
  agentId: string,
  data: CapturedLlmInput,
  logger: { warn: (msg: string) => void },
): void {
  if (!isPromptCaptureEnabled()) {
    return;
  }
  const dir = promptCaptureDir(agentId);
  const latestPath = nodePath.join(dir, PROMPT_CAPTURE_LATEST_FILENAME);
  const sessionKey = data.sessionKey ?? null;
  const sessionPath = sessionKey ? nodePath.join(dir, `${hashSessionKey(sessionKey)}.json`) : null;
  let payload: string;
  try {
    payload = `${JSON.stringify(data)}\n`;
  } catch {
    /* diagnostics must never break a turn */
    return;
  }

  const prev = promptCaptureWriteQueues.get(dir) ?? Promise.resolve();
  const task = prev
    .catch(() => undefined)
    .then(async () => {
      try {
        await fs.mkdir(dir, { recursive: true });
      } catch (err: unknown) {
        // The directory is the whole feature here: one that cannot be created is
        // worth a warn line, not a silent pod that captures nothing for the rest
        // of its life.
        logger.warn(`[prompt-capture] failed to create the capture directory for ${agentId}: ${textFromUnknown(err)}`);
        return;
      }
      try {
        await writeFileAtomic(latestPath, payload).catch((err: unknown) => {
          logger.warn(`[prompt-capture] failed to persist agent-level capture for ${agentId}: ${textFromUnknown(err)}`);
        });
        if (sessionPath) {
          await writeFileAtomic(sessionPath, payload).catch((err: unknown) => {
            logger.warn(
              `[prompt-capture] failed to persist per-session capture for ${sessionKey}: ${textFromUnknown(err)}`,
            );
          });
          // Retention rides the write, as `model-copy/` does: one capture per
          // session forever is what grew a single workspace to 143 MB and put
          // prompt dumps in front of Fold's summariser (#730). The file just
          // written is protected explicitly -- it is the newest, but only until
          // two writes share a millisecond.
          await pruneSessionCaptures(dir, { keepFile: sessionPath });
        }
      } catch {
        /* diagnostics must never break a turn */
      }
    });
  const settled = task.finally(() => {
    if (promptCaptureWriteQueues.get(dir) === settled) {
      promptCaptureWriteQueues.delete(dir);
    }
  });
  promptCaptureWriteQueues.set(dir, settled);
}
