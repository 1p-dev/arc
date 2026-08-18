import path from "node:path";
import { type Api, type Model } from "@earendil-works/pi-ai";
import type { OpenClawConfig } from "../../config/config.js";
import { createAgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import {
  ensureMediaLocalRoots,
  filterPresentMediaLocalRoots,
  getMediaScratchRoot,
} from "../../media/local-roots.js";
import { getDefaultLocalRoots, LocalMediaAccessError } from "../../media/web-media.js";
import { errorResult } from "./common.js";
import type { ImageModelConfig } from "./image-tool.helpers.js";
import type { ToolModelConfig } from "./model-config.helpers.js";
import {
  createSandboxBridgeReadFile,
  getApiKeyForModel,
  normalizeWorkspaceDir,
  requireApiKey,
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
  cfg: OpenClawConfig | undefined,
  imageModelConfig: ImageModelConfig,
): OpenClawConfig | undefined {
  return applyAgentDefaultModelConfig(cfg, "imageModel", imageModelConfig);
}

export function applyImageGenerationModelConfigDefaults(
  cfg: OpenClawConfig | undefined,
  imageGenerationModelConfig: ToolModelConfig,
): OpenClawConfig | undefined {
  return applyAgentDefaultModelConfig(cfg, "imageGenerationModel", imageGenerationModelConfig);
}

function applyAgentDefaultModelConfig(
  cfg: OpenClawConfig | undefined,
  key: "imageModel" | "imageGenerationModel",
  modelConfig: ToolModelConfig,
): OpenClawConfig | undefined {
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

export function resolveMediaToolLocalRoots(
  workspaceDirRaw: string | undefined,
  options?: { workspaceOnly?: boolean },
): string[] {
  const workspaceDir = normalizeWorkspaceDir(workspaceDirRaw);
  if (options?.workspaceOnly) {
    return workspaceDir ? [workspaceDir] : [];
  }
  // Make the roots we are about to authorise real, so the guidance built from
  // them names directories that are on this instance (#429). Only the four this
  // module owns -- the caller's workspace dir belongs to the workspace
  // subsystem, and creating someone else's directory is not ours to do.
  ensureMediaLocalRoots();
  const roots = getDefaultLocalRoots();
  if (!workspaceDir) {
    return [...roots];
  }
  return Array.from(new Set([...roots, workspaceDir]));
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
    additionalProtectedPaths: agentDir
      ? [{ path: agentDir, kind: "tree", label: "agent runtime state" }]
      : [],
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
 * `os.tmpdir()/easy-<uid>` when the preferred one is unusable, and the remaining
 * roots hang off `resolveStateDir()`, which differs between bare metal and k8s --
 * so a hardcoded `/tmp/easy` names a directory that need not exist on the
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
}) {
  if (
    !(params.error instanceof LocalMediaAccessError) ||
    params.error.code !== "path-not-allowed"
  ) {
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
  const prompt =
    typeof args.prompt === "string" && args.prompt.trim() ? args.prompt.trim() : defaultPrompt;
  const modelOverride =
    typeof args.model === "string" && args.model.trim() ? args.model.trim() : undefined;
  return { prompt, modelOverride };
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
  cfg: OpenClawConfig | undefined;
  agentDir: string;
  authStorage: {
    setRuntimeApiKey: (provider: string, apiKey: string) => void;
  };
}): Promise<string> {
  const apiKeyInfo = await getApiKeyForModel({
    model: params.model,
    cfg: params.cfg,
    agentDir: params.agentDir,
  });
  const apiKey = requireApiKey(apiKeyInfo, params.model.provider);
  params.authStorage.setRuntimeApiKey(params.model.provider, apiKey);
  return apiKey;
}
