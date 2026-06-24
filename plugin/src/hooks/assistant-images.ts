import * as nodePath from "path";
import * as os from "os";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import {
  type SavedAssistantImage,
  detectAssistantImages,
  saveAssistantImages,
} from "../assistant-images.js";
import { resolveWorkspaceIdForLocalPathSync } from "../coordination-context.js";
import {
  consumeSuccessHint,
  detectToolFailure,
  TOOL_FAILURE_INLINE_HINT,
  TOOL_SUCCESS_AFTER_FAILURE_HINT,
} from "../turn-failures.js";
import {
  getInlineLoopStop,
  matchNotFoundTool,
  recordToolCallOutcome,
  resetFailureLoop,
} from "../tool-not-found-tracker.js";
import { classifyNotFound, type NotFoundCase } from "../agent-tool-allowlist.js";

/** Flatten a tool-result message body (+ runtime error) to scannable text for
 *  the failure-loop tracker. Covers string and content-array shapes. */
function extractToolResultText(content: unknown, error: unknown): string {
  const parts: string[] = [];
  if (typeof content === "string") {
    parts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === "object" && typeof (block as any).text === "string") {
        parts.push((block as any).text);
      }
    }
  }
  if (typeof error === "string") parts.push(error);
  return parts.join("\n");
}

/**
 * Install the two hooks that handle assistant-generated and tool-generated
 * images, plus the tool-result inline hint prepending logic that piggybacks
 * on the same `before_message_write` event:
 *
 *   - `llm_output` (async) — for assistant messages that contain native
 *     image blocks (GPT-4o, Gemini), decode each block, save the bytes
 *     under `<workspace>/media/generated/`, and stash the saved metadata
 *     in `globalThis.__assistantImageCache` keyed by sessionKey. The sync
 *     `before_message_write` below looks this up.
 *   - `before_message_write` — three concerns:
 *
 *       1. For `toolResult` messages, gather any `mediaUrls` from
 *          `details.media` into `globalThis.__toolMediaCache` so the next
 *          assistant message can attach them. Also prepend
 *          `TOOL_FAILURE_INLINE_HINT` for failures, or
 *          `TOOL_SUCCESS_AFTER_FAILURE_HINT` for the FIRST success after a
 *          recorded failure (consumed via `consumeSuccessHint`).
 *       2. For `assistant` messages, drain both caches (assistant + tool)
 *          and build a single `<chat-attachments>` manifest stamped into
 *          the last text block. Files are moved into the workspace's
 *          `media/generated/` dir so they end up under workspace control
 *          (and Fold indexes them on the next sync).
 *       3. Image-only assistant responses get a synthetic text block so
 *          the UI has something to render under the attachments.
 *
 * Both caches live on `globalThis.__*` to survive EasyClaw's double-eval
 * of the plugin module (hook context vs gateway context, separate
 * closures).
 */
export function installAssistantImagesHook(api: OpenClawPluginApi): void {
  // Cache of recently saved images keyed by sessionKey, so the sync
  // before_message_write hook can look up what the async llm_output saved.
  // Use globalThis to share across dual-eval contexts (EasyClaw evaluates
  // the plugin twice -- hooks vs gateway methods -- with separate closures).
  const G = globalThis as any;
  if (!G.__assistantImageCache) G.__assistantImageCache = new Map<string, SavedAssistantImage[]>();
  if (!G.__toolMediaCache) G.__toolMediaCache = new Map<string, string[]>();
  const assistantImageCache: Map<string, SavedAssistantImage[]> = G.__assistantImageCache;
  const toolMediaCache: Map<string, string[]> = G.__toolMediaCache;

  api.on("llm_output", async (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) return;
    const msg = _event.lastAssistant;
    if (!msg || typeof msg !== "object") return;
    const content = (msg as Record<string, unknown>).content;
    if (!Array.isArray(content)) return;

    // Quick check: any image blocks?
    const detected = detectAssistantImages(content);
    if (detected.length === 0) return;

    const agentId = ctx.agentId ?? "main";
    const agentEntry = (ctx.config?.agents?.list ?? []).find(
      (a: any) => a.id === agentId || (a.default && agentId === "main"),
    );
    const workspaceDir =
      agentEntry?.workspace ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
    const mediaDir = nodePath.join(workspaceDir, "media", "generated");

    try {
      const saved = await saveAssistantImages({
        content,
        mediaDir,
        logger: api.logger,
      });
      if (saved.length > 0) {
        assistantImageCache.set(sessionKey, saved);
        api.logger.info(
          `assistant-images: saved ${saved.length} image(s) from ${_event.model ?? "unknown"} to ${mediaDir}`,
        );
        // Expire from cache after 30s (before_message_write should fire well within that)
        setTimeout(() => assistantImageCache.delete(sessionKey), 30_000);
      }
    } catch (err) {
      api.logger.warn(`assistant-images: llm_output image save failed: ${err}`);
    }
  });

  api.on("before_message_write", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) return;
    const msg = _event.message;
    if (!msg) return;

    // A user message is genuine new direction — clear any failure-loop streak so
    // an old stuck-tool state can never carry into a fresh request.
    if (msg.role === "user") {
      resetFailureLoop(sessionKey);
      return;
    }

    // Track media URLs from toolResult messages (image_generate, etc.)
    if (msg.role === "toolResult") {
      const details = msg.details as Record<string, unknown> | undefined;
      const media = details?.media as Record<string, unknown> | undefined;
      const urls = media?.mediaUrls;
      if (Array.isArray(urls) && urls.length > 0) {
        const existing = toolMediaCache.get(sessionKey) ?? [];
        for (const u of urls) {
          if (typeof u === "string" && u.length > 0) existing.push(u);
        }
        toolMediaCache.set(sessionKey, existing);
        setTimeout(() => toolMediaCache.delete(sessionKey), 60_000);
      }

      // Prepend a leading hint to tool results when relevant. Frontier
      // models may down-weight these as potential prompt-injection, but
      // they can still prime the next thought toward saving — belt +
      // braces alongside the trusted system-prompt warning.
      //   - failure                       → TOOL_FAILURE_INLINE_HINT
      //   - success after recorded failure → TOOL_SUCCESS_AFTER_FAILURE_HINT
      //     (the "fix worked" moment where the agent is most likely to
      //     skip the save and deliver the answer)
      try {
        // Count consecutive failures HERE — synchronous and ordered — so the
        // STOP decision below sees the up-to-date streak. The tool result is the
        // ONLY channel that updates between tool calls within a single run, so
        // loop-breaking has to ride it (the system prompt is frozen mid-run).
        const isError = !!(msg as any).isError;
        const toolName =
          typeof (msg as any).toolName === "string" ? (msg as any).toolName : undefined;
        const resultText = extractToolResultText(msg.content, (msg as any).error);

        // Classify a "Tool X not found" failure so the inline STOP can be
        // case-correct (unknown / not-loaded / policy-denied) instead of the
        // one-size "just tools_load it" that loops on policy-denied tools.
        // Synchronous + best-effort (the hook is sync; an async read would be
        // dropped). Any miss leaves the case undefined -> case-agnostic wording.
        let notFoundCase: NotFoundCase | undefined;
        let canSelfGrant: boolean | undefined;
        if (isError) {
          const matchedTool = matchNotFoundTool(resultText);
          if (matchedTool) {
            const nfTool = toolName?.trim() || matchedTool;
            const agentId = (typeof ctx.agentId === "string" && ctx.agentId) || "main";
            try {
              const classified = classifyNotFound({ agentId, toolName: nfTool });
              notFoundCase = classified.notFoundCase;
              canSelfGrant = classified.canSelfGrant;
            } catch {
              /* best-effort: fall back to the case-agnostic STOP wording */
            }
          }
        }
        recordToolCallOutcome({ sessionKey, toolName, isError, resultText, notFoundCase, canSelfGrant });

        const failure = detectToolFailure({
          isError: (msg as any).isError,
          error: (msg as any).error,
          result: msg.content,
          // Pass details so a RETURNED failure ({status:"error"} with isError
          // false — e.g. a failed oc_message send) is seen as a failure. Without
          // this the success-after-failure hint mis-fired on a real failure.
          details: (msg as any).details,
        });
        let prefix: string | null = null;
        // Priority 1: loop-break STOP. If the agent is stuck retrying an unloaded
        // or repeatedly-failing tool, tell it to STOP — not "save the lesson".
        const loopStop = getInlineLoopStop(sessionKey);
        // Skip the save hint for exploratory failures (probes returning not_found,
        // idempotent task lifecycle retries, dependency waits, AND unloaded-tool
        // errors which the loop tracker owns). The error body still surfaces
        // unchanged; we just don't tack on "go read agent-memory and save the
        // lesson" -- there's nothing learnable. See EXPLORATORY_ERROR_CODES and
        // UNKNOWN_TOOL_ERROR_REGEX in turn-failures.ts.
        if (loopStop) {
          prefix = loopStop;
        } else if (failure && !failure.exploratory) {
          prefix = TOOL_FAILURE_INLINE_HINT;
        } else if (!failure && consumeSuccessHint(sessionKey)) {
          // Fires ONCE per failure cluster: the first success after a
          // recorded failure. Subsequent successes stay quiet until the
          // next failure re-arms the hint.
          prefix = TOOL_SUCCESS_AFTER_FAILURE_HINT;
        }
        if (prefix) {
          const c = msg.content;
          let newContent: unknown = c;
          if (typeof c === "string") {
            newContent = prefix + c;
          } else if (Array.isArray(c)) {
            const arr = c as any[];
            const firstTextIdx = arr.findIndex(
              (b) => b && typeof b === "object" && (b.type === "text" || typeof b.text === "string"),
            );
            if (firstTextIdx >= 0) {
              newContent = arr.map((b, i) => i === firstTextIdx
                ? { ...b, text: prefix + (b.text ?? "") }
                : b);
            } else {
              newContent = [{ type: "text", text: prefix.trimEnd() }, ...arr];
            }
          }
          if (newContent !== c) {
            return { message: { ...msg, content: newContent } };
          }
        }
      } catch { /* never break the hook chain on hint injection */ }

      return;
    }

    // Note: we do NOT mutate assistant messages to "scold" the agent for
    // skipping save_memory -- those mutations are visible to the user and
    // leak internal enforcement into the UI. The system-prompt warning
    // (buildFailuresWarning, prepended in before_prompt_build) is the
    // agent-only channel for that signal, and it escalates each turn until
    // save_memory is called.

    if (msg.role !== "assistant") return;
    const content = msg.content;
    if (!Array.isArray(content)) return;

    // This hook is the SOLE authority for <chat-attachments> manifests. Models
    // sometimes parrot one into their OWN text (they see prior manifests in the
    // transcript) pointing at a stale/renamed path that no longer exists on disk
    // -- the UI then renders it as a broken placeholder beside the real image.
    // Strip any model-written manifest before stamping the verified one below.
    // NOTE: only strip in the media path (where we re-append the verified
    // manifest). Stripping when there is no media is unsafe under the plugin's
    // dual-eval -- a second pass would see THIS hook's own manifest and remove it.
    const MANIFEST_RE = /\s*<chat-attachments>[\s\S]*?<\/chat-attachments>/g;
    const stripManifest = (t: string): string => t.replace(MANIFEST_RE, "");

    // Collect all image attachments from both sources into one manifest.
    // Native images (llm_output cache) and tool images (toolMediaCache)
    // are unified so the UI gets a single <chat-attachments> block.
    const saved = assistantImageCache.get(sessionKey);
    const pendingMedia = toolMediaCache.get(sessionKey);
    const hasSaved = saved && saved.length > 0;
    const hasPending = pendingMedia && pendingMedia.length > 0;
    if (!hasSaved && !hasPending) return;

    // For tool images, wait until there is actual text content
    if (hasPending && !hasSaved) {
      const hasText = content.some((b: any) => b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0);
      if (!hasText) return; // Wait for the text message, not thinking-only
    }

    const agentId = ctx.agentId ?? "main";
    const agentEntry = ((ctx as any).config?.agents?.list ?? []).find(
      (a: any) => a.id === agentId || (a.default && agentId === "main"),
    );
    const workspaceDir =
      agentEntry?.workspace ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
    const wsId = resolveWorkspaceIdForLocalPathSync(workspaceDir);
    if (!wsId) {
      api.logger.warn(`[image] No workspace id found for ${workspaceDir}`);
      return;
    }
    const fs = require("fs");
    const destDir = nodePath.join(workspaceDir, "media", "generated");
    try { fs.mkdirSync(destDir, { recursive: true }); } catch {}

    const attachments: any[] = [];

    // Native image output: files already saved by llm_output, just build refs
    if (hasSaved) {
      assistantImageCache.delete(sessionKey);
      for (const img of saved) {
        try {
          const filename = nodePath.basename(img.localPath);
          const destPath = nodePath.join(destDir, filename);
          // Move if not already in the workspace media dir
          if (img.localPath !== destPath) {
            try { fs.renameSync(img.localPath, destPath); } catch (e: any) {
              if (e?.code === "EXDEV") { fs.copyFileSync(img.localPath, destPath); fs.unlinkSync(img.localPath); }
              else if (e?.code !== "ENOENT") throw e;
            }
          }
          const stat = fs.statSync(destPath);
          attachments.push({
            workspaceId: wsId,
            path: `media/generated/${filename}`,
            fileName: filename,
            mimeType: img.mimeType,
            size: stat.size,
          });
        } catch (err: any) {
          api.logger.warn(`[image] Failed to move native image ${img.localPath}: ${err.message}`);
        }
      }
    }

    // Tool-generated images: move from media dir to workspace
    if (hasPending) {
      toolMediaCache.delete(sessionKey);
      for (const mediaPath of pendingMedia) {
        try {
          const filename = nodePath.basename(mediaPath);
          const destPath = nodePath.join(destDir, filename);
          try {
            fs.renameSync(mediaPath, destPath);
          } catch (renameErr: any) {
            if (renameErr?.code !== "EXDEV") throw renameErr;
            fs.copyFileSync(mediaPath, destPath);
            fs.unlinkSync(mediaPath);
          }
          const stat = fs.statSync(destPath);
          const mimeType = mediaPath.endsWith(".png") ? "image/png" : "image/jpeg";
          attachments.push({
            workspaceId: wsId,
            path: `media/generated/${filename}`,
            fileName: filename,
            mimeType,
            size: stat.size,
          });
        } catch (err: any) {
          api.logger.warn(`[image] Failed to move ${mediaPath}: ${err.message}`);
        }
      }
    }

    // Verify each attachment file actually exists on disk (dual-eval can
    // cause one context to reference files that were moved by the other).
    const verified = attachments.filter((a: any) => {
      try { fs.statSync(nodePath.join(destDir, nodePath.basename(a.path))); return true; }
      catch { return false; }
    });
    if (verified.length === 0) return;

    // Dedupe verified attachments by path (defensive: the same file could arrive
    // via both caches in a dual-eval race).
    const seenPaths = new Set<string>();
    const deduped = verified.filter((a: any) => {
      if (seenPaths.has(a.path)) return false;
      seenPaths.add(a.path);
      return true;
    });

    // Build a single manifest and strip native image blocks from content
    const manifest = `\n<chat-attachments>${JSON.stringify(deduped)}</chat-attachments>`;
    const savedIndices = new Set(hasSaved ? saved.map((s: any) => s.blockIndex) : []);
    const newContent = content
      .filter((_b: any, i: number) => !savedIndices.has(i)) // Remove native image blocks
      .map((b: any, i: number, arr: any[]) => {
        if (b.type === "text" && typeof b.text === "string") {
          // Strip any model-parroted manifest first, then stamp the one verified
          // manifest onto the last text block.
          const cleaned = stripManifest(b.text);
          const isLast = !arr.slice(i + 1).some((c: any) => c.type === "text");
          return { ...b, text: isLast ? cleaned + manifest : cleaned };
        }
        return b;
      });
    // If no text block exists (e.g. image-only response), add one
    if (!newContent.some((b: any) => b.type === "text")) {
      newContent.push({ type: "text", text: manifest.trim() });
    }
    return { message: { ...msg, content: newContent } };
  });
}
