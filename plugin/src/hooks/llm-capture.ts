import * as nodePath from "path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import {
  type CapturedLlmInput,
  captureCacheKey,
  getLlmInputCache,
  saveCapturedToDisk,
  summariseTools,
} from "../prompt-capture.js";
import { workspaceList } from "../tools/workspace-manager.js";
import { emitWorkspaceFilesUpdated } from "../events/publishers.js";
import { detectToolFailure, recordToolFailure } from "../turn-failures.js";
import { recordToolCallOutcome } from "../tool-not-found-tracker.js";

/** Tool names whose successful invocation should emit workspace.files.updated. */
const FILE_WRITE_TOOLS = new Set(["write", "edit"]);

/**
 * Install three hooks that share the prompt-capture machinery:
 *
 *   - `after_tool_call` — records per-session tool-call failures (so the
 *     next prompt build can remind the agent to save the fix to a skill)
 *     AND fires `workspace.files.updated` events when the built-in
 *     write/edit tools modify a known workspace's contents.
 *   - `llm_input` — capture the latest system prompt + user prompt +
 *     summarised tools list for the agent into `prompt-capture`'s Map
 *     (plus disk persistence). Token counts are reset to null here and
 *     filled in by the `llm_output` hook when the provider response
 *     lands.
 *   - `llm_output` — patch the captured entry with actual usage numbers
 *     once the provider response lands. Adds `input + cacheRead +
 *     cacheWrite` so the displayed value reflects the FULL input context
 *     the LLM processed (cost differs between buckets but size is what
 *     matters for UI display).
 *
 * The workspace cache is per-evaluation because each plugin eval gets its
 * own closure; that's fine since the cache holds derived data that's
 * cheap to re-fetch every 30s.
 */
export function installLlmCaptureHooks(api: OpenClawPluginApi): void {
  const llmInputCache = getLlmInputCache();

  // Workspace lookup cache for the `after_tool_call` hook so we don't
  // round-trip to the DB on every tool call.
  let cachedWorkspaces: Array<{ id: string; localPath: string }> | null = null;
  let cacheTime = 0;
  async function getWorkspaceCache() {
    const now = Date.now();
    if (!cachedWorkspaces || now - cacheTime > 30_000) {
      cachedWorkspaces = (await workspaceList()).map((w: any) => ({ id: w.id, localPath: nodePath.resolve(w.localPath) }));
      cacheTime = now;
    }
    return cachedWorkspaces;
  }

  api.on("after_tool_call", async (event: any, ctx: any) => {
    const tn = event?.toolName;

    // Record tool-call failures into the per-session failure tracker so the
    // next prompt build can remind the agent to save the fix to a skill.
    // detectToolFailure() handles all the heuristics (explicit error flags,
    // non-zero exit codes, shell-style error markers in text output).
    try {
      const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "";
      if (sessionKey && tn) {
        const rawResult = event?.result ?? event?.output ?? event?.toolResult;
        const failure = detectToolFailure({
          isError: event?.isError,
          error: event?.error,
          result: rawResult,
        });
        // Skip recording exploratory failures (resource probes returning
        // not_found, idempotent task lifecycle retries, dependency waits).
        // They're expected outcomes -- recording them would arm the
        // success-after-failure hint and trigger an unwanted save-the-lesson
        // ceremony on the next successful call. See EXPLORATORY_ERROR_CODES.
        if (failure && !failure.exploratory) recordToolFailure(sessionKey, tn, failure.summary);
        // Track consecutive "Tool X not found" failures so the next prompt
        // build can break the agent out of a retry loop with a strong
        // warning. Catches the long-tail case where the in-memory promotion
        // store died (gateway restart) AND disk persistence + history
        // self-healing both missed.
        recordToolCallOutcome({
          sessionKey,
          toolName: typeof tn === "string" ? tn : undefined,
          isError: !!event?.isError,
          resultText: typeof rawResult === "string"
            ? rawResult
            : (typeof event?.error === "string" ? event.error : ""),
        });
      }
    } catch { /* never break the hook chain on failure tracking */ }

    if (tn === "write" || tn === "edit" || tn === "apply_diff" || tn === "patch" || (typeof tn === "string" && /write|edit|file/i.test(tn))) {
      api.logger.info(`[after_tool_call] toolName=${tn} params_keys=${Object.keys(event?.params ?? {}).join(",")}`);
    }
    if (!FILE_WRITE_TOOLS.has(tn)) return;
    const filePath = event?.params?.path ?? event?.params?.file_path ?? event?.params?.filePath;
    if (typeof filePath !== "string") { api.logger.info(`[after_tool_call] no path in params for ${tn}`); return; }
    try {
      const resolved = nodePath.resolve(filePath);
      const workspaces = await getWorkspaceCache();
      for (const ws of workspaces) {
        if (resolved.startsWith(ws.localPath + nodePath.sep) || resolved === ws.localPath) {
          api.logger.info(`[after_tool_call] matched workspace=${ws.id} for ${tn} path=${filePath}`);
          const relativePath = nodePath.relative(ws.localPath, resolved).replace(/\\/g, "/");
          emitWorkspaceFilesUpdated(ws.id, {
            action: event.toolName,
            origin: "builtin_tool",
            ...(relativePath && relativePath !== "." ? { path: relativePath } : {}),
          });
          break;
        }
      }
    } catch (err) { api.logger.warn(`[after_tool_call] error: ${err}`); }
  });

  api.on(
    "llm_input",
    async (event: any, ctx: any) => {
      const agentId = ctx?.agentId;
      const systemPrompt = event?.systemPrompt;
      if (!agentId || typeof systemPrompt !== "string") return;
      const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : null;
      // Reset token counts to null here -- they'll be filled in by the
      // llm_output hook below when the provider response lands. Stale
      // values from a previous turn would mis-represent the new capture.
      const data: CapturedLlmInput = {
        systemPrompt,
        userPrompt: typeof event.prompt === "string" ? event.prompt : "",
        historyCount: Array.isArray(event.historyMessages) ? event.historyMessages.length : 0,
        provider: typeof event.provider === "string" ? event.provider : "",
        model: typeof event.model === "string" ? event.model : "",
        imagesCount: typeof event.imagesCount === "number" ? event.imagesCount : 0,
        tools: summariseTools(event.tools),
        capturedAt: Date.now(),
        sessionKey,
        inputTokens: null,
        outputTokens: null,
      };
      llmInputCache.set(captureCacheKey(agentId, sessionKey), data);
      saveCapturedToDisk(agentId, data, api.logger);
    },
  );

  // Patch actual token usage onto the most recent capture for this agent.
  // Fires after the provider response lands. OpenClaw forwards usage as
  // `{ input, output, cacheRead, cacheWrite, totalTokens }`. For display
  // purposes we want the FULL input context the LLM processed, which with
  // prompt caching splits into three buckets:
  //   input       = new/uncached input (often tiny when caching hits)
  //   cacheRead   = cached context read from prior turns
  //   cacheWrite  = new context written to the cache this turn
  // Effective input tokens = input + cacheRead + cacheWrite. That's what
  // the LLM actually saw and what maps back to the system prompt + history
  // + user message in size terms (cost differs between buckets).
  api.on(
    "llm_output",
    (event: any, ctx: any) => {
      const agentId = ctx?.agentId;
      if (!agentId) return;
      const usage = event?.usage;
      if (!usage) return;
      const input = typeof usage.input === "number" ? usage.input : 0;
      const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
      const cacheWrite = typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0;
      const totalInput = input + cacheRead + cacheWrite;
      const output = typeof usage.output === "number" ? usage.output : null;
      if (totalInput === 0 && output == null) return;
      const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : null;
      const cacheKey = captureCacheKey(agentId, sessionKey);
      const cached = llmInputCache.get(cacheKey);
      if (!cached) return;
      const updated: CapturedLlmInput = {
        ...cached,
        inputTokens: totalInput > 0 ? totalInput : cached.inputTokens ?? null,
        outputTokens: output ?? cached.outputTokens ?? null,
      };
      llmInputCache.set(cacheKey, updated);
      saveCapturedToDisk(agentId, updated, api.logger);
    },
  );
}
