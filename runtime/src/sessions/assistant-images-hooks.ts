import * as fs from "fs";
import * as nodePath from "path";
import {
  consumeSuccessHint,
  detectToolFailure,
  memoryPromptsEnabled,
  TOOL_FAILURE_INLINE_HINT,
  TOOL_SUCCESS_AFTER_FAILURE_HINT,
} from "../agents/memory/turn-failures.js";
import {
  getInlineLoopStop,
  matchNotFoundTool,
  recordToolCallOutcome,
  resetFailureLoop,
} from "../agents/tools/policy/failure-loop-tracker.js";
import { classifyNotFound, type NotFoundCase } from "../agents/tools/policy/not-found.js";
import type { EasyPluginApi } from "../plugins/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
// Moved out of `plugin/src/hooks/assistant-images.ts` by plugin-migration chunk 22, body verbatim
// except the two caches, which sit on process-wide slots (see installAssistantImagesHook).
import { textFromUnknown } from "../shared/unknown-text.js";
import { type SavedAssistantImage, detectAssistantImages, saveAssistantImages } from "./assistant-images.js";
import { resolveGeneratedMediaDestination, resolveGeneratedMediaDir } from "./generated-media-destination.js";

/** Flatten a tool-result message body (+ runtime error) to scannable text for
 *  the failure-loop tracker. Covers string and content-array shapes. */
function extractToolResultText(content: unknown, error: unknown): string {
  const parts: string[] = [];
  if (typeof content === "string") {
    parts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === "object" && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
  }
  if (typeof error === "string") {
    parts.push(error);
  }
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
 *   - `before_message_write` — four concerns:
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
 *       3. Strip any `<chat-attachments>` block whose entries do not exist
 *          on disk. Models parrot manifests they see in the transcript,
 *          inventing file names and sizes; disk existence is the one thing
 *          they cannot fake, so it is the strip criterion (a static marker
 *          would just get parroted too). The hook's own manifests always
 *          pass — their files were verified moments earlier.
 *       4. Image-only assistant responses get a synthetic text block so
 *          the UI has something to render under the attachments.
 *
 * Both caches live on `globalThis.__*` to survive Easy's double-eval
 * of the plugin module (hook context vs runtime context, separate
 * closures). Each cache entry carries its own expiry timer; re-stashing
 * cancels the previous timer (a stale timer must never delete a newer
 * entry — that exact race silently dropped image deliveries when image
 * turns landed ~60s apart), and an expiry that still holds undelivered
 * items logs a warning instead of vanishing silently.
 */

/**
 * How long cached media may wait for the assistant text message that
 * delivers it. A turn can run many tool calls (minutes) between generating
 * media and writing its final text, so this must comfortably outlive a busy
 * turn. Entries are dropped early on delivery; the TTL only bounds leakage
 * when a run dies before its final message.
 */
const PENDING_MEDIA_TTL_MS = 5 * 60_000;

type PendingEntry<T> = { items: T[]; timer: ReturnType<typeof setTimeout> };
export function installAssistantImagesHook(api: EasyPluginApi): void {
  // Cache of recently saved images keyed by sessionKey, so the sync
  // before_message_write hook can look up what the async llm_output saved.
  // One map per process: the two hooks are installed once from core, but the
  // slot keeps a second module graph (the plugin loader's) reading the same
  // entries, as the globalThis keys did before the move.
  const assistantImageCache = resolveGlobalSingleton(
    Symbol.for("easy.sessions.assistant-image-cache"),
    () => new Map<string, PendingEntry<SavedAssistantImage>>(),
  );
  const toolMediaCache = resolveGlobalSingleton(
    Symbol.for("easy.sessions.tool-media-cache"),
    () => new Map<string, PendingEntry<string>>(),
  );

  /**
   * Merge items into a session's pending entry, cancelling any previous expiry
   * timer first. One timer per entry: a stale timer from an earlier stash must
   * never delete items stashed later. If the timer does fire with items still
   * pending, the delivery was genuinely dropped — say so in the log.
   */
  function stashPending<T>(
    cache: Map<string, PendingEntry<T>>,
    sessionKey: string,
    items: T[],
    describe: (item: T) => string,
  ): void {
    const existing = cache.get(sessionKey);
    if (existing) {
      clearTimeout(existing.timer);
    }
    const merged = existing ? [...existing.items, ...items] : [...items];
    const timer = setTimeout(() => {
      const entry = cache.get(sessionKey);
      cache.delete(sessionKey);
      if (entry && entry.items.length > 0) {
        api.logger.warn(
          `[image] pending media expired undelivered after ${PENDING_MEDIA_TTL_MS}ms for ${sessionKey}: ${entry.items
            .map(describe)
            .join(", ")}`,
        );
      }
    }, PENDING_MEDIA_TTL_MS);
    (timer as any).unref?.();
    cache.set(sessionKey, { items: merged, timer });
  }

  /** Drain a session's pending entry, cancelling its expiry timer. */
  function takePending<T>(cache: Map<string, PendingEntry<T>>, sessionKey: string): T[] | undefined {
    const entry = cache.get(sessionKey);
    if (!entry) {
      return undefined;
    }
    clearTimeout(entry.timer);
    cache.delete(sessionKey);
    return entry.items;
  }

  api.on("llm_output", async (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) {
      return;
    }
    const msg = _event.lastAssistant;
    if (!msg || typeof msg !== "object") {
      return;
    }
    const content = (msg as Record<string, unknown>).content;
    if (!Array.isArray(content)) {
      return;
    }

    // Quick check: any image blocks?
    const detected = detectAssistantImages(content);
    if (detected.length === 0) {
      return;
    }

    const agentId = ctx.agentId ?? "main";
    // Native image blocks are saved straight into the same directory the tool
    // path writes to, resolved by the one resolver, so both arrive already home.
    const saveTo = resolveGeneratedMediaDir({
      sessionKey,
      agentId,
      runtimeWorkspaceDir: ctx.workspaceDir,
      config: ctx.config ?? api.config,
    });
    if (!saveTo) {
      api.logger.warn(`[image] no workspace directory for session ${sessionKey} (agent ${agentId})`);
      return;
    }
    const mediaDir = saveTo.dir;

    try {
      const saved = await saveAssistantImages({
        content,
        mediaDir,
        logger: api.logger,
      });
      if (saved.length > 0) {
        stashPending(assistantImageCache, sessionKey, saved, (img) => nodePath.basename(img.localPath));
        api.logger.info(
          `assistant-images: saved ${saved.length} image(s) from ${_event.model ?? "unknown"} to ${mediaDir}`,
        );
      }
    } catch (err) {
      api.logger.warn(`assistant-images: llm_output image save failed: ${textFromUnknown(err)}`);
    }
  });

  api.on("before_message_write", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) {
      return;
    }
    const msg = _event.message;
    if (!msg) {
      return;
    }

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
        const cleaned = urls.filter((u): u is string => typeof u === "string" && u.length > 0);
        if (cleaned.length > 0) {
          stashPending(toolMediaCache, sessionKey, cleaned, (u) => nodePath.basename(u));
        }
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
        const isError = !!msg.isError;
        const toolName = typeof msg.toolName === "string" ? msg.toolName : undefined;
        const resultText = extractToolResultText(msg.content, msg.error);

        // Classify a "Tool X not found" failure so the inline STOP can be
        // case-correct (unknown / not-loaded / policy-denied) instead of the
        // one-size "just tools_load it" that loops on policy-denied tools.
        // Synchronous + best-effort (the hook is sync; an async read would be
        // dropped). Any miss leaves the case undefined -> case-agnostic wording.
        let notFoundCase: NotFoundCase | undefined;
        if (isError) {
          const matchedTool = matchNotFoundTool(resultText);
          if (matchedTool) {
            const nfTool = toolName?.trim() || matchedTool;
            const agentId = (typeof ctx.agentId === "string" && ctx.agentId) || "main";
            try {
              const classified = classifyNotFound({ agentId, toolName: nfTool });
              notFoundCase = classified.notFoundCase;
            } catch {
              /* best-effort: fall back to the case-agnostic STOP wording */
            }
          }
        }
        recordToolCallOutcome({ sessionKey, toolName, isError, resultText, notFoundCase });

        const failure = detectToolFailure({
          toolName,
          isError: msg.isError,
          error: msg.error,
          result: msg.content,
          // Pass details so a RETURNED failure ({status:"error"} with isError
          // false — e.g. a failed oc_message send) is seen as a failure. Without
          // this the success-after-failure hint mis-fired on a real failure.
          details: msg.details,
        });
        let prefix: string | null = null;
        // Priority 1: loop-break STOP. If the agent is stuck retrying an unloaded
        // or repeatedly-failing tool, tell it to STOP — not "save the lesson".
        const loopStop = getInlineLoopStop(sessionKey);
        // Skip the save hint for exploratory failures (probes returning not_found,
        // idempotent task lifecycle retries, dependency waits, AND unloaded-tool
        // errors which the loop tracker owns). The error body still surfaces
        // unchanged; we just don't tack on the direct save-the-lesson hint --
        // there's nothing learnable. See EXPLORATORY_ERROR_CODES and
        // UNKNOWN_TOOL_ERROR_REGEX in turn-failures.ts.
        //
        // A session whose working mode says it leaves nothing behind switches
        // these off (metadata.easy.memoryPrompts: false on a loaded skill). The
        // loop-break STOP is NOT one of them: it tells the agent to stop
        // retrying, has nothing to do with memory, and stays.
        const savePromptsOn = memoryPromptsEnabled(sessionKey);
        if (loopStop) {
          prefix = loopStop;
        } else if (savePromptsOn && failure && !failure.exploratory) {
          prefix = TOOL_FAILURE_INLINE_HINT;
        } else if (savePromptsOn && !failure && consumeSuccessHint(sessionKey)) {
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
            const arr = c;
            const firstTextIdx = arr.findIndex(
              (b) => b && typeof b === "object" && (b.type === "text" || typeof b.text === "string"),
            );
            if (firstTextIdx >= 0) {
              newContent = arr.map((b, i) => (i === firstTextIdx ? { ...b, text: prefix + (b.text ?? "") } : b));
            } else {
              newContent = [{ type: "text", text: prefix.trimEnd() }, ...arr];
            }
          }
          if (newContent !== c) {
            return { message: { ...msg, content: newContent } };
          }
        }
      } catch {
        /* never break the hook chain on hint injection */
      }

      return;
    }

    // Note: we do NOT mutate assistant messages to "scold" the agent for
    // skipping save_memory -- those mutations are visible to the user and
    // leak internal enforcement into the UI. The system-prompt warning
    // (buildFailuresWarning, prepended in before_prompt_build) is the
    // agent-only channel for that signal, and it escalates each turn until
    // save_memory is called.

    if (msg.role !== "assistant") {
      return;
    }
    const content = msg.content;
    if (!Array.isArray(content)) {
      return;
    }

    // Collect all image attachments from both sources into one manifest.
    // Native images (llm_output cache) and tool images (toolMediaCache)
    // are unified so the UI gets a single <chat-attachments> block.
    // Peek only — drain (which cancels the expiry timer) happens at the
    // points where the items are actually consumed below.
    const saved = assistantImageCache.get(sessionKey)?.items;
    const pendingMedia = toolMediaCache.get(sessionKey)?.items;
    const hasSaved = !!(saved && saved.length > 0);
    const hasPending = !!(pendingMedia && pendingMedia.length > 0);
    const textHasManifest = content.some(
      (b: any) => b.type === "text" && typeof b.text === "string" && b.text.includes("<chat-attachments>"),
    );
    if (!hasSaved && !hasPending && !textHasManifest) {
      return;
    }

    // For tool images, wait until there is actual text content
    if (hasPending && !hasSaved) {
      const hasText = content.some(
        (b: any) => b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0,
      );
      if (!hasText) {
        return;
      } // Wait for the text message, not thinking-only
    }

    const agentId = ctx.agentId ?? "main";
    // Same resolver `image_generate` writes through, so the file it already
    // staged is already here and the move below is a no-op rather than a
    // relocation out from under whoever holds the path.
    const destination = resolveGeneratedMediaDestination({
      sessionKey,
      agentId,
      runtimeWorkspaceDir: ctx.workspaceDir,
      config: ctx.config ?? api.config,
    });
    if (!destination) {
      api.logger.warn(`[image] No workspace id found for session ${sessionKey} (agent ${agentId})`);
      return;
    }
    const workspaceDir = destination.workspaceDir;
    const wsId = destination.workspaceId;
    const destDir = destination.dir;
    try {
      fs.mkdirSync(destDir, { recursive: true });
    } catch {}

    // This hook is the SOLE authority for <chat-attachments> manifests. Models
    // parrot manifests they see in the transcript into their OWN text, with
    // invented file names and sizes — the UI then renders a broken placeholder
    // for a file that never existed. A manifest block only survives if every
    // entry it references exists on disk: the hook's own manifests always pass
    // (files verified just before stamping, including on the dual-eval second
    // pass), while a fabricated one cannot — disk existence is the one thing
    // the model can't parrot. Entries for OTHER workspaces can't be cheaply
    // verified, so they are conservatively kept.
    const MANIFEST_RE = /\s*<chat-attachments>([\s\S]*?)<\/chat-attachments>/g;
    const manifestEntriesExist = (payload: string): boolean => {
      let entries: unknown;
      try {
        entries = JSON.parse(payload);
      } catch {
        return false;
      }
      if (!Array.isArray(entries) || entries.length === 0) {
        return false;
      }
      for (const e of entries) {
        if (!e || typeof e !== "object" || typeof e.path !== "string") {
          return false;
        }
        if (typeof e.workspaceId === "string" && e.workspaceId !== wsId) {
          continue;
        }
        try {
          fs.statSync(nodePath.join(workspaceDir, e.path));
        } catch {
          return false;
        }
      }
      return true;
    };
    const stripDeadManifests = (t: string): string =>
      t.replace(MANIFEST_RE, (block, payload) => (manifestEntriesExist(payload) ? block : ""));

    const attachments: any[] = [];

    // Native image output: files already saved by llm_output, just build refs
    if (hasSaved) {
      takePending(assistantImageCache, sessionKey);
      for (const img of saved) {
        try {
          const filename = nodePath.basename(img.localPath);
          const destPath = nodePath.join(destDir, filename);
          // Move if not already in the workspace media dir
          if (img.localPath !== destPath) {
            try {
              fs.renameSync(img.localPath, destPath);
            } catch (e: any) {
              if (e?.code === "EXDEV") {
                fs.copyFileSync(img.localPath, destPath);
                fs.unlinkSync(img.localPath);
              } else if (e?.code !== "ENOENT") {
                throw e;
              }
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
      takePending(toolMediaCache, sessionKey);
      for (const mediaPath of pendingMedia) {
        try {
          const filename = nodePath.basename(mediaPath);
          const destPath = nodePath.join(destDir, filename);
          if (mediaPath !== destPath) {
            // The tool staged somewhere else, so the path it handed its caller
            // stops being true here. That is ordinary for a sandboxed run or an
            // unregistered workspace and needs no line; the catch below is the
            // one that matters, and it fires both when the move fails and when
            // the file has already gone (rename throws ENOENT).
            try {
              fs.renameSync(mediaPath, destPath);
            } catch (renameErr: any) {
              if (renameErr?.code !== "EXDEV") {
                throw renameErr;
              }
              fs.copyFileSync(mediaPath, destPath);
              fs.unlinkSync(mediaPath);
            }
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
          api.logger.warn(
            `[image] Failed to move ${mediaPath}: ${err.message}; ` +
              "a caller given that path gets ENOENT, and it is not in the manifest",
          );
        }
      }
    }

    // Verify each attachment file actually exists on disk (dual-eval can
    // cause one context to reference files that were moved by the other).
    const verified = attachments.filter((a: any) => {
      try {
        fs.statSync(nodePath.join(destDir, nodePath.basename(a.path)));
        return true;
      } catch {
        return false;
      }
    });

    // Dedupe verified attachments by path (defensive: the same file could arrive
    // via both caches in a dual-eval race).
    const seenPaths = new Set<string>();
    const deduped = verified.filter((a: any) => {
      if (seenPaths.has(a.path)) {
        return false;
      }
      seenPaths.add(a.path);
      return true;
    });

    // Build a single manifest, strip native image blocks and dead manifests
    // from content. Even with nothing to stamp (deduped empty), a dead
    // parroted manifest must still come out — otherwise it reaches the UI as
    // a broken placeholder.
    const stampManifest = deduped.length > 0;
    const manifest = stampManifest ? `\n<chat-attachments>${JSON.stringify(deduped)}</chat-attachments>` : "";
    const savedIndices = new Set(stampManifest && hasSaved ? saved.map((s: any) => s.blockIndex) : []);
    let mutated = savedIndices.size > 0;
    const newContent = content
      .filter((_b: any, i: number) => !savedIndices.has(i)) // Remove native image blocks
      .map((b: any, i: number, arr: any[]) => {
        if (b.type === "text" && typeof b.text === "string") {
          const cleaned = stripDeadManifests(b.text);
          const isLast = !arr.slice(i + 1).some((c: any) => c.type === "text");
          const text = stampManifest && isLast ? cleaned + manifest : cleaned;
          if (text !== b.text) {
            mutated = true;
            return { ...b, text };
          }
        }
        return b;
      });
    // If no text block exists (e.g. image-only response), add one
    if (stampManifest && !newContent.some((b: any) => b.type === "text")) {
      newContent.push({ type: "text", text: manifest.trim() });
      mutated = true;
    }
    if (!mutated) {
      return;
    }
    return { message: { ...msg, content: newContent } };
  });
}
