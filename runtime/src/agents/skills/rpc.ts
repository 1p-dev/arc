import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { resolvePlayerOneBundledContentDir } from "../../canon/bundled-content-dir.js";
import { isOwnerOperatorCaller } from "../../gateway/server-methods/agent-config-writer.js";
import type { GatewayClient, GatewayRequestHandlers } from "../../gateway/server-methods/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  copyProjectSkill,
  createProjectSkill,
  deleteProjectSkillPermanently,
  listProjectSkills,
  moveProjectSkill,
  restoreTrashedProjectSkill,
  setProjectSkillVisibility,
  trashProjectSkill,
  updateProjectSkill,
  type ProjectSkillFileInput,
  type ProjectSkillLibrary,
  type ProjectSkillRef,
  type ProjectSkillVisibility,
} from "../../projects/skills-store.js";
import { resolveAgentWorkspaceDir } from "../registry/agent-workspace.js";
import { publicSkillLocationFields } from "./output.js";
import { resolveSkillWithContext } from "./resolution.js";
import { registerSkillNotesRpc } from "./rpc-notes.js";
import type { BundledRoots } from "./sync.js";

/**
 * What the runtime cannot reach for itself. `resolveAgentWorkspaceDir` is the
 * plugin's role resolver (chunk 13), and only the plugin knows where its own
 * bundled content sits, so the roots come in the same way every other skills
 * entry point takes them.
 */
export interface SkillsRpcDeps {
  resolveAgentWorkspaceDir: (agentId: string) => Promise<string | undefined>;
  bundledRoots: () => BundledRoots;
  log: { info: (msg: string) => void; warn: (msg: string) => void };
}

/** The host's method registrar, narrowed to what these handlers use. */
export type RegisterGatewayMethod = (
  method: string,
  handler: (ctx: {
    params?: Record<string, unknown>;
    respond: (ok: boolean, data: unknown) => void;
    client?: GatewayClient | null;
  }) => Promise<void> | void,
) => void;

/**
 * Register the `skills.*` runtime methods used by the UI skill
 * picker, preview modal, and operator inspectors:
 *   - skills.content — bulk-fetch SKILL.md bodies (with frontmatter
 *     stripped) for up to 50 names, searching the synced skills dir
 *     first, then the bundled plugin skills as fallback
 *   - skills.files — browse one skill's directory: list its files, or
 *     read a single file (sandboxed) for the preview modal
 *   - skills.notes — read one skill's accumulated notes, grouped by the home
 *     they live in (see rpc-notes.ts); read-only
 *   - skills.search — natural-language search against the skill index
 *     (returns name + description + public source metadata + emoji + tags + tier)
 *   - skills.refresh — rebuild the skill search index from disk
 *
 * Each handler uses `await import("./sync.js")` to keep the
 * static import surface tiny.
 */
export function registerSkillsRpcs(register: RegisterGatewayMethod, deps: SkillsRpcDeps): void {
  register("skills.content", async ({ params, respond }: any) => {
    const { names, agentId, workspaceDir, sessionKey, projectId } = (params ?? {}) as {
      names?: string[];
      agentId?: string;
      workspaceDir?: string;
      sessionKey?: string;
      projectId?: string;
    };
    if (!Array.isArray(names) || names.length === 0) {
      respond(false, { error: "names must be a non-empty array of skill names" });
      return;
    }
    // Cap at 50 to avoid abuse
    const requested = names.slice(0, 50);

    // Search paths mirror skill resolution: workspace > custom > synced(global) > child > bundled.
    // The agent's own <workspace>/skills/ goes first so a forge-installed pack
    // skill body previews from the agent's copy (matches skills.files / resolveSkill).
    let wsDir = workspaceDir;
    if (!wsDir && agentId) {
      try {
        wsDir = await deps.resolveAgentWorkspaceDir(agentId);
      } catch {
        /* best-effort -- fall back to non-workspace dirs */
      }
    }
    const { resolveSkillsDirCandidates } = await import("./sync.js");
    const bundledDirs = resolveSkillsDirCandidates(deps.bundledRoots());

    const results: Array<{ name: string; content: string; charCount: number }> = [];
    for (const name of requested) {
      // Sanitise: only allow alphanumeric, dashes, underscores
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
        continue;
      }

      let content =
        (
          await resolveSkillWithContext(name, {
            sessionKey,
            projectId,
            workspaceDir: wsDir,
            agentId,
          })
        )?.content ?? null;
      for (const dir of content ? [] : bundledDirs) {
        try {
          content = await fs.readFile(nodePath.join(dir, name, "SKILL.md"), "utf-8");
          break; // found it
        } catch {
          // try next directory
        }
      }
      if (!content) {
        continue;
      }

      // Strip YAML frontmatter
      const stripped = content.replace(/^---\n[\s\S]*?\n---\n*/, "");
      results.push({ name, content: stripped, charCount: stripped.length });
    }
    respond(true, { skills: results });
  });

  // skills.files — browse a single skill's directory for the UI preview modal.
  //   { name }                       -> { dir, files: [{ path, size }] }
  //   { name, path: "scripts/x.py" } -> { path, mime, encoding, content }
  // Resolution reuses resolveSkill (workspace/role/custom/global/child) with a
  // bundled fallback, so per-agent (workspace) skills resolve too. The single
  // `path` read is sandboxed to the resolved skill dir via realpath.
  register("skills.files", async ({ params, respond }: any) => {
    const {
      name,
      workspaceDir,
      agentId,
      sessionKey,
      projectId,
      scope,
      path: reqPath,
    } = (params ?? {}) as {
      name?: string;
      workspaceDir?: string;
      agentId?: string;
      sessionKey?: string;
      projectId?: string;
      scope?: { kind?: string; projectId?: string; library?: ProjectSkillLibrary };
      path?: string;
    };
    if (!name || typeof name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(name)) {
      respond(false, { error: "name must be a slug of [a-zA-Z0-9_-]" });
      return;
    }

    // Resolve the agent's workspace so per-agent, forge-installed pack skills
    // (e.g. a growth-hacker agent's growth-core) resolve. Prefer an explicit
    // workspaceDir; otherwise derive it from agentId -- the AgentDetail skills
    // tab has the agentId, not the on-disk path. Mirrors skills.content.
    let wsDir: string | undefined = typeof workspaceDir === "string" && workspaceDir ? workspaceDir : undefined;
    if (!wsDir && typeof agentId === "string" && agentId) {
      try {
        wsDir = await deps.resolveAgentWorkspaceDir(agentId);
      } catch {
        // best-effort -- fall through to non-workspace resolution
      }
    }

    // Resolve the skill's on-disk directory.
    let dir: string | null = null;
    const scopedProjectId = scope?.kind === "project" ? scope.projectId : projectId;
    const resolved = await resolveSkillWithContext(name, {
      sessionKey,
      projectId: scopedProjectId,
      workspaceDir: wsDir,
      agentId,
    });
    if (resolved) {
      if (
        scope?.kind === "project" &&
        (resolved.projectId !== scope.projectId || (scope.library && resolved.projectLibrary !== scope.library))
      ) {
        respond(false, { error: `project skill not found: ${name}` });
        return;
      }
      dir = resolved.dir;
    } else {
      // Bundled fallback: scan the same candidate roots skills.content uses.
      const { resolveSkillsDirCandidates } = await import("./sync.js");
      for (const base of resolveSkillsDirCandidates(deps.bundledRoots())) {
        const candidate = nodePath.join(base, name);
        try {
          await fs.access(nodePath.join(candidate, "SKILL.md"));
          dir = candidate;
          break;
        } catch {
          // try next
        }
      }
    }
    if (!dir) {
      respond(false, { error: `skill not found: ${name}` });
      return;
    }

    // Single-file read (sandboxed).
    if (typeof reqPath === "string" && reqPath.length > 0) {
      const abs = nodePath.resolve(dir, reqPath);
      let realDir: string;
      let realAbs: string;
      try {
        realDir = await fs.realpath(dir);
        realAbs = await fs.realpath(abs);
      } catch {
        respond(false, { error: "file not found" });
        return;
      }
      const prefix = realDir.endsWith(nodePath.sep) ? realDir : realDir + nodePath.sep;
      if (realAbs !== realDir && !realAbs.startsWith(prefix)) {
        respond(false, { error: "path escapes skill directory" });
        return;
      }
      const MAX_BYTES = 512 * 1024;
      let buf: Buffer;
      try {
        const stat = await fs.stat(realAbs);
        if (!stat.isFile()) {
          respond(false, { error: "not a file" });
          return;
        }
        const fh = await fs.open(realAbs, "r");
        try {
          const size = Math.min(stat.size, MAX_BYTES);
          buf = Buffer.alloc(size);
          await fh.read(buf, 0, size, 0);
        } finally {
          await fh.close();
        }
      } catch {
        respond(false, { error: "could not read file" });
        return;
      }
      // Binary if a NUL byte appears in the sampled bytes.
      const isBinary = buf.includes(0);
      respond(true, {
        path: reqPath,
        encoding: isBinary ? "base64" : "utf8",
        content: isBinary ? buf.toString("base64") : buf.toString("utf-8"),
        truncated: buf.length === MAX_BYTES,
      });
      return;
    }

    // Directory listing (recursive, capped).
    const files: Array<{ path: string; size: number }> = [];
    const MAX_FILES = 200;
    const MAX_DEPTH = 3;
    const walk = async (current: string, depth: number): Promise<void> => {
      if (depth > MAX_DEPTH || files.length >= MAX_FILES) {
        return;
      }
      let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (files.length >= MAX_FILES) {
          return;
        }
        if (e.name.startsWith(".") || e.name === "node_modules") {
          continue;
        }
        const full = nodePath.join(current, e.name);
        if (e.isDirectory()) {
          await walk(full, depth + 1);
        } else if (e.isFile()) {
          let size = 0;
          try {
            size = (await fs.stat(full)).size;
          } catch {
            // ignore
          }
          files.push({ path: nodePath.relative(dir, full).split(nodePath.sep).join("/"), size });
        }
      }
    };
    await walk(dir, 0);
    // SKILL.md first, then alphabetical.
    files.sort((a, b) => {
      if (a.path === "SKILL.md") {
        return -1;
      }
      if (b.path === "SKILL.md") {
        return 1;
      }
      return a.path.localeCompare(b.path);
    });
    respond(true, { ...(resolved?.projectId ? {} : { dir }), files });
  });

  registerSkillNotesRpc(register, deps);

  register("skills.search", async ({ params, respond }: any) => {
    const { query, limit, workspaceDir, agentId, sessionKey, projectId } = (params ?? {}) as {
      query?: string;
      limit?: number;
      workspaceDir?: string;
      agentId?: string;
      sessionKey?: string;
      projectId?: string;
    };
    if (!query || typeof query !== "string") {
      respond(false, { error: "query must be a non-empty string" });
      return;
    }
    const { searchSkills: search } = await import("./sync.js");
    const { resolveAgentSkillRole } = await import("./agent-skill-role.js");
    const results = await search(
      query,
      typeof limit === "number" ? Math.min(limit, 50) : 10,
      workspaceDir,
      agentId ? (resolveAgentSkillRole(agentId) ?? undefined) : undefined,
      undefined,
      { sessionKey, projectId, workspaceDir, agentId },
    );
    respond(true, {
      results: results.map((s) => ({
        name: s.name,
        description: s.description,
        ...publicSkillLocationFields(s),
        emoji: s.emoji,
        tags: s.tags,
        tier: s.tier,
        source: s.isProjectLocal ? "project" : s.isWorkspaceLocal ? "workspace" : "shared",
      })),
    });
  });

  register("project.skills.list", async ({ params, respond }: any) => {
    try {
      const { projectId, query, cursor, limit } = (params ?? {}) as {
        projectId?: string;
        query?: string;
        cursor?: string;
        limit?: number;
      };
      if (!projectId || typeof projectId !== "string") {
        respond(false, { error: "projectId is required" });
        return;
      }
      const hasCursor = cursor != null && cursor !== "";
      const offset = hasCursor ? Number.parseInt(cursor, 10) : 0;
      if (!Number.isSafeInteger(offset) || offset < 0 || (hasCursor && String(offset) !== String(cursor))) {
        respond(false, { error: "invalid cursor" });
        return;
      }
      const pageSize = Math.max(1, Math.min(100, Number.isFinite(limit) ? Math.floor(limit!) : 50));
      const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
      const matches = (await listProjectSkills(projectId))
        .filter((skill) => !needle || skill.name.toLowerCase().includes(needle))
        .toSorted((a, b) => a.name.localeCompare(b.name) || a.library.localeCompare(b.library));
      const items = matches.slice(offset, offset + pageSize);
      const nextOffset = offset + items.length;
      respond(true, {
        items,
        nextCursor: nextOffset < matches.length ? String(nextOffset) : null,
      });
    } catch (error) {
      respond(false, { error: (error as Error).message });
    }
  });

  const parseRef = (value: unknown): ProjectSkillRef => {
    const ref = value as Partial<ProjectSkillRef> | null;
    if (!ref || typeof ref !== "object") {
      throw new Error("project skill reference is required");
    }
    if (typeof ref.projectId !== "string" || typeof ref.name !== "string") {
      throw new Error("projectId and name are required");
    }
    if (ref.library !== "skills" && ref.library !== "skill-data") {
      throw new Error("library must be skills or skill-data");
    }
    return { projectId: ref.projectId, library: ref.library, name: ref.name };
  };

  const parseFiles = (value: unknown): ProjectSkillFileInput[] => {
    if (!Array.isArray(value) || value.length === 0) {
      throw new Error("files must be a non-empty array");
    }
    return value.map((raw) => {
      const file = raw as { path?: unknown; filePath?: unknown; content?: unknown; encoding?: unknown };
      const filePath = typeof file.path === "string" ? file.path : file.filePath;
      if (typeof filePath !== "string" || typeof file.content !== "string") {
        throw new Error("each file requires path and string content");
      }
      if (file.encoding != null && file.encoding !== "utf8" && file.encoding !== "base64") {
        throw new Error("encoding must be utf8 or base64");
      }
      return {
        filePath,
        content: file.encoding === "base64" ? Buffer.from(file.content, "base64") : file.content,
      };
    });
  };

  for (const [method, mutate] of [
    ["project.skills.create", createProjectSkill],
    ["project.skills.update", updateProjectSkill],
  ] as const) {
    register(method, async ({ params, respond, client }: any) => {
      if (client && !isOwnerOperatorCaller(client)) {
        respond(false, { error: "owner_only", message: "Only an owner connection may modify project skills." });
        return;
      }
      try {
        const ref = parseRef(params);
        const skill = await mutate({ ...ref, files: parseFiles(params?.files) });
        respond(true, { skill });
      } catch (error) {
        respond(false, { error: (error as Error).message });
      }
    });
  }

  register("project.skills.visibility", async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may modify project skill visibility." });
      return;
    }
    try {
      const { projectId, name, visibility } = (params ?? {}) as {
        projectId?: string;
        name?: string;
        visibility?: ProjectSkillVisibility;
      };
      if (!projectId || !name || !visibility) {
        throw new Error("projectId, name and visibility are required");
      }
      const config = await setProjectSkillVisibility({ projectId, name, visibility });
      const skill = (await listProjectSkills(projectId)).find((item) => item.name === name) ?? null;
      respond(true, { config, skill });
    } catch (error) {
      respond(false, { error: (error as Error).message });
    }
  });

  register("project.skills.trash", async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may trash project skills." });
      return;
    }
    try {
      const trash = await trashProjectSkill(parseRef(params));
      respond(true, { trash });
    } catch (error) {
      respond(false, { error: (error as Error).message });
    }
  });

  for (const [method, mutate] of [
    ["project.skills.copy", copyProjectSkill],
    ["project.skills.move", moveProjectSkill],
  ] as const) {
    register(method, async ({ params, respond, client }: any) => {
      if (client && !isOwnerOperatorCaller(client)) {
        respond(false, { error: "owner_only", message: "Only an owner connection may copy or move project skills." });
        return;
      }
      try {
        const skill = await mutate({
          source: parseRef(params?.source),
          destination: parseRef(params?.destination),
        });
        respond(true, { skill });
      } catch (error) {
        respond(false, { error: (error as Error).message });
      }
    });
  }

  register("project.skills.restore", async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may restore project skills." });
      return;
    }
    try {
      const trashId = typeof params?.trashId === "string" ? params.trashId : "";
      if (!trashId) {
        throw new Error("trashId is required");
      }
      const skill = await restoreTrashedProjectSkill({
        trashId,
        ...(params?.destination ? { destination: parseRef(params.destination) } : {}),
      });
      respond(true, { skill });
    } catch (error) {
      respond(false, { error: (error as Error).message });
    }
  });

  register("project.skills.delete_permanently", async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, {
        error: "owner_only",
        message: "Only an owner connection may permanently delete project skills.",
      });
      return;
    }
    try {
      await deleteProjectSkillPermanently(parseRef(params));
      respond(true, { ok: true });
    } catch (error) {
      respond(false, { error: (error as Error).message });
    }
  });

  register("skills.refresh", async ({ respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may refresh the skills index." });
      return;
    }
    const { refreshSkillIndex: refreshSkillIndexWithRoots } = await import("./sync.js");
    const result = await refreshSkillIndexWithRoots(deps.log, deps.bundledRoots());
    respond(true, { message: `Skills index refreshed`, count: result.count });
  });
}

/**
 * Core handlers since plugin-migration chunk 23 (cutover batch 1): the
 * skills.* and project.skills.* names in one map, bodies verbatim through the
 * registrar above. `deps` exists for the contract suites; production takes
 * the defaults -- the canon's bundled root (the roots step), the runtime's
 * own workspace resolver and a subsystem logger.
 */
export function buildSkillsHandlers(deps: Partial<SkillsRpcDeps> = {}): GatewayRequestHandlers {
  const handlers: Record<string, (ctx: any) => unknown> = {};
  registerSkillsRpcs(
    (method, handler) => {
      handlers[method] = handler;
    },
    {
      resolveAgentWorkspaceDir: deps.resolveAgentWorkspaceDir ?? resolveAgentWorkspaceDir,
      bundledRoots: deps.bundledRoots ?? (() => [resolvePlayerOneBundledContentDir("")]),
      log: deps.log ?? createSubsystemLogger("skills-rpc"),
    },
  );
  return handlers as GatewayRequestHandlers;
}

export const skillsRpcHandlers = buildSkillsHandlers();
