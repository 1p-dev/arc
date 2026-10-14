import * as nodePath from "path";
import {
  clearFailures,
  detectToolFailure,
  isDirectSkillSave,
  recordToolFailure,
} from "../agents/memory/turn-failures.js";
import { recordLlmInput, recordLlmOutput } from "../agents/pi-embedded-runner/turn-timing-hooks.js";
import {
  type CapturedLlmInput,
  captureCacheKey,
  getLlmInputCache,
  isPromptCaptureEnabled,
  saveCapturedToDisk,
  setLlmInputCapture,
  summariseTools,
} from "../agents/prompt-config/capture.js";
import { relativeWithin } from "../canon/paths.js";
import { emitWorkspaceFilesUpdated } from "../infra/domain-events/publishers.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { workspaceList } from "../workspaces/manager.js";

/**
 * Moved out of `plugin/src/hooks/llm-capture.ts` by plugin-migration chunk 09
 * series B, body verbatim. The runtime has no core-side typed-hook
 * registration -- chunk 22 decides that for every remaining hook -- so
 * `plugin/index.ts` still calls this installer, through
 * `player-one/plugin-sdk/player-one-session-index`, from the same line it always did. The
 * three hooks keep their names, their registration order and their bytes.
 */

/** Tool names whose successful invocation should emit workspace.files.updated. */
const FILE_WRITE_TOOLS = new Set(["write", "edit"]);

/**
 * Install three hooks that share the prompt-capture machinery:
 *
 *   - `after_tool_call` — records per-session tool-call failures (so the
 *     next prompt build can remind the agent to save the fix to a skill)
 *     AND fires `workspace.files.updated` events when the built-in
 *     write/edit tools modify a known workspace's contents.
 *   - `llm_input` — while `diagnostics.promptCapture` is on, capture the
 *     latest system prompt + user prompt +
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
export function installLlmCaptureHooks(api: PlayerOnePluginApi): void {
  const llmInputCache = getLlmInputCache();

  // Workspace lookup cache for the `after_tool_call` hook so we don't
  // round-trip to the DB on every tool call.
  let cachedWorkspaces: Array<{ id: string; localPath: string }> | null = null;
  let cacheTime = 0;
  async function getWorkspaceCache() {
    const now = Date.now();
    if (!cachedWorkspaces || now - cacheTime > 30_000) {
      cachedWorkspaces = (await workspaceList()).map((w: any) => ({
        id: w.id,
        localPath: nodePath.resolve(w.localPath),
      }));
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
          toolName: tn,
          isError: event?.isError,
          error: event?.error,
          result: rawResult,
          // Carry the structured details envelope so a RETURNED {status:"error"}
          // failure is recorded (it would otherwise read as a success here too).
          details: event?.details ?? rawResult?.details,
        });
        // Skip recording exploratory failures (resource probes returning
        // not_found, idempotent task lifecycle retries, dependency waits).
        // They're expected outcomes -- recording them would arm the
        // success-after-failure hint and trigger an unwanted save-the-lesson
        // ceremony on the next successful call. See EXPLORATORY_ERROR_CODES.
        if (failure && !failure.exploratory) {
          recordToolFailure(sessionKey, tn, failure.summary);
        }
        if (!failure && isDirectSkillSave(tn, event?.params)) {
          clearFailures(sessionKey);
        }
        // NOTE: consecutive-failure loop counting (the "Tool X not found" /
        // repeated-identical-failure tracker) now happens in the
        // before_message_write hook (assistant-images.ts), synchronous with the
        // inline STOP-directive decision. Doing it there — on the tool-result
        // channel — is what lets the loop-break fire mid-run, and keeping it in a
        // single place avoids double-counting the streak.
      }
    } catch {
      /* never break the hook chain on failure tracking */
    }

    if (
      tn === "write" ||
      tn === "edit" ||
      tn === "apply_diff" ||
      tn === "patch" ||
      (typeof tn === "string" && /write|edit|file/i.test(tn))
    ) {
      api.logger.info(`[after_tool_call] toolName=${tn} params_keys=${Object.keys(event?.params ?? {}).join(",")}`);
    }
    if (!FILE_WRITE_TOOLS.has(tn)) {
      return;
    }
    const filePath = event?.params?.path ?? event?.params?.file_path ?? event?.params?.filePath;
    if (typeof filePath !== "string") {
      api.logger.info(`[after_tool_call] no path in params for ${tn}`);
      return;
    }
    try {
      const resolved = nodePath.resolve(filePath);
      const workspaces = await getWorkspaceCache();
      for (const ws of workspaces) {
        // Through the canon API, and the remainder from the same call: the
        // workspace root is PERSISTED and the tool's path arrives by the agent
        // workspace route. Raw, no match meant no `workspace.files.updated`
        // event at all, and the remainder is what the event carries.
        const matched = relativeWithin(ws.localPath, resolved);
        if (matched !== null) {
          api.logger.info(`[after_tool_call] matched workspace=${ws.id} for ${tn} path=${filePath}`);
          const relativePath = matched.replace(/\\/g, "/");
          emitWorkspaceFilesUpdated(ws.id, {
            action: event.toolName,
            origin: "builtin_tool",
            ...(relativePath && relativePath !== "." ? { path: relativePath } : {}),
          });
          break;
        }
      }
    } catch (err) {
      api.logger.warn(`[after_tool_call] error: ${textFromUnknown(err)}`);
    }
  });

  api.on("llm_input", async (event: any, ctx: any) => {
    const agentId = ctx?.agentId;
    // Turn timing (PLAYER_ONE_TURN_TIMING=1): mark "request is about to hit the
    // provider", before the capture guards below — timing must record even
    // when there is nothing to capture.
    recordLlmInput(agentId ?? "unknown", typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "");
    // `diagnostics.promptCapture`, default off (operator, 2026-09-14). Checked
    // here as well as inside the store so that nothing is summarised, copied or
    // allocated on a turn nobody asked to capture: `summariseTools` walks every
    // tool schema, and the object below holds the whole system prompt.
    if (!isPromptCaptureEnabled()) {
      return;
    }
    const systemPrompt = event?.systemPrompt;
    if (!agentId || typeof systemPrompt !== "string") {
      return;
    }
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
    setLlmInputCapture(captureCacheKey(agentId, sessionKey), data);
    saveCapturedToDisk(agentId, data, api.logger);
  });

  // Patch actual token usage onto the most recent capture for this agent.
  // Fires after the provider response lands. Player One forwards usage as
  // `{ input, output, cacheRead, cacheWrite, totalTokens }`. For display
  // purposes we want the FULL input context the LLM processed, which with
  // prompt caching splits into three buckets:
  //   input       = new/uncached input (often tiny when caching hits)
  //   cacheRead   = cached context read from prior turns
  //   cacheWrite  = new context written to the cache this turn
  // Effective input tokens = input + cacheRead + cacheWrite. That's what
  // the LLM actually saw and what maps back to the system prompt + history
  // + user message in size terms (cost differs between buckets).
  api.on("llm_output", (event: any, ctx: any) => {
    const agentId = ctx?.agentId;
    // Turn timing companion to the llm_input mark above: the provider
    // response (full stream) has landed. Before the usage guards — a
    // response with no usage payload still ends the provider span.
    recordLlmOutput(agentId ?? "unknown", typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "");
    if (!agentId || !isPromptCaptureEnabled()) {
      return;
    }
    const usage = event?.usage;
    if (!usage) {
      return;
    }
    const input = typeof usage.input === "number" ? usage.input : 0;
    const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
    const cacheWrite = typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0;
    const totalInput = input + cacheRead + cacheWrite;
    const output = typeof usage.output === "number" ? usage.output : null;
    if (totalInput === 0 && output == null) {
      return;
    }
    const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : null;
    const cacheKey = captureCacheKey(agentId, sessionKey);
    const cached = llmInputCache.get(cacheKey);
    if (!cached) {
      return;
    }
    const updated: CapturedLlmInput = {
      ...cached,
      inputTokens: totalInput > 0 ? totalInput : (cached.inputTokens ?? null),
      outputTokens: output ?? cached.outputTokens ?? null,
    };
    setLlmInputCapture(cacheKey, updated);
    saveCapturedToDisk(agentId, updated, api.logger);
  });
}
