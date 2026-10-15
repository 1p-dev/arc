import path from "node:path";
import { type Api, type Model } from "@earendil-works/pi-ai";
import { curatedDispatchModelId } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createAgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import { SafeOpenError } from "../../infra/fs-safe.js";
import { ensureMediaLocalRoots, filterPresentMediaLocalRoots, getMediaScratchRoot } from "../../media/local-roots.js";
import { getDefaultLocalRoots, LocalMediaAccessError } from "../../media/web-media.js";
import { resolveGeneratedMediaDir } from "../../sessions/generated-media-destination.js";
import { chatAttachmentLocationHint } from "../chat-attachment-location.js";
import { errorResult } from "./common.js";
import type { ImageModelConfig } from "./image-tool.helpers.js";
import type { ToolModelConfig } from "./model-config.helpers.js";
import {
  createSandboxBridgeReadFile,
  getApiKeyForModel,
  normalizeWorkspaceDir,
  requireApiKeyUnlessAwsSdk,
  type SandboxedBridgeMediaPathConfig,
} from "./tool-runtime.helpers.js";

type TextToolAttempt = {
  provider: string;
  model: string;
  error: string;
};

type TextToolResult = {
  text: string;
  provider: string;
  model: string;
  attempts: TextToolAttempt[];
};

export function applyImageModelConfigDefaults(
  cfg: PlayerOneConfig | undefined,
  imageModelConfig: ImageModelConfig,
): PlayerOneConfig | undefined {
  return applyAgentDefaultModelConfig(cfg, "imageModel", imageModelConfig);
}

export function applyImageGenerationModelConfigDefaults(
  cfg: PlayerOneConfig | undefined,
  imageGenerationModelConfig: ToolModelConfig,
): PlayerOneConfig | undefined {
  return applyAgentDefaultModelConfig(cfg, "imageGenerationModel", imageGenerationModelConfig);
}

function applyAgentDefaultModelConfig(
  cfg: PlayerOneConfig | undefined,
  key: "imageModel" | "imageGenerationModel",
  modelConfig: ToolModelConfig,
): PlayerOneConfig | undefined {
  if (!cfg) {
    return undefined;
  }
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        [key]: modelConfig,
      },
    },
  };
}

/**
 * Where the session's generated media lands, from the resolver that puts it
 * there.
 *
 * A session that belongs to a project works in that PROJECT'S workspace, not
 * the agent's own (#598/#615), and `image_generate` stages a generated file
 * through `resolveGeneratedMediaDestination`, which honours that. The media
 * tools built their accepted roots from the tool's `workspaceDir` -- the AGENT
 * workspace -- plus the default local roots, and a project workspace lives
 * under the config home, so it was in neither. Under a workspace-only fs policy
 * the accepted roots are the agent workspace alone. One tool therefore wrote
 * where the other would not read, and the v0.3.193 shakedown got
 * `local_media_path_not_allowed` for `image_generate`'s own absolute path (N7).
 *
 * Acceptance now comes from the same resolver as the write, with the same
 * arguments, so the two cannot drift. It widens nothing on its own: with no
 * project workspace the resolver falls straight back to `runtimeWorkspaceDir`,
 * which is already a root.
 *
 * Two cases add nothing. No session key means no project to resolve and no
 * business guessing one. A sandboxed run works in a COPY of the workspace and
 * `image_generate` deliberately does not stage into the real one there, so
 * acceptance follows the writer and stays with the copy.
 */
function resolveSessionGeneratedMediaRoot(
  workspaceDirRaw: string | undefined,
  options?: { sessionKey?: string; agentId?: string; config?: PlayerOneConfig; sandboxed?: boolean },
): string | undefined {
  const sessionKey = options?.sessionKey?.trim();
  if (!sessionKey || options?.sandboxed) {
    return undefined;
  }
  try {
    return resolveGeneratedMediaDir({
      sessionKey,
      agentId: options?.agentId,
      runtimeWorkspaceDir: workspaceDirRaw,
      config: options?.config,
    })?.workspaceDir;
  } catch {
    // Resolving a destination must never cost the tool its ordinary roots.
    return undefined;
  }
}

/**
 * A media tool's file reference, relative to the agent's workspace as `read`
 * resolves one. A chat's attachments are named by workspace path
 * (`media/inbound/report---<id>.pdf`, `attachments/2026/oct/02/photo.jpg`),
 * and the same path has to open in every file tool exactly as written; this
 * tool used to resolve it against the gateway's own working directory and
 * answer "not found" (mai, 2026-10-02). Absolute paths, `~` paths and URLs are
 * left as they are; the tool's local-root checks apply to the result as before.
 */
export function resolveWorkspaceRelativeMediaPath(reference: string, workspaceDir: string | undefined): string {
  const dir = workspaceDir?.trim();
  if (!dir || !reference || path.isAbsolute(reference) || reference.startsWith("~")) {
    return reference;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(reference)) {
    return reference;
  }
  return path.resolve(dir, reference);
}

export function resolveMediaToolLocalRoots(
  workspaceDirRaw: string | undefined,
  options?: {
    workspaceOnly?: boolean;
    /** The session whose generated media the tools have to agree about. */
    sessionKey?: string;
    agentId?: string;
    config?: PlayerOneConfig;
    sandboxed?: boolean;
  },
): string[] {
  const workspaceDir = normalizeWorkspaceDir(workspaceDirRaw);
  const sessionRoot = normalizeWorkspaceDir(resolveSessionGeneratedMediaRoot(workspaceDirRaw, options));
  if (options?.workspaceOnly) {
    return Array.from(new Set([workspaceDir, sessionRoot].filter((entry): entry is string => Boolean(entry))));
  }
  // Make the roots we are about to authorize real, so the guidance built from
  // them names directories that are on this instance (#429). Only the four this
  // module owns -- the caller's workspace dir belongs to the workspace
  // subsystem, and creating someone else's directory is not ours to do.
  ensureMediaLocalRoots();
  const roots = getDefaultLocalRoots();
  return Array.from(new Set([...roots, workspaceDir, sessionRoot].filter((entry): entry is string => Boolean(entry))));
}

export function createProtectedMediaSourceReadFile(params: {
  localRoots: readonly string[];
  agentDir?: string;
  sandbox?: SandboxedBridgeMediaPathConfig | null;
  maxBytes?: number;
}): (filePath: string) => Promise<Buffer> {
  const capabilityRoots = [...params.localRoots];
  if (params.sandbox) {
    const resolvedRoot = params.sandbox.bridge.resolvePath({
      filePath: ".",
      cwd: params.sandbox.root,
    });
    if (resolvedRoot.hostPath) {
      capabilityRoots.push(resolvedRoot.hostPath);
    }
  }
  const agentDir = params.agentDir?.trim();
  const protectedPathPolicy = createAgentProtectedPathPolicy({
    capabilityRoots: [...new Set(capabilityRoots)],
    additionalProtectedPaths: agentDir ? [{ path: agentDir, kind: "tree", label: "agent runtime state" }] : [],
  });

  if (!params.sandbox) {
    return async (filePath: string) =>
      await protectedPathPolicy.readFile({
        path: filePath,
        operation: "source",
        maxBytes: params.maxBytes,
      });
  }

  const sandbox = params.sandbox;
  const readSandboxFile = createSandboxBridgeReadFile({ sandbox });
  return async (filePath: string) => {
    const resolved = sandbox.bridge.resolvePath({ filePath, cwd: sandbox.root });
    if (resolved.hostPath) {
      await protectedPathPolicy.assertPath({
        path: resolved.hostPath,
        operation: "source",
      });
    }
    return await readSandboxFile(filePath);
  };
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Describe the media roots this tool will actually accept, for an agent to read.
 *
 * Every path here is resolved, never a literal. The scratch root falls back to
 * `os.tmpdir()/player-one-<uid>` when the preferred one is unusable, and the remaining
 * roots hang off `resolveStateDir()`, which differs between bare metal and k8s --
 * so a hardcoded `/tmp/player-one` names a directory that need not exist on the
 * instance reading it. Both the tool description and the path-not-allowed error
 * render through here, so the guidance an agent reads up front and the remedy it
 * gets on failure cannot drift apart.
 */
export function describeMediaToolLocalRoots(localRoots: readonly string[]): string {
  const roots = localRoots.map((root) => root.trim()).filter(Boolean);
  const workspaceRoute =
    "Prefer an authorized workspace:// link returned by a Workspace tool -- it is accepted directly and is the right home for anything worth keeping.";
  if (roots.length === 0) {
    return `Local filesystem paths are not accepted here. ${workspaceRoute}`;
  }
  // Name only the roots that are really there. Two of the four do not exist on a
  // k8s tenant -- <stateDir>/workspace is never created, since workspaces live
  // under the config home, and <stateDir>/sandboxes arrives on demand -- so the
  // unfiltered list sends an agent to directories that are not on its instance,
  // which is the complaint #423 was filed about wearing a different hat.
  //
  // Only the wording narrows. The access list this was built from stays whole,
  // because the guard needs <stateDir>/workspace present to find the state dir
  // and refuse sibling per-agent trees.
  //
  // If nothing survives the filter we say all of them rather than none: the
  // guard would still accept these paths once the directories appear, and
  // announcing "no local paths" when that is untrue is the worse failure.
  const present = filterPresentMediaLocalRoots(roots);
  const named = present.length > 0 ? present : roots;
  // The scratch root is the managed temp dir, which sits INSIDE an allowed root
  // rather than being one, so this is a containment test and not an equality
  // test -- and it is skipped entirely under a workspace-only policy, where the
  // temp tree is not reachable at all.
  const scratchRoot = getMediaScratchRoot();
  const scratch = named.some((root) => isInsideRoot(root, scratchRoot))
    ? ` Write generated scratch media under ${scratchRoot}, which is inside an allowed root and is pruned automatically.`
    : "";
  return `A local path must sit inside an authorized media root (${named.join(", ")}). ${workspaceRoute}${scratch}`;
}

export function buildLocalMediaPathErrorResult(params: {
  error: unknown;
  mediaType: "image" | "PDF";
  reference: string;
  localRoots: readonly string[];
  /** The agent's workspace, named when a missed path points into a chat's attachment folders. */
  workspaceDir?: string;
}) {
  // A missing file surfaces from the root check (`LocalMediaAccessError`) or
  // from the protected read itself (`SafeOpenError`), both coded "not-found".
  const missing =
    (params.error instanceof LocalMediaAccessError || params.error instanceof SafeOpenError) &&
    params.error.code === "not-found";
  if (missing) {
    // A missed chat attachment says where this chat's files are, so the next
    // try is the right path rather than another guess.
    const hint = chatAttachmentLocationHint(params.reference, params.workspaceDir);
    if (!hint) {
      return null;
    }
    return errorResult({
      message: `Local ${params.mediaType} file not found: ${params.reference}.`,
      kind: "missing",
      remedy: hint,
      retriable: false,
      details: { code: "local_media_not_found", reference: params.reference },
    });
  }
  if (!(params.error instanceof LocalMediaAccessError) || params.error.code !== "path-not-allowed") {
    return null;
  }

  return errorResult({
    message: `Local ${params.mediaType} path is outside the authorized media roots.`,
    kind: "unsupported",
    remedy: describeMediaToolLocalRoots(params.localRoots),
    retriable: false,
    details: {
      code: "local_media_path_not_allowed",
      reference: params.reference,
    },
  });
}

export function resolvePromptAndModelOverride(
  args: Record<string, unknown>,
  defaultPrompt: string,
): {
  prompt: string;
  modelOverride?: string;
} {
  const prompt = typeof args.prompt === "string" && args.prompt.trim() ? args.prompt.trim() : defaultPrompt;
  const requested = typeof args.model === "string" && args.model.trim() ? args.model.trim() : undefined;
  return { prompt, modelOverride: requested ? dispatchModelRef(requested) : undefined };
}

/**
 * A model named on the tool call reaches dispatch with no pin, chain or config
 * pass: a `provider/model` ref goes out as the catalogue's current id for it (a
 * superseded model as its successor). A bare id is left for the resolver.
 */
function dispatchModelRef(ref: string): string {
  const slash = ref.indexOf("/");
  if (slash <= 0) {
    return ref;
  }
  const provider = ref.slice(0, slash);
  const model = ref.slice(slash + 1);
  const next = curatedDispatchModelId(provider, model);
  return next === model ? ref : `${provider}/${next}`;
}

export function buildTextToolResult(
  result: TextToolResult,
  extraDetails: Record<string, unknown>,
): {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
} {
  return {
    content: [{ type: "text", text: result.text }],
    details: {
      model: `${result.provider}/${result.model}`,
      ...extraDetails,
      attempts: result.attempts,
    },
  };
}

export function resolveModelFromRegistry(params: {
  modelRegistry: { find: (provider: string, modelId: string) => unknown };
  provider: string;
  modelId: string;
}): Model<Api> {
  const model = params.modelRegistry.find(params.provider, params.modelId) as Model<Api> | null;
  if (!model) {
    throw new Error(`Unknown model: ${params.provider}/${params.modelId}`);
  }
  return model;
}

export async function resolveModelRuntimeApiKey(params: {
  model: Model<Api>;
  cfg: PlayerOneConfig | undefined;
  agentDir: string;
  authStorage: {
    setRuntimeApiKey: (provider: string, apiKey: string) => void;
  };
}): Promise<string | undefined> {
  const apiKeyInfo = await getApiKeyForModel({
    model: params.model,
    cfg: params.cfg,
    agentDir: params.agentDir,
  });
  // Undefined only where the host's AWS credentials sign the call (Amazon
  // Bedrock in aws-sdk mode), which pi-ai does itself.
  const apiKey = requireApiKeyUnlessAwsSdk(apiKeyInfo, params.model.provider); // secret-scan-ok: resolved credential, not a literal
  if (apiKey) {
    params.authStorage.setRuntimeApiKey(params.model.provider, apiKey);
  }
  return apiKey;
}
