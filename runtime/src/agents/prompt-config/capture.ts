import * as crypto from "crypto";
/**
 * What was actually sent to the model, kept for the operator.
 *
 * A hot cache in front of disk, never the store: disk holds every capture (a
 * per-session file plus the agent-level "latest"), and the cache is bounded so
 * an evicted entry is simply read back.
 *
 * Moved out of `plugin/src/prompt-capture.ts` by chunk 13; the seam that
 * carried it (`easy-prompt-capture`) died with chunk 23's cutover, its last
 * plugin consumer. It resolved the workspace
 * through `role-resolvers.ts`'s re-export before the move and now uses the
 * workspace authority directly -- same function, one hop fewer.
 */
import * as fs from "fs/promises";
import * as nodePath from "path";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { resolveAgentWorkspaceDir } from "../registry/agent-workspace.js";

/**
 * Latest-LLM-input capture for an agent. One file per agent, overwritten on
 * every LLM call from any session. The `sessionKey` field on the JSON tells
 * you which session that snapshot belonged to -- so callers don't mistake
 * a session's specific tool loadout for "the agent's base prompt".
 */
export const CAPTURE_FILENAME = ".prompt-capture.json";

/**
 * Per-session capture directory under the agent's workspace. One file per
 * session (hashed sessionKey for filesystem safety), so the user can
 * inspect any specific session's prompt without the per-agent file
 * getting overwritten by whichever session ran most recently.
 *
 *   <agentWorkspaceDir>/captures/<sha256(sessionKey).slice(0,32)>.json
 */
export const CAPTURES_DIRNAME = "captures";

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

function sessionCapturePath(workspaceDir: string, sessionKey: string): string {
  return nodePath.join(workspaceDir, CAPTURES_DIRNAME, `${hashSessionKey(sessionKey)}.json`);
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
 * The cache is on globalThis because Easy evaluates the plugin function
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
 * Retention fix (planning/gateway-memory-retention): this Map is a hot cache,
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
  Symbol.for("easy.prompt-capture.interned-system-prompts.v1"),
  () => new Map<string, string>(),
);

export function setLlmInputCapture(cacheKey: string, data: CapturedLlmInput): void {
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
 * Read persisted capture from disk. When `sessionKey` is supplied, reads
 * the per-session capture file under `<workspaceDir>/captures/`. When omitted,
 * reads the agent-level "latest" file (whichever session most recently fired).
 */
export async function loadCaptureFromDisk(agentId: string, sessionKey?: string): Promise<CapturedLlmInput | null> {
  try {
    const workspaceDir = await resolveAgentWorkspaceDir(agentId);
    const path = sessionKey
      ? sessionCapturePath(workspaceDir, sessionKey)
      : nodePath.join(workspaceDir, CAPTURE_FILENAME);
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
 * Persist capture to disk (fire-and-forget, errors logged). Writes to TWO
 * locations:
 *   1. `<workspaceDir>/captures/<hashedSessionKey>.json` -- per-session,
 *      preserved across other sessions overwriting their own captures.
 *      Use this to inspect a specific session's prompt without the
 *      agent-level file having been overwritten by a different session.
 *   2. `<workspaceDir>/<CAPTURE_FILENAME>` -- agent-level "latest" view
 *      (whichever session fired most recently). Kept for backward compat
 *      with RPC consumers that don't know about per-session captures yet;
 *      now carries `sessionKey` in the JSON so callers can tell which
 *      session it belongs to and know not to read it as "the base".
 */
export function saveCapturedToDisk(
  agentId: string,
  data: CapturedLlmInput,
  logger: { warn: (msg: string) => void },
): void {
  resolveAgentWorkspaceDir(agentId)
    .then(async (workspaceDir) => {
      const payload = JSON.stringify(data) + "\n";
      const agentLevelPath = nodePath.join(workspaceDir, CAPTURE_FILENAME);
      await fs.writeFile(agentLevelPath, payload, "utf-8").catch((err: unknown) => {
        logger.warn(`[prompt-capture] failed to persist agent-level capture for ${agentId}: ${textFromUnknown(err)}`);
      });
      if (data.sessionKey) {
        const sessionPath = sessionCapturePath(workspaceDir, data.sessionKey);
        await fs.mkdir(nodePath.dirname(sessionPath), { recursive: true }).catch(() => {});
        await fs.writeFile(sessionPath, payload, "utf-8").catch((err: unknown) => {
          logger.warn(
            `[prompt-capture] failed to persist per-session capture for ${data.sessionKey}: ${textFromUnknown(err)}`,
          );
        });
      }
    })
    .catch(() => {});
}
