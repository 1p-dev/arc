import fs from "node:fs";
import path from "node:path";
import type { PlayerOneConfig } from "../config/config.js";
import {
  AVATAR_MAX_BYTES,
  isAvatarDataUrl,
  isAvatarHttpUrl,
  isPathWithinRoot,
  isSupportedLocalAvatarExtension,
} from "../shared/avatar-policy.js";
import { resolveUserPath } from "../utils.js";
import { resolveAgentWorkspaceDir } from "./agent-scope.js";
import { resolveAgentIdentity } from "./identity.js";

/** What the avatar route serves when nothing names a file. One spelling. */
export const DEFAULT_WORKSPACE_AVATAR_FILENAME = "avatar.webp";

export type AgentAvatarResolution =
  | { kind: "none"; reason: string }
  | { kind: "local"; filePath: string }
  | { kind: "remote"; url: string }
  | { kind: "data"; url: string };

function normalizeAvatarValue(value: string | undefined | null): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function resolveAvatarSource(cfg: PlayerOneConfig, agentId: string): string | null {
  return normalizeAvatarValue(resolveAgentIdentity(cfg, agentId)?.avatar);
}

function resolveExistingPath(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

function resolveLocalAvatarPath(params: {
  raw: string;
  workspaceDir: string;
}): { ok: true; filePath: string } | { ok: false; reason: string } {
  const workspaceRoot = resolveExistingPath(params.workspaceDir);
  const raw = params.raw;
  const resolved =
    raw.startsWith("~") || path.isAbsolute(raw) ? resolveUserPath(raw) : path.resolve(workspaceRoot, raw);
  const realPath = resolveExistingPath(resolved);
  if (!isPathWithinRoot(workspaceRoot, realPath)) {
    return { ok: false, reason: "outside_workspace" };
  }
  if (!isSupportedLocalAvatarExtension(realPath)) {
    return { ok: false, reason: "unsupported_extension" };
  }
  try {
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) {
      return { ok: false, reason: "missing" };
    }
    if (stat.size > AVATAR_MAX_BYTES) {
      return { ok: false, reason: "too_large" };
    }
  } catch {
    return { ok: false, reason: "missing" };
  }
  return { ok: true, filePath: realPath };
}

export function resolveAgentAvatar(cfg: PlayerOneConfig, agentId: string): AgentAvatarResolution {
  const source = resolveAvatarSource(cfg, agentId);
  if (!source) {
    return { kind: "none", reason: "missing" };
  }
  if (isAvatarHttpUrl(source)) {
    return { kind: "remote", url: source };
  }
  if (isAvatarDataUrl(source)) {
    return { kind: "data", url: source };
  }
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  const resolved = resolveLocalAvatarPath({ raw: source, workspaceDir });
  if (!resolved.ok) {
    return { kind: "none", reason: resolved.reason };
  }
  return { kind: "local", filePath: resolved.filePath };
}

/**
 * The avatar FILE for an agent, applying the same default the HTTP route does.
 *
 * `resolveAgentAvatar` answers about the CONFIGURED value and says `none` when
 * there is not one -- which is most agents, because a provisioned agent's face
 * is `avatar.webp` in its workspace and nothing writes `identity.avatar` for
 * it. Two places already knew that default and re-derived it
 * (`gateway/player-one-http/routes.ts`'s handler and `gateway/session-utils.ts`'s URL
 * builder); this is the third caller, so the default lives here now and the
 * question has one answer.
 *
 * Null for a remote or data-URL avatar as well as for a missing file: this
 * function is for a caller that needs BYTES ON DISK, and the two non-file kinds
 * are a different question with a different answer.
 */
export function resolveAgentAvatarFile(cfg: PlayerOneConfig, agentId: string): string | null {
  const resolved = resolveAgentAvatar(cfg, agentId);
  if (resolved.kind === "local") {
    return resolved.filePath;
  }
  if (resolved.kind !== "none") {
    return null;
  }
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  const fallback = resolveLocalAvatarPath({ raw: DEFAULT_WORKSPACE_AVATAR_FILENAME, workspaceDir });
  return fallback.ok ? fallback.filePath : null;
}
