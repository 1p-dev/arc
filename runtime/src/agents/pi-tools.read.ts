import fs from "node:fs/promises";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
  createHeadlessEditTool as createEditTool,
  createHeadlessReadTool as createReadTool,
  createHeadlessWriteTool as createWriteTool,
} from "@earendil-works/pi-coding-agent/core/tools/headless";
import { relativeWithin } from "../canon/paths.js";
import {
  AgentProtectedPathError,
  createAgentProtectedPathPolicy,
  type AgentFileOperation,
  type AgentProtectedPathPolicy,
} from "../infra/agent-protected-path.js";
import { SafeOpenError, openFileWithinRoot, readFileWithinRoot, writeFileWithinRoot } from "../infra/fs-safe.js";
import { trySafeFileURLToPath } from "../infra/local-file-access.js";
import { decodeUtf8ForEdit } from "../infra/utf8-text-edit.js";
import { detectMime } from "../media/mime.js";
import { sniffMimeFromBase64 } from "../media/sniff-mime-from-base64.js";
import { assertWorkspaceFileSaveFits } from "./always-on-workspace-files.js";
import { chatAttachmentLocationHint } from "./chat-attachment-location.js";
import type { ImageSanitizationLimits } from "./image-sanitization.js";
import { toRelativeWorkspacePath } from "./path-policy.js";
import { wrapHostEditToolWithPostWriteRecovery } from "./pi-tools.host-edit.js";
import {
  CLAUDE_PARAM_GROUPS,
  assertRequiredParams,
  normalizeToolParams,
  patchToolSchemaForClaudeCompatibility,
  prepareNormalizedToolParams,
  wrapToolParamNormalization,
} from "./pi-tools.params.js";
import type { AnyAgentTool } from "./pi-tools.types.js";
import {
  detectSoundMimeType,
  READ_TOOL_SOUND_DESCRIPTION,
  readSoundFile,
  SoundFileOpened,
  type SoundReach,
} from "./played-sound.js";
import { withRedactionMarkerWarning } from "./redaction-marker-notice.js";
import { markRepoRuleFileRead, policyMayName, repoRulesNoticeFor } from "./repo-rules/notice.js";
import { assertSandboxPath, resolveSandboxInputPath } from "./sandbox-paths.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.js";
import { sanitizeToolResultImages } from "./tool-images.js";
import { workspaceWriteNotice } from "./workspace-write-notice.js";

export {
  CLAUDE_PARAM_GROUPS,
  assertRequiredParams,
  normalizeToolParams,
  patchToolSchemaForClaudeCompatibility,
  prepareNormalizedToolParams,
  wrapToolParamNormalization,
} from "./pi-tools.params.js";

// NOTE(steipete): Upstream read now does file-magic MIME detection; we keep the wrapper
// to normalize payloads and sanitize oversized images before they hit providers.
type ToolContentBlock = AgentToolResult<unknown>["content"][number];
type ImageContentBlock = Extract<ToolContentBlock, { type: "image" }>;
type TextContentBlock = Extract<ToolContentBlock, { type: "text" }>;

const DEFAULT_READ_PAGE_MAX_BYTES = 50 * 1024;
const MAX_ADAPTIVE_READ_MAX_BYTES = 512 * 1024;
const ADAPTIVE_READ_CONTEXT_SHARE = 0.2;
const CHARS_PER_TOKEN_ESTIMATE = 4;
const MAX_ADAPTIVE_READ_PAGES = 8;

type PlayerOneReadToolOptions = {
  modelContextWindowTokens?: number;
  imageSanitization?: ImageSanitizationLimits;
  /** The root relative paths resolve against, named in the advice on a missed attachment. */
  workspaceRoot?: string;
  /** Whether an audio file reaches a model that hears it (`played-sound.ts`); left out, it does not. */
  soundReach?: SoundReach;
};

type ReadTruncationDetails = {
  truncated: boolean;
  outputLines: number;
  firstLineExceedsLimit: boolean;
};

const READ_CONTINUATION_NOTICE_RE =
  /\n\n\[(?:Showing lines [^\]]*?Use offset=\d+ to continue\.|\d+ more lines in file\. Use offset=\d+ to continue\.)\]\s*$/;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function resolveAdaptiveReadMaxBytes(options?: PlayerOneReadToolOptions): number {
  const contextWindowTokens = options?.modelContextWindowTokens;
  if (typeof contextWindowTokens !== "number" || !Number.isFinite(contextWindowTokens) || contextWindowTokens <= 0) {
    return DEFAULT_READ_PAGE_MAX_BYTES;
  }
  const fromContext = Math.floor(contextWindowTokens * CHARS_PER_TOKEN_ESTIMATE * ADAPTIVE_READ_CONTEXT_SHARE);
  return clamp(fromContext, DEFAULT_READ_PAGE_MAX_BYTES, MAX_ADAPTIVE_READ_MAX_BYTES);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)}KB`;
  }
  return `${bytes}B`;
}

function getToolResultText(result: AgentToolResult<unknown>): string | undefined {
  const content = Array.isArray(result.content) ? result.content : [];
  const textBlocks = content
    .map((block) => {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        return (block as { text: string }).text;
      }
      return undefined;
    })
    .filter((value): value is string => typeof value === "string");
  if (textBlocks.length === 0) {
    return undefined;
  }
  return textBlocks.join("\n");
}

function withToolResultText(result: AgentToolResult<unknown>, text: string): AgentToolResult<unknown> {
  const content = Array.isArray(result.content) ? result.content : [];
  let replaced = false;
  const nextContent: ToolContentBlock[] = content.map((block) => {
    if (!replaced && block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      replaced = true;
      return {
        ...(block as TextContentBlock),
        text,
      };
    }
    return block;
  });
  if (replaced) {
    return {
      ...result,
      content: nextContent as unknown as AgentToolResult<unknown>["content"],
    };
  }
  const textBlock = { type: "text", text } as unknown as TextContentBlock;
  return {
    ...result,
    content: [textBlock] as unknown as AgentToolResult<unknown>["content"],
  };
}

function extractReadTruncationDetails(result: AgentToolResult<unknown>): ReadTruncationDetails | null {
  const details = (result as { details?: unknown }).details;
  if (!details || typeof details !== "object") {
    return null;
  }
  const truncation = (details as { truncation?: unknown }).truncation;
  if (!truncation || typeof truncation !== "object") {
    return null;
  }
  const record = truncation as Record<string, unknown>;
  if (record.truncated !== true) {
    return null;
  }
  const outputLinesRaw = record.outputLines;
  const outputLines =
    typeof outputLinesRaw === "number" && Number.isFinite(outputLinesRaw) ? Math.max(0, Math.floor(outputLinesRaw)) : 0;
  return {
    truncated: true,
    outputLines,
    firstLineExceedsLimit: record.firstLineExceedsLimit === true,
  };
}

function stripReadContinuationNotice(text: string): string {
  return text.replace(READ_CONTINUATION_NOTICE_RE, "");
}

function stripReadTruncationContentDetails(result: AgentToolResult<unknown>): AgentToolResult<unknown> {
  const details = (result as { details?: unknown }).details;
  if (!details || typeof details !== "object") {
    return result;
  }

  const detailsRecord = details as Record<string, unknown>;
  const truncationRaw = detailsRecord.truncation;
  if (!truncationRaw || typeof truncationRaw !== "object") {
    return result;
  }

  const truncation = truncationRaw as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(truncation, "content")) {
    return result;
  }

  const { content: _content, ...restTruncation } = truncation;
  return {
    ...result,
    details: {
      ...detailsRecord,
      truncation: restTruncation,
    },
  };
}

async function executeReadWithAdaptivePaging(params: {
  base: AnyAgentTool;
  toolCallId: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  maxBytes: number;
}): Promise<AgentToolResult<unknown>> {
  const userLimit = params.args.limit;
  const hasExplicitLimit = typeof userLimit === "number" && Number.isFinite(userLimit) && userLimit > 0;
  if (hasExplicitLimit) {
    return await params.base.execute(params.toolCallId, params.args, params.signal);
  }

  const offsetRaw = params.args.offset;
  let nextOffset =
    typeof offsetRaw === "number" && Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 1;
  let firstResult: AgentToolResult<unknown> | null = null;
  let aggregatedText = "";
  let aggregatedBytes = 0;
  let capped = false;
  let continuationOffset: number | undefined;

  for (let page = 0; page < MAX_ADAPTIVE_READ_PAGES; page += 1) {
    const pageArgs = { ...params.args, offset: nextOffset };
    const pageResult = await params.base.execute(params.toolCallId, pageArgs, params.signal);
    firstResult ??= pageResult;

    const rawText = getToolResultText(pageResult);
    if (typeof rawText !== "string") {
      return pageResult;
    }

    const truncation = extractReadTruncationDetails(pageResult);
    const canContinue =
      Boolean(truncation?.truncated) &&
      !truncation?.firstLineExceedsLimit &&
      (truncation?.outputLines ?? 0) > 0 &&
      page < MAX_ADAPTIVE_READ_PAGES - 1;
    const pageText = canContinue ? stripReadContinuationNotice(rawText) : rawText;
    const delimiter = aggregatedText ? "\n\n" : "";
    const nextBytes = Buffer.byteLength(`${delimiter}${pageText}`, "utf-8");

    if (aggregatedText && aggregatedBytes + nextBytes > params.maxBytes) {
      capped = true;
      continuationOffset = nextOffset;
      break;
    }

    aggregatedText += `${delimiter}${pageText}`;
    aggregatedBytes += nextBytes;

    if (!canContinue || !truncation) {
      return withToolResultText(pageResult, aggregatedText);
    }

    nextOffset += truncation.outputLines;
    continuationOffset = nextOffset;

    if (aggregatedBytes >= params.maxBytes) {
      capped = true;
      break;
    }
  }

  if (!firstResult) {
    return await params.base.execute(params.toolCallId, params.args, params.signal);
  }

  let finalText = aggregatedText;
  if (capped && continuationOffset) {
    finalText += `\n\n[Read output capped at ${formatBytes(params.maxBytes)} for this call. Use offset=${continuationOffset} to continue.]`;
  }
  return withToolResultText(firstResult, finalText);
}

function rewriteReadImageHeader(text: string, mimeType: string): string {
  // pi-coding-agent uses: "Read image file [image/png]"
  if (text.startsWith("Read image file [") && text.endsWith("]")) {
    return `Read image file [${mimeType}]`;
  }
  return text;
}

/**
 * Upstream reports EVERY inline-image failure as a resize failure.
 *
 * pi's processImage runs decode and resize behind one catch and has a single
 * message on that branch, so an image it cannot DECODE is reported as one it
 * could not shrink. A 68-byte corrupt PNG comes back as "could not be resized
 * below the inline image size limit", which points the reader at the wrong
 * problem entirely.
 *
 * Fixing the message upstream is out of scope for our Pi patch by contract:
 * that patch is headless-runtime mechanics only and must not change behaviour
 * for stock Pi consumers (private-repo/1p/plans/coding-harness/sections/03-headless-runtime-patch.md).
 * So correct it on our side, where Player One already normalises this result.
 *
 * The byte count is what makes it diagnosable without asserting a cause we
 * cannot prove: a few hundred bytes is plainly not a size problem, and a large
 * file plainly might be.
 */
const UPSTREAM_RESIZE_OMISSION = "could not be resized below the inline image size limit";

async function clarifyOmittedImageReason(
  result: AgentToolResult<unknown>,
  filePath: string,
): Promise<AgentToolResult<unknown>> {
  const content = Array.isArray(result.content) ? result.content : [];
  if (
    !content.some(
      (b) =>
        !!b &&
        typeof b === "object" &&
        (b as { type?: unknown }).type === "text" &&
        typeof (b as { text?: unknown }).text === "string" &&
        (b as { text: string }).text.includes(UPSTREAM_RESIZE_OMISSION),
    )
  ) {
    return result;
  }
  let sizeNote = "";
  try {
    sizeNote = ` (${(await fs.stat(filePath)).size} bytes)`;
  } catch {
    // Unreadable now: leave the size out rather than guess.
  }
  return {
    ...result,
    content: content.map((block) => {
      if (
        !block ||
        typeof block !== "object" ||
        (block as { type?: unknown }).type !== "text" ||
        typeof (block as { text?: unknown }).text !== "string"
      ) {
        return block;
      }
      const text = (block as { text: string }).text;
      if (!text.includes(UPSTREAM_RESIZE_OMISSION)) {
        return block;
      }
      return {
        ...(block as TextContentBlock),
        text: text.replace(
          `[Image omitted: ${UPSTREAM_RESIZE_OMISSION}.]`,
          `[Image omitted: it could not be decoded or resized for inline use${sizeNote}. A corrupt or unsupported image reports the same way.]`,
        ),
      };
    }),
  };
}

async function normalizeReadImageResult(
  result: AgentToolResult<unknown>,
  filePath: string,
): Promise<AgentToolResult<unknown>> {
  const content = Array.isArray(result.content) ? result.content : [];

  const image = content.find(
    (b): b is ImageContentBlock =>
      !!b &&
      typeof b === "object" &&
      (b as { type?: unknown }).type === "image" &&
      typeof (b as { data?: unknown }).data === "string" &&
      typeof (b as { mimeType?: unknown }).mimeType === "string",
  );
  if (!image) {
    return clarifyOmittedImageReason(result, filePath);
  }

  if (!image.data.trim()) {
    throw new Error(`read: image payload is empty (${filePath})`);
  }

  const sniffed = await sniffMimeFromBase64(image.data);
  if (!sniffed) {
    return result;
  }

  if (!sniffed.startsWith("image/")) {
    throw new Error(`read: file looks like ${sniffed} but was treated as ${image.mimeType} (${filePath})`);
  }

  if (sniffed === image.mimeType) {
    return result;
  }

  const nextContent = content.map((block) => {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "image") {
      const b = block as ImageContentBlock & { mimeType: string };
      return { ...b, mimeType: sniffed } satisfies ImageContentBlock;
    }
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      const b = block as TextContentBlock & { text: string };
      return {
        ...b,
        text: rewriteReadImageHeader(b.text, sniffed),
      } satisfies TextContentBlock;
    }
    return block;
  });

  return { ...result, content: nextContent };
}

export function wrapToolWorkspaceRootGuard(tool: AnyAgentTool, root: string): AnyAgentTool {
  return wrapToolWorkspaceRootGuardWithOptions(tool, root);
}

/**
 * Say which workspace a write landed in, on the tool's own result.
 *
 * `write` and `edit` put the file where the path says, and #615 does NOT
 * change that: the operator asked that the agent be told what it did rather
 * than have the destination decided for it. A relative path is resolved in
 * the agent's own workspace (`root`), whatever project the session is filed
 * in; an absolute path is taken as written. So the result gains a line naming
 * the workspace the file went to -- and, when the session belongs to a project
 * and the file went somewhere else, saying so outright.
 *
 * The line is about the file's own directory, never about `root`. It used to
 * be about `root`: a session in a project that wrote into the project's
 * workspace by absolute path was told the file had gone to the agent's
 * workspace and not the project's, and spent a turn checking a write that had
 * landed where it was asked to (arc on the dev host, 2026-11-11).
 *
 * The live re-run is why the line exists. An agent in a project session wrote
 * to `~/.1p/workspaces/main`, succeeded, reported an ordinary absolute path,
 * and nothing anywhere contradicted it.
 */
export function wrapToolWorkspaceWriteNotice(
  tool: AnyAgentTool,
  root: string,
  sessionKey: string | undefined,
  /** Set when the tool may only touch `root`: the rules pointer never looks past it either. */
  options: { workspaceOnly?: boolean; protectedPathPolicy?: AgentProtectedPathPolicy } = {},
): AnyAgentTool {
  const mayName = policyMayName(resolveProtectedPathPolicy(root, options.protectedPathPolicy));
  return {
    ...tool,
    execute: async (toolCallId, args, signal, onUpdate) => {
      const result = await tool.execute(toolCallId, args, signal, onUpdate);
      const targetDir = resolveWrittenDir(args, root);
      const notice = workspaceWriteNotice({
        targetDir,
        sessionKey,
        remedy: "use workspace_write_file",
      });
      // The first write inside a repository also points to its rule files (`repo-rules/`).
      // Each rule file passes this tool's own protected-path policy before it is named.
      const repoRules = await repoRulesNoticeFor({
        sessionKey,
        folder: targetDir,
        agentWorkspaceDir: root,
        mayName,
        ...(options.workspaceOnly ? { boundary: root } : {}),
      });
      const text = [notice.text, repoRules].filter(Boolean).join("\n");
      if (!text) {
        return result;
      }
      const content = (result as { content?: unknown }).content;
      if (!Array.isArray(content)) {
        return result;
      }
      return {
        ...(result as object),
        content: [{ type: "text", text }, ...content],
      } as typeof result;
    },
  };
}

/**
 * A host `read` inside a repository brings the repository-rules line too
 * (`repo-rules/`): an agent's first touch in a repository is often a read of
 * the file it is about to change, and a line that waits for the edit arrives
 * after the change it was meant to come before (live proof on the dev host,
 * 2026-11-19). A rule file read whole is marked as told first, so an agent
 * that opens the repository's `AGENTS.md` itself is not pointed to it; a
 * partial read is not, since the line asks for the file in full. Text results
 * only: an image read keeps its blocks as they are.
 */
export function wrapToolRepoRulesOnRead(
  tool: AnyAgentTool,
  root: string,
  sessionKey: string | undefined,
  options: { workspaceOnly?: boolean; protectedPathPolicy?: AgentProtectedPathPolicy } = {},
): AnyAgentTool {
  const mayName = policyMayName(resolveProtectedPathPolicy(root, options.protectedPathPolicy));
  return {
    ...tool,
    execute: async (toolCallId, args, signal, onUpdate) => {
      const result = await tool.execute(toolCallId, args, signal, onUpdate);
      const content = (result as { content?: unknown }).content;
      if (!sessionKey || !Array.isArray(content) || content.some((block) => block?.type !== "text")) {
        return result;
      }
      const filePath = resolveReadPath(args, root);
      if (!filePath) {
        return result;
      }
      // Only a whole read counts as having read a rule file: the line asks for
      // the file in full, and two coders read only its top third (2026-11-19).
      const params = normalizeToolParams(args) as { offset?: unknown; limit?: unknown } | undefined;
      const ranged = (typeof params?.offset === "number" && params.offset > 1) || params?.limit !== undefined;
      if (!ranged && !extractReadTruncationDetails(result)) {
        markRepoRuleFileRead({ sessionKey, file: filePath });
      }
      const line = await repoRulesNoticeFor({
        sessionKey,
        folder: path.dirname(filePath),
        agentWorkspaceDir: root,
        mayName,
        ...(options.workspaceOnly ? { boundary: root } : {}),
      });
      if (!line) {
        return result;
      }
      return { ...(result as object), content: [{ type: "text", text: line }, ...content] } as typeof result;
    },
  };
}

function resolveReadPath(args: unknown, root: string): string | undefined {
  const filePath = normalizeToolParams(args)?.path;
  if (typeof filePath !== "string" || !filePath.trim()) {
    return undefined;
  }
  const local = /^file:\/\//i.test(filePath) ? (trySafeFileURLToPath(filePath) ?? filePath) : filePath;
  return resolveSandboxInputPath(local, root);
}

/** The text a `write` is about to replace, read under the tool's own path rules. */
function readTextBefore(root: string, readFile: (absolutePath: string) => Promise<Buffer>) {
  return async (args: unknown): Promise<string> => {
    const filePath = resolveReadPath(args, root);
    return filePath ? (await readFile(filePath)).toString("utf8") : "";
  };
}

/** An `edit` brings the text it replaces along. */
const noTextBefore = async (): Promise<string> => "";

/**
 * The directory a `write` or `edit` call put its file in: the call's path,
 * resolved the way the tool resolves it (`~`, a `file://` URL, relative to
 * `root`). A call with no readable path falls back to `root`.
 */
function resolveWrittenDir(args: unknown, root: string): string {
  const filePath = normalizeToolParams(args)?.path;
  if (typeof filePath !== "string" || !filePath.trim()) {
    return root;
  }
  const local = /^file:\/\//i.test(filePath) ? (trySafeFileURLToPath(filePath) ?? filePath) : filePath;
  return path.dirname(resolveSandboxInputPath(local, root));
}

function mapContainerPathToWorkspaceRoot(params: {
  filePath: string;
  root: string;
  containerWorkdir?: string;
}): string {
  const containerWorkdir = params.containerWorkdir?.trim();
  if (!containerWorkdir) {
    return params.filePath;
  }
  const normalizedWorkdir = containerWorkdir.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalizedWorkdir.startsWith("/")) {
    return params.filePath;
  }
  if (!normalizedWorkdir) {
    return params.filePath;
  }

  let candidate = params.filePath.startsWith("@") ? params.filePath.slice(1) : params.filePath;
  if (/^file:\/\//i.test(candidate)) {
    let containerFilePath: string | undefined;
    try {
      const fileUrl = new URL(candidate);
      if (!fileUrl.hostname || fileUrl.hostname.toLowerCase() === "localhost") {
        const pathname = decodeURIComponent(fileUrl.pathname);
        const normalizedPathname = pathname.replace(/\\/g, "/");
        if (normalizedPathname === normalizedWorkdir || normalizedPathname.startsWith(`${normalizedWorkdir}/`)) {
          containerFilePath = pathname;
        }
      }
    } catch {
      return params.filePath;
    }
    if (containerFilePath) {
      candidate = containerFilePath;
    } else {
      const localFilePath = trySafeFileURLToPath(candidate);
      if (!localFilePath) {
        return params.filePath;
      }
      candidate = localFilePath;
    }
  }

  const normalizedCandidate = candidate.replace(/\\/g, "/");
  if (normalizedCandidate === normalizedWorkdir) {
    return path.resolve(params.root);
  }
  const prefix = `${normalizedWorkdir}/`;
  if (!normalizedCandidate.startsWith(prefix)) {
    return candidate;
  }
  const relative = normalizedCandidate.slice(prefix.length);
  if (!relative) {
    return path.resolve(params.root);
  }
  return path.resolve(params.root, ...relative.split("/").filter(Boolean));
}

export function wrapToolWorkspaceRootGuardWithOptions(
  tool: AnyAgentTool,
  root: string,
  options?: {
    containerWorkdir?: string;
  },
): AnyAgentTool {
  return {
    ...tool,
    execute: async (toolCallId, args, signal, onUpdate) => {
      const normalized = normalizeToolParams(args);
      const record = normalized ?? (args && typeof args === "object" ? (args as Record<string, unknown>) : undefined);
      const filePath = record?.path;
      if (typeof filePath === "string" && filePath.trim()) {
        const sandboxPath = mapContainerPathToWorkspaceRoot({
          filePath,
          root,
          containerWorkdir: options?.containerWorkdir,
        });
        await assertSandboxPath({ filePath: sandboxPath, cwd: root, root });
      }
      return tool.execute(toolCallId, normalized ?? args, signal, onUpdate);
    },
  };
}

type SandboxToolParams = {
  root: string;
  bridge: SandboxFsBridge;
  protectedPathPolicy?: AgentProtectedPathPolicy;
  modelContextWindowTokens?: number;
  imageSanitization?: ImageSanitizationLimits;
  soundReach?: SoundReach;
};

type HostPathPolicyOptions = {
  workspaceOnly?: boolean;
  protectedPathPolicy?: AgentProtectedPathPolicy;
};

function resolveProtectedPathPolicy(root: string, policy?: AgentProtectedPathPolicy): AgentProtectedPathPolicy {
  return policy ?? createAgentProtectedPathPolicy({ capabilityRoots: [root] });
}

export function createSandboxedReadTool(params: SandboxToolParams) {
  const protectedPathPolicy = resolveProtectedPathPolicy(params.root, params.protectedPathPolicy);
  const base = createReadTool(params.root, {
    operations: createSandboxReadOperations({ ...params, protectedPathPolicy }),
  }) as unknown as AnyAgentTool;
  return createPlayerOneReadTool(base, {
    modelContextWindowTokens: params.modelContextWindowTokens,
    imageSanitization: params.imageSanitization,
    workspaceRoot: params.root,
    soundReach: params.soundReach,
  });
}

/**
 * An agent's own `write` or `edit` of an always-on file in its workspace
 * (AGENTS.md, ROLE.md and the other startup files) over the instruction limit
 * is refused before anything is written, with the size, the limit and what to
 * cut, so the agent can shorten the file itself (operator decision of
 * 2026-09-25). The refusal is thrown from the write, which is where both tools
 * meet the final content.
 */
function withAlwaysOnFileGuard<T extends { writeFile: (absolutePath: string, content: string) => Promise<void> }>(
  root: string,
  operations: T,
): T {
  return {
    ...operations,
    writeFile: async (absolutePath: string, content: string) => {
      assertWorkspaceFileSaveFits(path.relative(root, absolutePath), () => content);
      await operations.writeFile(absolutePath, content);
    },
  };
}

/**
 * An edit of a file that is not UTF-8 is refused before anything is written.
 * The upstream edit tool decodes what `readFile` gives it with replacement
 * characters and writes the whole file back, so the check has to be here.
 */
function withUtf8EditGuard<T extends { readFile: (absolutePath: string) => Promise<Buffer> }>(
  root: string,
  operations: T,
): T {
  return {
    ...operations,
    readFile: async (absolutePath: string) => {
      const bytes = await operations.readFile(absolutePath);
      decodeUtf8ForEdit(bytes, relativeWithin(root, absolutePath, { realpath: false }) || absolutePath);
      return bytes;
    },
  };
}

export function createSandboxedWriteTool(params: SandboxToolParams) {
  const protectedPathPolicy = resolveProtectedPathPolicy(params.root, params.protectedPathPolicy);
  const base = createWriteTool(params.root, {
    operations: withAlwaysOnFileGuard(params.root, createSandboxWriteOperations({ ...params, protectedPathPolicy })),
  }) as unknown as AnyAgentTool;
  const { readFile } = createSandboxEditOperations({ ...params, protectedPathPolicy });
  return wrapToolParamNormalization(
    withRedactionMarkerWarning(base, readTextBefore(params.root, readFile)),
    CLAUDE_PARAM_GROUPS.write,
  );
}

// NOTE: no per-file lock is added here. Upstream `createEditTool`
// (pi-coding-agent) already wraps its entire read-modify-write in a
// per-file in-process mutex (`withFileMutationQueue`, keyed on the resolved
// path), so concurrent `edit` calls on the same file are serialised by the
// library. The post-write-recovery wrapper below is read-only, so it adds no
// unsynchronised write. (Cross-process editors are not covered by any
// in-process lock -- that would need the file-lock pattern in
// session-write-lock.ts.)

export function createSandboxedEditTool(params: SandboxToolParams) {
  const protectedPathPolicy = resolveProtectedPathPolicy(params.root, params.protectedPathPolicy);
  const base = createEditTool(params.root, {
    operations: withUtf8EditGuard(
      params.root,
      withAlwaysOnFileGuard(params.root, createSandboxEditOperations({ ...params, protectedPathPolicy })),
    ),
  }) as unknown as AnyAgentTool;
  return wrapToolParamNormalization(withRedactionMarkerWarning(base, noTextBefore), CLAUDE_PARAM_GROUPS.edit);
}

export function createHostWorkspaceReadTool(root: string, options?: PlayerOneReadToolOptions & HostPathPolicyOptions) {
  const protectedPathPolicy = resolveProtectedPathPolicy(root, options?.protectedPathPolicy);
  const base = createReadTool(root, {
    operations: createHostReadOperations(root, {
      workspaceOnly: options?.workspaceOnly,
      protectedPathPolicy,
    }),
  }) as unknown as AnyAgentTool;
  return createPlayerOneReadTool(base, { ...options, workspaceRoot: options?.workspaceRoot ?? root });
}

export function createHostWorkspaceWriteTool(root: string, options?: HostPathPolicyOptions) {
  const protectedPathPolicy = resolveProtectedPathPolicy(root, options?.protectedPathPolicy);
  const base = createWriteTool(root, {
    operations: withAlwaysOnFileGuard(
      root,
      createHostWriteOperations(root, {
        workspaceOnly: options?.workspaceOnly,
        protectedPathPolicy,
      }),
    ),
  }) as unknown as AnyAgentTool;
  const { readFile } = createHostEditOperations(root, { workspaceOnly: options?.workspaceOnly, protectedPathPolicy });
  return wrapToolParamNormalization(
    withRedactionMarkerWarning(base, readTextBefore(root, readFile)),
    CLAUDE_PARAM_GROUPS.write,
  );
}

export function createHostWorkspaceEditTool(root: string, options?: HostPathPolicyOptions) {
  const protectedPathPolicy = resolveProtectedPathPolicy(root, options?.protectedPathPolicy);
  const base = createEditTool(root, {
    operations: withUtf8EditGuard(
      root,
      withAlwaysOnFileGuard(
        root,
        createHostEditOperations(root, {
          workspaceOnly: options?.workspaceOnly,
          protectedPathPolicy,
        }),
      ),
    ),
  }) as unknown as AnyAgentTool;
  const withRecovery = wrapHostEditToolWithPostWriteRecovery(base, root, protectedPathPolicy);
  return wrapToolParamNormalization(withRedactionMarkerWarning(withRecovery, noTextBefore), CLAUDE_PARAM_GROUPS.edit);
}

/**
 * A workspace id is not a directory name, and models keep assuming it is.
 *
 * Given a reference carrying both a `workspaceId` and a workspace-relative
 * `path`, the recurring mistake is to join them -- either as
 * `/workspaces/<id>/<path>` or onto the real workspaces directory -- and read
 * that. Where the joined path escapes the sandbox root, the boundary check
 * names the mistake. Where the root is wide enough to contain it, nothing
 * escapes: the file simply is not there, and "file not found" reads as "the
 * file is unreachable" rather than "you built the wrong path". The next move
 * is another guess.
 *
 * Only an id-shaped segment counts. A workspace directory named for its agent
 * (`workspaces/main/...`) is a legitimate path that happens to be missing, and
 * must not collect this advice.
 */
const WORKSPACE_ID_PATH_RE = /(^|\/)workspaces\/(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{8,})(?:\/|$)/i;

const WORKSPACE_ID_PATH_ADVICE =
  "A workspace id is not a directory name, so a path cannot be built from one. " +
  "Pass the reference's `path` exactly as it was given, or read a file belonging to " +
  "another workspace with workspace_read_file({ workspaceId, path }).";

/** The advice for a path built from a workspace id, or nothing. */
export function workspaceIdPathHint(filePath: string): string | undefined {
  return WORKSPACE_ID_PATH_RE.test(filePath.replace(/\\/g, "/")) ? WORKSPACE_ID_PATH_ADVICE : undefined;
}

/** The advice for a failed read: a path built from a workspace id, or a missed chat attachment. */
function failedReadHint(filePath: string, workspaceRoot?: string): string | undefined {
  return workspaceIdPathHint(filePath) ?? chatAttachmentLocationHint(filePath, workspaceRoot);
}

/** Add the advice to a failed read, leaving a successful one untouched. */
function addWorkspaceIdPathHint<T extends { isError?: boolean; content?: unknown }>(
  result: T,
  filePath: string,
  workspaceRoot?: string,
): T {
  if (!result?.isError) {
    return result;
  }
  const hint = failedReadHint(filePath, workspaceRoot);
  if (!hint) {
    return result;
  }
  const content = Array.isArray(result.content) ? result.content : [];
  return { ...result, content: [...content, { type: "text" as const, text: hint }] };
}

export function createPlayerOneReadTool(base: AnyAgentTool, options?: PlayerOneReadToolOptions): AnyAgentTool {
  const patched = patchToolSchemaForClaudeCompatibility(base);
  return {
    ...patched,
    ...(options?.soundReach === "played"
      ? { description: `${patched.description} ${READ_TOOL_SOUND_DESCRIPTION}` }
      : {}),
    prepareArguments: (params: unknown) => prepareNormalizedToolParams(base, params),
    execute: async (toolCallId, params, signal) => {
      const normalized = normalizeToolParams(params) ?? params;
      const record = normalized && typeof normalized === "object" ? (normalized as Record<string, unknown>) : undefined;
      assertRequiredParams(record, CLAUDE_PARAM_GROUPS.read, base.name);
      const filePath = typeof record?.path === "string" ? record.path : "<unknown>";
      let result;
      try {
        result = await executeReadWithAdaptivePaging({
          base,
          toolCallId,
          args: (normalized ?? {}) as Record<string, unknown>,
          signal,
          maxBytes: resolveAdaptiveReadMaxBytes(options),
        });
      } catch (error) {
        if (error instanceof SoundFileOpened) {
          return await readSoundFile({
            opened: error,
            filePath,
            soundReach: options?.soundReach ?? "model",
            ...(signal ? { signal } : {}),
          });
        }
        // A missing file throws rather than returning an error result, so the
        // advice has to be attached on both routes out.
        const hint = failedReadHint(filePath, options?.workspaceRoot);
        if (!hint) {
          throw error;
        }
        throw new Error(`${error instanceof Error ? error.message : String(error)} -- ${hint}`, {
          cause: error,
        });
      }
      const strippedDetailsResult = stripReadTruncationContentDetails(result);
      const normalizedResult = await normalizeReadImageResult(strippedDetailsResult, filePath);
      const sanitized = await sanitizeToolResultImages(
        normalizedResult,
        `read:${filePath}`,
        options?.imageSanitization,
      );
      return addWorkspaceIdPathHint(sanitized, filePath, options?.workspaceRoot);
    },
  };
}

type ResolvedSandboxToolParams = SandboxToolParams & {
  protectedPathPolicy: AgentProtectedPathPolicy;
};

async function assertSandboxBridgePathAllowed(
  params: ResolvedSandboxToolParams,
  filePath: string,
  operation: AgentFileOperation,
): Promise<void> {
  const resolved = params.bridge.resolvePath({ filePath, cwd: params.root });
  if (!resolved.hostPath) {
    return;
  }
  await params.protectedPathPolicy.assertPath({ path: resolved.hostPath, operation });
}

const IMAGE_SNIFF_BYTES = 64 * 1024;

function createSandboxReadOperations(params: ResolvedSandboxToolParams) {
  return {
    readFile: async (absolutePath: string) => {
      await assertSandboxBridgePathAllowed(params, absolutePath, "read");
      return await params.bridge.readFile({ filePath: absolutePath, cwd: params.root });
    },
    access: async (absolutePath: string) => {
      await assertSandboxBridgePathAllowed(params, absolutePath, "read");
      const stat = await params.bridge.stat({ filePath: absolutePath, cwd: params.root });
      if (!stat) {
        throw createFsAccessError("ENOENT", absolutePath);
      }
    },
    detectImageMimeType: async (absolutePath: string) => {
      await assertSandboxBridgePathAllowed(params, absolutePath, "read");
      // The head is enough to sniff, and a file too large to read whole fails at the read with its own reason.
      const buffer = params.bridge.readFileRange
        ? await params.bridge.readFileRange({
            filePath: absolutePath,
            cwd: params.root,
            offset: 0,
            length: IMAGE_SNIFF_BYTES,
          })
        : await params.bridge.readFile({ filePath: absolutePath, cwd: params.root });
      const mime = await detectMime({ buffer, filePath: absolutePath });
      const soundMime = await detectSoundMimeType(buffer, absolutePath);
      if (soundMime) {
        const target = { filePath: absolutePath, cwd: params.root };
        const { hostPath } = params.bridge.resolvePath(target);
        const size = (await params.bridge.stat(target))?.size ?? 0;
        throw new SoundFileOpened(soundMime, hostPath, size, () => params.bridge.readFile(target));
      }
      return mime && mime.startsWith("image/") ? mime : undefined;
    },
  } as const;
}

function createSandboxWriteOperations(params: ResolvedSandboxToolParams) {
  return {
    mkdir: async (dir: string) => {
      await assertSandboxBridgePathAllowed(params, dir, "write");
      await params.bridge.mkdirp({ filePath: dir, cwd: params.root });
    },
    writeFile: async (absolutePath: string, content: string) => {
      await assertSandboxBridgePathAllowed(params, absolutePath, "write");
      await params.bridge.writeFile({ filePath: absolutePath, cwd: params.root, data: content });
    },
  } as const;
}

function createSandboxEditOperations(params: ResolvedSandboxToolParams) {
  return {
    readFile: async (absolutePath: string) => {
      await assertSandboxBridgePathAllowed(params, absolutePath, "edit");
      return await params.bridge.readFile({ filePath: absolutePath, cwd: params.root });
    },
    writeFile: async (absolutePath: string, content: string) => {
      await assertSandboxBridgePathAllowed(params, absolutePath, "edit");
      await params.bridge.writeFile({ filePath: absolutePath, cwd: params.root, data: content });
    },
    access: async (absolutePath: string) => {
      await assertSandboxBridgePathAllowed(params, absolutePath, "edit");
      const stat = await params.bridge.stat({ filePath: absolutePath, cwd: params.root });
      if (!stat) {
        throw createFsAccessError("ENOENT", absolutePath);
      }
    },
  } as const;
}

async function readHostFile(params: {
  absolutePath: string;
  root: string;
  workspaceOnly: boolean;
  protectedPathPolicy: AgentProtectedPathPolicy;
  operation: "read" | "edit";
}): Promise<Buffer> {
  if (!params.workspaceOnly) {
    return await params.protectedPathPolicy.readFile({
      path: params.absolutePath,
      operation: params.operation,
    });
  }
  await params.protectedPathPolicy.assertPath({
    path: params.absolutePath,
    operation: params.operation,
  });
  const relative = toRelativeWorkspacePath(params.root, params.absolutePath);
  const safeRead = await readFileWithinRoot({
    rootDir: params.root,
    relativePath: relative,
  });
  return safeRead.buffer;
}

function createHostReadOperations(root: string, options: HostPathPolicyOptions) {
  const workspaceOnly = options.workspaceOnly ?? false;
  const protectedPathPolicy = resolveProtectedPathPolicy(root, options.protectedPathPolicy);
  const readFile = (absolutePath: string) =>
    readHostFile({
      absolutePath,
      root,
      workspaceOnly,
      protectedPathPolicy,
      operation: "read",
    });
  return {
    readFile,
    access: async (absolutePath: string) => {
      if (!workspaceOnly) {
        const opened = await protectedPathPolicy.openFile({
          path: absolutePath,
          operation: "read",
        });
        await opened.handle.close().catch(() => {});
        return;
      }
      await protectedPathPolicy.assertPath({ path: absolutePath, operation: "read" });
      const relative = toRelativeWorkspacePath(root, absolutePath);
      const opened = await openFileWithinRoot({ rootDir: root, relativePath: relative });
      await opened.handle.close().catch(() => {});
    },
    detectImageMimeType: async (absolutePath: string) => {
      const buffer = await readFile(absolutePath);
      const mime = await detectMime({ buffer, filePath: absolutePath });
      const soundMime = await detectSoundMimeType(buffer, absolutePath);
      if (soundMime) {
        throw new SoundFileOpened(soundMime, absolutePath, buffer.length, async () => buffer);
      }
      return mime && mime.startsWith("image/") ? mime : undefined;
    },
  } as const;
}

async function writeHostFile(
  absolutePath: string,
  content: string,
  protectedPathPolicy: AgentProtectedPathPolicy,
  operation: "write" | "edit",
) {
  await protectedPathPolicy.writeFile({
    path: absolutePath,
    operation,
    data: content,
    encoding: "utf8",
    mkdir: true,
  });
}

function createHostWriteOperations(root: string, options: HostPathPolicyOptions) {
  const workspaceOnly = options?.workspaceOnly ?? false;
  const protectedPathPolicy = resolveProtectedPathPolicy(root, options.protectedPathPolicy);

  if (!workspaceOnly) {
    return {
      mkdir: async (dir: string) => {
        await protectedPathPolicy.mkdir({ path: dir, operation: "write", recursive: true });
      },
      writeFile: (absolutePath: string, content: string) =>
        writeHostFile(absolutePath, content, protectedPathPolicy, "write"),
    } as const;
  }

  return {
    mkdir: async (dir: string) => {
      const relative = toRelativeWorkspacePath(root, dir, { allowRoot: true });
      const resolved = relative ? path.resolve(root, relative) : path.resolve(root);
      await assertSandboxPath({ filePath: resolved, cwd: root, root });
      await protectedPathPolicy.mkdir({ path: resolved, operation: "write", recursive: true });
    },
    writeFile: async (absolutePath: string, content: string) => {
      const relative = toRelativeWorkspacePath(root, absolutePath);
      await protectedPathPolicy.assertPath({ path: absolutePath, operation: "write" });
      await writeFileWithinRoot({
        rootDir: root,
        relativePath: relative,
        data: content,
        mkdir: true,
      });
    },
  } as const;
}

function createHostEditOperations(root: string, options: HostPathPolicyOptions) {
  const workspaceOnly = options?.workspaceOnly ?? false;
  const protectedPathPolicy = resolveProtectedPathPolicy(root, options.protectedPathPolicy);

  if (!workspaceOnly) {
    return {
      readFile: (absolutePath: string) =>
        readHostFile({
          absolutePath,
          root,
          workspaceOnly,
          protectedPathPolicy,
          operation: "edit",
        }),
      writeFile: (absolutePath: string, content: string) =>
        writeHostFile(absolutePath, content, protectedPathPolicy, "edit"),
      access: async (absolutePath: string) => {
        try {
          const opened = await protectedPathPolicy.openFile({
            path: absolutePath,
            operation: "edit",
          });
          await opened.handle.close().catch(() => {});
        } catch (error) {
          if (error instanceof AgentProtectedPathError) {
            return;
          }
          throw error;
        }
      },
    } as const;
  }

  return {
    readFile: async (absolutePath: string) => {
      return await readHostFile({
        absolutePath,
        root,
        workspaceOnly,
        protectedPathPolicy,
        operation: "edit",
      });
    },
    writeFile: async (absolutePath: string, content: string) => {
      const relative = toRelativeWorkspacePath(root, absolutePath);
      await protectedPathPolicy.assertPath({ path: absolutePath, operation: "edit" });
      await writeFileWithinRoot({
        rootDir: root,
        relativePath: relative,
        data: content,
        mkdir: true,
      });
    },
    access: async (absolutePath: string) => {
      let relative: string;
      try {
        await protectedPathPolicy.assertPath({ path: absolutePath, operation: "edit" });
        relative = toRelativeWorkspacePath(root, absolutePath);
      } catch (error) {
        // Path escapes workspace root.  Don't throw here – the upstream
        // library replaces any `access` error with a misleading "File not
        // found" message.  By returning silently the subsequent `readFile`
        // call will throw the same "Path escapes workspace root" error
        // through a code-path that propagates the original message.
        if (error instanceof AgentProtectedPathError) {
          return;
        }
        return;
      }
      try {
        const opened = await openFileWithinRoot({
          rootDir: root,
          relativePath: relative,
        });
        await opened.handle.close().catch(() => {});
      } catch (error) {
        if (error instanceof SafeOpenError && error.code === "not-found") {
          throw createFsAccessError("ENOENT", absolutePath);
        }
        if (error instanceof SafeOpenError && error.code === "outside-workspace") {
          // Don't throw here – see the comment above about the upstream
          // library swallowing access errors as "File not found".
          return;
        }
        throw error;
      }
    },
  } as const;
}

function createFsAccessError(code: string, filePath: string): NodeJS.ErrnoException {
  const error = new Error(`Sandbox FS error (${code}): ${filePath}`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}
