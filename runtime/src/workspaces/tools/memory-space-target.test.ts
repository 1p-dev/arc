import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSaveMemoryTool } from "../../agents/memory/save-memory.js";
import { detectToolFailure } from "../../agents/memory/turn-failures.js";
import { toToolDefinitions } from "../../agents/pi-tool-definition-adapter.js";
import { isToolResultError } from "../../agents/pi-tool-result-error.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../../agents/policy/local-resource-principal.js";
import {
  WorkspaceDeleteFileInput,
  WorkspaceEditFileInput,
  WorkspaceListFilesInput,
  WorkspaceMoveFileInput,
  WorkspaceReadFileInput,
  WorkspaceSearchInput,
  WorkspaceWriteFileInput,
} from "../../agents/tools/registry/tool-schemas.js";
import { setProjectMemoryAccess } from "../../memory-space-registry/attach.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { createProject, setSystemAgentIds } from "../../projects/store.js";
import { workspaceCreate } from "../manager.js";
import { createWorkspaceEditFileTool, createWorkspaceReadFileTool, createWorkspaceWriteFileTool } from "./files.js";
import { closestAuthorisedMemorySpace } from "./memory-space-target.js";

let directory = "";

function createSpaceContracts(systemRoot: string, inboxRel = "memory/inbox"): void {
  mkdirSync(join(systemRoot, "system"), { recursive: true });
  mkdirSync(join(systemRoot, inboxRel), { recursive: true });
  writeFileSync(join(systemRoot, "READ.md"), "# Read\n\nDurable project knowledge.\n", "utf8");
  writeFileSync(join(systemRoot, "WRITE.md"), `# Write\n\nSave ordinary notes under \`${inboxRel}/\`.\n`, "utf8");
}

function insertSpace(input: {
  slug: string;
  workspacePath: string;
  systemRoot: string;
  legacy?: boolean;
  inboxRel?: string;
  spaceKind?: "agent" | "shared";
  ownerAgentId?: string | null;
}): string {
  createSpaceContracts(
    input.systemRoot,
    input.inboxRel ?? (input.legacy ? "engram/inbox" : "memory/inbox"), // identity-scan-ok: legacy wrapped Memory Space inbox path fixture
  );
  const now = new Date().toISOString();
  const spaceKind = input.spaceKind ?? "shared";
  const ownerAgentId = spaceKind === "agent" ? (input.ownerAgentId ?? "worker") : null;
  getOrchestrationDb()
    .prepare(
      `INSERT INTO memory_systems (
        slug, workspace_path, system_root, audience, purpose, summary, categories, access_json,
        is_legacy_engram, created_at, updated_at, space_kind, owner_agent_id
      ) VALUES (?, ?, ?, 'internal', NULL, 'Test space', '[]', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.slug,
      input.workspacePath,
      input.systemRoot,
      JSON.stringify({
        audience: "internal",
        owners: ownerAgentId ? [ownerAgentId] : [],
        agents: { "*": { r: false, w: false, s: false } },
      }),
      input.legacy ? 1 : 0,
      now,
      now,
      spaceKind,
      ownerAgentId,
    );
  const row = getOrchestrationDb().prepare("SELECT memory_id FROM memory_systems WHERE slug = ?").get(input.slug) as {
    memory_id: string;
  };
  return row.memory_id;
}

function parseResult(result: { content: unknown[] }): Record<string, unknown> {
  const first = result.content[0] as { text?: string } | undefined;
  return JSON.parse(first?.text ?? "{}") as Record<string, unknown>;
}

function createDirectoryLink(target: string, link: string): boolean {
  try {
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "memory-space-target-"));
  const stateDir = join(directory, "state");
  mkdirSync(stateDir, { recursive: true });
  const configPath = join(stateDir, "1p.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      agents: {
        list: [
          { id: "worker" },
          { id: "agy-pc", runtime: { type: "acp" } },
          { id: "remote-a2a", runtime: { type: "a2a" } },
          { id: "jailed-bot", sandbox: { mode: "all" } },
        ],
      },
    }),
    "utf8",
  );
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  vi.stubEnv("PLAYER_ONE_PUBLIC_URL", "https://arc.example.com");
  invalidateAgentLocalResourcePrincipalCache();
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  invalidateAgentLocalResourcePrincipalCache();
  rmSync(directory, { recursive: true, force: true });
});

describe("memorySpace target on workspace file tools (T-1214-memory-save-without-copying-a-uuid)", () => {
  it("exposes memorySpace only on write, edit and read — never delete, move, list or search", () => {
    expect("memorySpace" in WorkspaceWriteFileInput.properties).toBe(true);
    expect("memorySpace" in WorkspaceEditFileInput.properties).toBe(true);
    expect("memorySpace" in WorkspaceReadFileInput.properties).toBe(true);
    expect("memorySpace" in WorkspaceDeleteFileInput.properties).toBe(false);
    expect("memorySpace" in WorkspaceMoveFileInput.properties).toBe(false);
    expect("memorySpace" in WorkspaceListFilesInput.properties).toBe(false);
    expect("memorySpace" in WorkspaceSearchInput.properties).toBe(false);
  });

  it("lets both an ordinary agent and a harness write, read and edit across shared, secondary, dedicated and legacy containers with zero UUIDs", async () => {
    const project = createProject({ name: "Player One" });

    const mainContainer = join(directory, "memory-systems");
    const mainWs = await workspaceCreate({ name: "Memory systems", localPath: mainContainer });
    const divMemoryId = insertSpace({
      slug: "div-example-memory",
      workspacePath: mainContainer,
      systemRoot: join(mainContainer, "memories", "div-example-memory"),
    });
    setProjectMemoryAccess({ projectId: project.id, memoryId: "div-example-memory", linkPolicy: "manage" });

    const secondaryContainer = join(directory, "secondary-memory-systems");
    const secondaryWs = await workspaceCreate({ name: "Secondary memories", localPath: secondaryContainer });
    insertSpace({
      slug: "business-brain",
      workspacePath: secondaryContainer,
      systemRoot: join(secondaryContainer, "memories", "business-brain"),
    });
    setProjectMemoryAccess({ projectId: project.id, memoryId: "business-brain", linkPolicy: "manage" });

    const dedicatedRoot = join(directory, "dedicated-space");
    const dedicatedWs = await workspaceCreate({ name: "Dedicated Space", localPath: dedicatedRoot });
    insertSpace({
      slug: "dedicated-space",
      workspacePath: dedicatedRoot,
      systemRoot: dedicatedRoot,
    });
    setProjectMemoryAccess({ projectId: project.id, memoryId: "dedicated-space", linkPolicy: "manage" });

    const legacyContainer = join(directory, "legacy-agent-ws");
    await workspaceCreate({ name: "Legacy Agent", localPath: legacyContainer, agentId: "worker" });
    insertSpace({
      slug: "legacy-engram",
      workspacePath: legacyContainer,
      systemRoot: legacyContainer,
      legacy: true,
      spaceKind: "agent",
      ownerAgentId: "worker",
    });

    const harnessCtx = { agentId: "agy-pc", projectId: project.id, sandboxed: false };
    const workerCtx = { agentId: "worker", projectId: project.id, sandboxed: false };

    // save_memory emits { memorySpace, path } with no container UUID.
    const guideRaw = await createSaveMemoryTool(undefined, harnessCtx).execute("guide", {
      target_slug: "div-example-memory",
    });
    expect(typeof guideRaw).toBe("string");
    const guide = guideRaw as string;
    expect(guide).toContain('"memorySpace": "div-example-memory"');
    expect(guide).not.toContain(mainWs.id);

    // Harness writes, reads, and edits via slug with no UUID.
    const writeRes = parseResult(
      await createWorkspaceWriteFileTool(harnessCtx).execute("w1", {
        memorySpace: "div-example-memory",
        path: "memory/inbox/2026-12-15-harness-note.md",
        content: "# Harness note\n\nOriginal line.\n",
      }),
    );
    expect(writeRes).toMatchObject({
      workspaceId: mainWs.id,
      path: "memory/inbox/2026-12-15-harness-note.md",
    });
    expect(String(writeRes.workspaceLink)).toContain(`workspace://${mainWs.id}/memories/div-example-memory/`);

    const readRes = parseResult(
      await createWorkspaceReadFileTool(harnessCtx).execute("r1", {
        memorySpace: "div-example-memory",
        path: "memory/inbox/2026-12-15-harness-note.md",
      }),
    );
    expect(readRes.content).toContain("Original line.");

    const editRes = parseResult(
      await createWorkspaceEditFileTool(harnessCtx).execute("e1", {
        memorySpace: "div-example-memory",
        path: "memory/inbox/2026-12-15-harness-note.md",
        old_string: "Original line.",
        new_string: "Corrected line.",
      }),
    );
    expect(editRes).toMatchObject({ replacements: 1 });
    expect(
      readFileSync(
        join(mainContainer, "memories", "div-example-memory", "memory", "inbox", "2026-12-15-harness-note.md"),
        "utf8",
      ),
    ).toContain("Corrected line.");

    // Exact arc:// ref (including uppercase UUID) also resolves.
    const byRefRes = parseResult(
      await createWorkspaceReadFileTool(workerCtx).execute("r-ref", {
        memorySpace: `arc://arc.example.com/${divMemoryId.toUpperCase()}`,
        path: "memory/inbox/2026-12-15-harness-note.md",
      }),
    );
    expect(byRefRes.content).toContain("Corrected line.");

    // Secondary container (business-brain-style) resolves cleanly to its own container workspace.
    const secondaryWrite = parseResult(
      await createWorkspaceWriteFileTool(workerCtx).execute("w2", {
        memorySpace: "business-brain",
        path: "memory/inbox/2026-12-15-ordinary-note.md",
        content: "# Ordinary agent note\n",
      }),
    );
    expect(secondaryWrite).toMatchObject({ workspaceId: secondaryWs.id });

    // Dedicated root container (no basePath).
    const dedicatedWrite = parseResult(
      await createWorkspaceWriteFileTool(workerCtx).execute("w3", {
        memorySpace: "dedicated-space",
        path: "memory/inbox/2026-12-15-dedicated.md",
        content: "# Dedicated\n",
      }),
    );
    expect(dedicatedWrite).toMatchObject({ workspaceId: dedicatedWs.id });

    // Legacy engram space in agent's own workspace.
    const legacyInboxPath = ["engram", "inbox", "2026-12-15-legacy.md"].join("/");
    const legacyWrite = parseResult(
      await createWorkspaceWriteFileTool(workerCtx).execute("w4", {
        memorySpace: "legacy-engram",
        path: legacyInboxPath,
        content: "# Legacy\n",
      }),
    );
    expect(legacyWrite).toMatchObject({ path: legacyInboxPath });
  });

  it("refuses imported (a2a) and sandboxed/jailed callers BEFORE any Space lookup", async () => {
    const project = createProject({ name: "Player One" });
    const container = join(directory, "memory-systems");
    await workspaceCreate({ name: "Memory systems", localPath: container });
    insertSpace({
      slug: "div-example-memory",
      workspacePath: container,
      systemRoot: join(container, "memories", "div-example-memory"),
    });
    setProjectMemoryAccess({ projectId: project.id, memoryId: "div-example-memory", linkPolicy: "manage" });

    // Imported a2a agent refused identically for existing and nonexistent Space.
    for (const slug of ["div-example-memory", "does-not-exist"]) {
      const res = parseResult(
        await createWorkspaceWriteFileTool({ agentId: "remote-a2a", projectId: project.id }).execute("imp", {
          memorySpace: slug,
          path: "memory/inbox/2026-12-15-x.md",
          content: "blocked",
        }),
      );
      expect(res.error).toBe("imported_agent_no_local_resources");
    }

    // Registered jailed agent refused before lookup on write, edit, and read.
    for (const slug of ["div-example-memory", "does-not-exist"]) {
      const w = parseResult(
        await createWorkspaceWriteFileTool({ agentId: "jailed-bot", projectId: project.id }).execute("j-w", {
          memorySpace: slug,
          path: "memory/inbox/2026-12-15-x.md",
          content: "blocked",
        }),
      );
      expect(w.error).toBe("sandbox_forbidden");

      const r = parseResult(
        await createWorkspaceReadFileTool({ agentId: "jailed-bot", projectId: project.id }).execute("j-r", {
          memorySpace: slug,
          path: "READ.md",
        }),
      );
      expect(r.error).toBe("sandbox_forbidden");
    }

    // Context sandboxed: true also refused before lookup.
    const sb = parseResult(
      await createWorkspaceEditFileTool({ agentId: "worker", projectId: project.id, sandboxed: true }).execute("sb-e", {
        memorySpace: "div-example-memory",
        path: "READ.md",
        old_string: "Read",
        new_string: "Hacked",
      }),
    );
    expect(sb.error).toBe("sandbox_forbidden");
  });

  it("refuses a read-only Space on write and edit while allowing read", async () => {
    const project = createProject({ name: "Player One" });
    const container = join(directory, "memory-systems");
    await workspaceCreate({ name: "Memory systems", localPath: container });
    const root = join(container, "memories", "ro-space");
    insertSpace({ slug: "ro-space", workspacePath: container, systemRoot: root });
    writeFileSync(join(root, "memory", "inbox", "existing.md"), "Read-only content.\n", "utf8");
    setProjectMemoryAccess({ projectId: project.id, memoryId: "ro-space", linkPolicy: "use" });

    const ctx = { agentId: "worker", projectId: project.id, sandboxed: false };

    const writeRes = parseResult(
      await createWorkspaceWriteFileTool(ctx).execute("ro-w", {
        memorySpace: "ro-space",
        path: "memory/inbox/2026-12-15-deny.md",
        content: "nope",
      }),
    );
    expect(writeRes.error).toBe("memory_write_access_required");

    const editRes = parseResult(
      await createWorkspaceEditFileTool(ctx).execute("ro-e", {
        memorySpace: "ro-space",
        path: "memory/inbox/existing.md",
        old_string: "Read-only",
        new_string: "Writable",
      }),
    );
    expect(editRes.error).toBe("memory_write_access_required");

    const readRes = parseResult(
      await createWorkspaceReadFileTool(ctx).execute("ro-r", {
        memorySpace: "ro-space",
        path: "memory/inbox/existing.md",
      }),
    );
    expect(readRes.content).toContain("Read-only content.");
  });

  it("returns the exact same refusal for unknown and unauthorised Spaces (no existence oracle) and hints only authorised close matches", async () => {
    const projectA = createProject({ name: "Project A" });
    const projectB = createProject({ name: "Project B" });
    const container = join(directory, "memory-systems");
    await workspaceCreate({ name: "Memory systems", localPath: container });

    insertSpace({
      slug: "div-example-memory",
      workspacePath: container,
      systemRoot: join(container, "memories", "div-example-memory"),
    });
    setProjectMemoryAccess({ projectId: projectA.id, memoryId: "div-example-memory", linkPolicy: "manage" });

    insertSpace({
      slug: "div-example-readonly",
      workspacePath: container,
      systemRoot: join(container, "memories", "div-example-readonly"),
    });
    setProjectMemoryAccess({ projectId: projectA.id, memoryId: "div-example-readonly", linkPolicy: "use" });

    // Unauthorised space in another project — must NEVER be revealed or hinted.
    insertSpace({
      slug: "secret-finance",
      workspacePath: container,
      systemRoot: join(container, "memories", "secret-finance"),
    });
    setProjectMemoryAccess({ projectId: projectB.id, memoryId: "secret-finance", linkPolicy: "manage" });

    const ctx = { agentId: "worker", projectId: projectA.id, sandboxed: false };

    const unknownRes = parseResult(
      await createWorkspaceWriteFileTool(ctx).execute("unk", {
        memorySpace: "totally-missing",
        path: "memory/inbox/2026-12-15-a.md",
        content: "x",
      }),
    );
    const unauthRes = parseResult(
      await createWorkspaceWriteFileTool(ctx).execute("unauth", {
        memorySpace: "secret-finance",
        path: "memory/inbox/2026-12-15-a.md",
        content: "x",
      }),
    );
    expect(unknownRes.error).toBe("memory_space_not_found");
    expect(unauthRes.error).toBe("memory_space_not_found");
    // Normalising the echoed input, the two responses are byte-for-byte identical (no existence oracle, no confirm_required).
    expect(String(unauthRes.message).replace("secret-finance", "<INPUT>")).toBe(
      String(unknownRes.message).replace("totally-missing", "<INPUT>"),
    );

    // Typo close to the unauthorised space must NOT hint it.
    const unauthTypo = parseResult(
      await createWorkspaceWriteFileTool(ctx).execute("unauth-typo", {
        memorySpace: "secret-financ",
        path: "memory/inbox/2026-12-15-a.md",
        content: "x",
      }),
    );
    expect(unauthTypo.error).toBe("memory_space_not_found");
    expect(String(unauthTypo.message)).not.toContain("secret-finance");
    expect(String(unauthTypo.message)).not.toContain("Did you mean");

    // Typo close to a read-only space is NOT hinted on write, but IS hinted on read.
    const roWriteTypo = parseResult(
      await createWorkspaceWriteFileTool(ctx).execute("ro-w-typo", {
        memorySpace: "div-example-readonli",
        path: "memory/inbox/2026-12-15-a.md",
        content: "x",
      }),
    );
    expect(roWriteTypo.error).toBe("memory_space_not_found");
    expect(String(roWriteTypo.message)).not.toContain("div-example-readonly");

    const roReadTypo = parseResult(
      await createWorkspaceReadFileTool(ctx).execute("ro-r-typo", {
        memorySpace: "div-example-readonli",
        path: "READ.md",
      }),
    );
    expect(roReadTypo.error).toBe("memory_space_not_found");
    expect(String(roReadTypo.message)).toContain("Did you mean 'div-example-readonly'?");

    // Typo close to an authorised writable space hints it without writing anything.
    const authTypo = parseResult(
      await createWorkspaceWriteFileTool(ctx).execute("auth-typo", {
        memorySpace: "div-example-memry",
        path: "memory/inbox/2026-12-15-typo.md",
        content: "must not auto-write",
      }),
    );
    expect(authTypo.error).toBe("memory_space_not_found");
    expect(String(authTypo.message)).toContain("Did you mean 'div-example-memory'?");
    expect(existsSync(join(container, "memories", "div-example-memory", "memory", "inbox", "2026-12-15-typo.md"))).toBe(
      false,
    );

    // Ambiguous tie between two authorised spaces returns null (no hint).
    expect(
      closestAuthorisedMemorySpace("div-example-ab", [{ slug: "div-example-aa" }, { slug: "div-example-ac" }]),
    ).toBeNull();
  });

  it("enforces mutual exclusion, path traversal, symlink, structural-path, and refusal-mark guards", async () => {
    const project = createProject({ name: "Player One" });
    const container = join(directory, "memory-systems");
    const ws = await workspaceCreate({ name: "Memory systems", localPath: container });

    insertSpace({
      slug: "space-a",
      workspacePath: container,
      systemRoot: join(container, "memories", "space-a"),
    });
    insertSpace({
      slug: "space-b",
      workspacePath: container,
      systemRoot: join(container, "memories", "space-b"),
    });
    setProjectMemoryAccess({ projectId: project.id, memoryId: "space-a", linkPolicy: "manage" });
    setProjectMemoryAccess({ projectId: project.id, memoryId: "space-b", linkPolicy: "manage" });

    const ctx = { agentId: "worker", projectId: project.id, sandboxed: false };
    const writeTool = createWorkspaceWriteFileTool(ctx);

    // Mutual exclusion with workspaceId, basePath, temp, and empty memorySpace.
    for (const badParams of [
      { memorySpace: "space-a", workspaceId: ws.id, path: "memory/inbox/a.md", content: "x" },
      { memorySpace: "space-a", basePath: "memories/space-b", path: "memory/inbox/a.md", content: "x" },
      { memorySpace: "space-a", temp: true, path: "memory/inbox/a.md", content: "x" },
      { memorySpace: "   ", path: "memory/inbox/a.md", content: "x" },
    ]) {
      const res = parseResult(await writeTool.execute("bad", badParams));
      expect(res.error).toBe("invalid_params");
    }

    // Refusals carry the structural refusal mark so they never trigger the save_memory failure banner.
    const [def] = toToolDefinitions([writeTool as unknown as Parameters<typeof toToolDefinitions>[0][number]]);
    if (!def) {
      throw new Error("missing tool definition");
    }
    const boundaryResult = await def.execute(
      "call-refusal",
      { memorySpace: "no-such-space", path: "memory/inbox/a.md", content: "x" },
      undefined,
      undefined,
      {} as never,
    );
    expect((boundaryResult as { details?: Record<string, unknown> }).details?.refusal).toBe(true);
    expect(
      detectToolFailure({
        toolName: "workspace_write_file",
        isError: isToolResultError(boundaryResult),
        result: (boundaryResult as { content?: unknown }).content,
        details: (boundaryResult as { details?: unknown }).details,
      })?.exploratory,
    ).toBe(true);

    // Traversal into sibling space or host root is refused.
    for (const badPath of ["../space-b/memory/inbox/escape.md", "/etc/passwd"]) {
      const res = parseResult(
        await writeTool.execute("esc", {
          memorySpace: "space-a",
          path: badPath,
          content: "escape",
        }),
      );
      expect(res.error).toBe("workspace_write_file_failed");
      expect(String(res.message)).toMatch(/invalid_workspace_path|outside/i);
    }
    expect(existsSync(join(container, "memories", "space-b", "memory", "inbox", "escape.md"))).toBe(false);

    // Root-bound space still refuses AGENTS.md via structuralPathRefusal.
    const rootBound = join(directory, "root-bound");
    await workspaceCreate({ name: "Root Bound", localPath: rootBound });
    insertSpace({ slug: "root-bound", workspacePath: rootBound, systemRoot: rootBound });
    setProjectMemoryAccess({ projectId: project.id, memoryId: "root-bound", linkPolicy: "manage" });
    const agentsRes = parseResult(
      await writeTool.execute("agents", {
        memorySpace: "root-bound",
        path: "AGENTS.md",
        content: "overwrite",
      }),
    );
    expect(agentsRes.error).toBe("protected_path");

    // Writing to the Memory Space container outside any Space still refuses with
    // workspace_holds_memory_spaces and points callers to memorySpace (no UUID).
    const containerOutside = parseResult(
      await writeTool.execute("container-outside", {
        workspaceId: ws.id,
        path: "stray.md",
        content: "nope",
      }),
    );
    expect(containerOutside.error).toBe("workspace_holds_memory_spaces");
    expect(String(containerOutside.message)).toContain("memorySpace");

    // Symlinked space root is refused at call time with memory_workspace_path_unsafe.
    const outsideDir = join(directory, "outside-symlink-target");
    mkdirSync(join(outsideDir, "memory", "inbox"), { recursive: true });
    const linkedSpaceRoot = join(container, "memories", "linked-space");
    if (createDirectoryLink(outsideDir, linkedSpaceRoot)) {
      const now = new Date().toISOString();
      getOrchestrationDb()
        .prepare(
          `INSERT INTO memory_systems (
            slug, workspace_path, system_root, audience, purpose, summary, categories, access_json,
            is_legacy_engram, created_at, updated_at, space_kind, owner_agent_id
          ) VALUES (?, ?, ?, 'internal', NULL, 'Linked', '[]', ?, 0, ?, ?, 'shared', NULL)`,
        )
        .run(
          "linked-space",
          container,
          linkedSpaceRoot,
          JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: false, w: false, s: false } } }),
          now,
          now,
        );
      setProjectMemoryAccess({ projectId: project.id, memoryId: "linked-space", linkPolicy: "manage" });

      const symRes = parseResult(
        await writeTool.execute("sym", {
          memorySpace: "linked-space",
          path: "memory/inbox/2026-12-15-escape.md",
          content: "blocked",
        }),
      );
      expect(symRes.error).toBe("memory_workspace_path_unsafe");
      expect(existsSync(join(outsideDir, "memory", "inbox", "2026-12-15-escape.md"))).toBe(false);
    }
  });

  it("on a missing file, read and edit by memorySpace say the path is Space-relative and that sleep may have filed the note", async () => {
    const project = createProject({ name: "Ops" });
    // An agent's own Space at <workspace>/memory: its inbox links as memory/memory/inbox/.
    const agentWs = join(directory, "agent-ws");
    await workspaceCreate({ name: "Agent", localPath: agentWs, agentId: "worker" });
    insertSpace({
      slug: "worker-memory",
      workspacePath: agentWs,
      systemRoot: join(agentWs, "memory"),
      spaceKind: "agent",
      ownerAgentId: "worker",
    });
    const ctx = { agentId: "worker", projectId: project.id, sandboxed: false };
    const written = parseResult(
      await createWorkspaceWriteFileTool(ctx).execute("w", {
        memorySpace: "worker-memory",
        path: "memory/inbox/2026-12-21-note.md",
        content: "Original.\n",
      }),
    );
    expect(String(written.workspaceLink)).toContain("/memory/memory/inbox/2026-12-21-note.md");

    // Dropping the leading memory/ (or copying the link's container-relative path) misses the file.
    const edit = parseResult(
      await createWorkspaceEditFileTool(ctx).execute("e", {
        memorySpace: "worker-memory",
        path: "inbox/2026-12-21-note.md",
        old_string: "Original.",
        new_string: "Corrected.",
      }),
    );
    const read = parseResult(
      await createWorkspaceReadFileTool(ctx).execute("r", {
        memorySpace: "worker-memory",
        path: "memory/memory/inbox/2026-12-21-note.md",
      }),
    );
    expect(edit.error).toBe("read_failed");
    expect(read.error).toBe("workspace_read_file_failed");
    for (const [res, asked] of [
      [edit, "inbox/2026-12-21-note.md"],
      [read, "memory/memory/inbox/2026-12-21-note.md"],
    ] as const) {
      const message = String(res.message);
      expect(message).toContain("(ENOENT)");
      expect(message).toContain(
        `relative to the root of Memory Space 'worker-memory': this looked for '${asked}' there`,
      );
      expect(message).toContain("an inbox note is 'memory/inbox/<file>.md'");
      expect(message).toContain("sleep may already have filed it");
      expect(message).toContain("context_search");
      expect(message).not.toContain("basePath");
      expect(message).not.toContain(directory);
    }

    // The right path still edits, and the hint is only for a missing file.
    const ok = parseResult(
      await createWorkspaceEditFileTool(ctx).execute("e2", {
        memorySpace: "worker-memory",
        path: "memory/inbox/2026-12-21-note.md",
        old_string: "Nope.",
        new_string: "Corrected.",
      }),
    );
    expect(ok.error).toBe("not_found");
    expect(String(ok.message)).not.toContain("sleep may already have filed it");
  });
});
