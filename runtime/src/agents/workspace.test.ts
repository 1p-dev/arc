import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { makeTempWorkspace, writeWorkspaceFile } from "../test-helpers/workspace.js";
import { withEnvAsync } from "../test-utils/env.js";
import { invalidateAgentLocalResourcePrincipalCache } from "./policy/local-resource-principal.js";
import {
  DEFAULT_AGENTS_FILENAME,
  DEFAULT_BOOTSTRAP_FILENAME,
  DEFAULT_MEMORY_ALT_FILENAME,
  DEFAULT_MEMORY_FILENAME,
  DEFAULT_SENTRY_FILENAME,
  DEFAULT_USER_FILENAME,
  ensureAgentWorkspace,
  filterBootstrapFilesForSession,
  loadWorkspaceBootstrapFiles,
  resolveDefaultAgentWorkspaceDir,
  type WorkspaceBootstrapFile,
} from "./workspace.js";

// src/agents/bootstrap-templates/BOOTSTRAP.md is a build-generated artifact (gitignored),
// copied from the canonical deploy/templates/BOOTSTRAP.md. Regenerate it before
// these tests run so ensureAgentWorkspace's bootstrap-seed assertions have it.
beforeAll(async () => {
  const runtimePackageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const src = path.join(runtimePackageRoot, "..", "deploy", "templates", "BOOTSTRAP.md");
  const dest = path.join(runtimePackageRoot, "src", "agents", "bootstrap-templates", "BOOTSTRAP.md");
  try {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
  } catch {
    // Canonical source not reachable in this context; the dependent test surfaces it.
  }
});

// The workspace dir hangs off the config home (`resolvePlayerOneConfigHome`):
// `<home>/.1p/workspace`, whether or not `.1p` exists yet.
describe("resolveDefaultAgentWorkspaceDir", () => {
  it("uses PLAYER_ONE_HOME for default workspace resolution", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-workspace-fresh-"));
    try {
      const dir = resolveDefaultAgentWorkspaceDir({
        PLAYER_ONE_HOME: home,
        HOME: "/home/other",
      } as NodeJS.ProcessEnv);

      expect(dir).toBe(path.join(path.resolve(home), ".1p", "workspace"));
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

const WORKSPACE_STATE_PATH_SEGMENTS = [".1p", "workspace-state.json"] as const;

async function readWorkspaceState(dir: string): Promise<{
  version: number;
  bootstrapSeededAt?: string;
  setupCompletedAt?: string;
}> {
  const raw = await fs.readFile(path.join(dir, ...WORKSPACE_STATE_PATH_SEGMENTS), "utf-8");
  return JSON.parse(raw) as {
    version: number;
    bootstrapSeededAt?: string;
    setupCompletedAt?: string;
  };
}

async function withTempConfig(
  params: {
    configRaw: string;
    agentFilesMode?: "off" | "only";
    agentFiles?: Record<string, string>;
  },
  run: () => Promise<void>,
): Promise<void> {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-workspace-cfg-"));
  const configPath = path.join(stateDir, "1p.json");
  await fs.writeFile(configPath, params.configRaw, "utf-8");
  for (const [agentId, raw] of Object.entries(params.agentFiles ?? {})) {
    const agentDir = path.join(stateDir, "agents", agentId);
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(path.join(agentDir, "agent.json"), raw, "utf-8");
  }
  try {
    await withEnvAsync(
      {
        PLAYER_ONE_STATE_DIR: stateDir,
        PLAYER_ONE_CONFIG_PATH: configPath,
        PLAYER_ONE_AGENT_FILES: params.agentFilesMode ?? "off",
      },
      async () => {
        closePlayerOneDb();
        invalidateAgentLocalResourcePrincipalCache();
        try {
          await run();
        } finally {
          closePlayerOneDb();
          invalidateAgentLocalResourcePrincipalCache();
        }
      },
    );
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

async function writeWorkspaceState(
  dir: string,
  state: { version: number; bootstrapSeededAt?: string; setupCompletedAt?: string },
): Promise<void> {
  const statePath = path.join(dir, ...WORKSPACE_STATE_PATH_SEGMENTS);
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf-8");
}

async function expectBootstrapSeeded(dir: string) {
  await expect(fs.access(path.join(dir, DEFAULT_BOOTSTRAP_FILENAME))).resolves.toBeUndefined();
  const state = await readWorkspaceState(dir);
  expect(state.bootstrapSeededAt).toMatch(/\d{4}-\d{2}-\d{2}T/);
}

async function expectCompletedWithoutBootstrap(dir: string) {
  // USER.md is never seeded: what an agent knows about the operator is on the
  // operator's contact card.
  await expect(fs.access(path.join(dir, DEFAULT_USER_FILENAME))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.access(path.join(dir, DEFAULT_BOOTSTRAP_FILENAME))).rejects.toMatchObject({
    code: "ENOENT",
  });
  const state = await readWorkspaceState(dir);
  expect(state.setupCompletedAt).toMatch(/\d{4}-\d{2}-\d{2}T/);
}

function expectSubagentAllowedBootstrapNames(files: WorkspaceBootstrapFile[]) {
  const names = files.map((file) => file.name);
  expect(names).toContain("AGENTS.md");
  expect(names).toContain("ROLE.md");
  expect(names).not.toContain("USER.md");
  expect(names).not.toContain("SOUL.md");
  expect(names).not.toContain("TOOLS.md");
  expect(names).not.toContain("IDENTITY.md");
  expect(names).not.toContain("HEARTBEAT.md");
  expect(names).not.toContain("BOOTSTRAP.md");
  expect(names).not.toContain("MEMORY.md");
}

describe("ensureAgentWorkspace", () => {
  it("creates BOOTSTRAP.md and records a seeded marker for brand new workspaces", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "main" });

    await expectBootstrapSeeded(tempDir);
    expect((await readWorkspaceState(tempDir)).setupCompletedAt).toBeUndefined();
  });

  // This case has passed since it was written, and the guard it covers was dead
  // in production the whole time: `agentId` was OPTIONAL, and not one of the
  // nine call sites passed it, so `params.agentId === FALLBACK_AGENT_ID` was
  // never true outside this file. The test supplied the input the product never
  // did. It is required at the type level now, so the compiler holds the call
  // sites to it and this case tests the guard rather than the test's own
  // argument.
  it("never seeds bootstrap files for the passthrough agent, even with ensureBootstrapFiles", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");

    const result = await ensureAgentWorkspace({
      dir: tempDir,
      ensureBootstrapFiles: true,
      agentId: "passthrough",
    });

    for (const name of [DEFAULT_AGENTS_FILENAME, DEFAULT_USER_FILENAME, DEFAULT_BOOTSTRAP_FILENAME]) {
      await expect(fs.access(path.join(tempDir, name))).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(result.agentsPath).toBeUndefined();
  });

  it("CONTROL: an ordinary agent with the same inputs IS seeded (without BOOTSTRAP.md)", async () => {
    // Without this the case above passes just as well against a function that
    // seeds nothing at all, and "the passthrough workspace stayed bare" would
    // be true for the wrong reason.
    const tempDir = await makeTempWorkspace("player-one-workspace-");

    const result = await ensureAgentWorkspace({
      dir: tempDir,
      ensureBootstrapFiles: true,
      agentId: "ada",
    });

    await expect(fs.access(path.join(tempDir, DEFAULT_AGENTS_FILENAME))).resolves.toBeUndefined();
    await expect(fs.access(path.join(tempDir, DEFAULT_SENTRY_FILENAME))).resolves.toBeUndefined();
    await expectCompletedWithoutBootstrap(tempDir);
    expect((await readWorkspaceState(tempDir)).bootstrapSeededAt).toBeUndefined();
    expect(result.agentsPath).toBeDefined();
  });

  it("removes a platform-seeded BOOTSTRAP.md from a non-main agent and marks setup complete", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");
    await writeWorkspaceFile({
      dir: tempDir,
      name: DEFAULT_BOOTSTRAP_FILENAME,
      content: "# BOOTSTRAP.md: Welcome to Arc\n\n_A new operator just arrived._\n",
    });
    await writeWorkspaceState(tempDir, {
      version: 1,
      bootstrapSeededAt: "2026-12-20T00:00:00.000Z",
    });

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "bay" });

    await expectCompletedWithoutBootstrap(tempDir);

    // A later turn leaves the workspace clean without re-seeding BOOTSTRAP.md.
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "bay" });
    await expectCompletedWithoutBootstrap(tempDir);
  });

  it.runIf(process.platform !== "win32")(
    "does not unlink a symlinked BOOTSTRAP.md when cleaning a seeded non-main workspace",
    async () => {
      const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-workspace-symlink-"));
      try {
        const tempDir = path.join(rootDir, "workspace");
        const outsidePath = path.join(rootDir, "outside.md");
        await fs.mkdir(tempDir, { recursive: true });
        await fs.writeFile(outsidePath, "# outside\n", "utf-8");
        await fs.symlink(outsidePath, path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME));
        await writeWorkspaceState(tempDir, {
          version: 1,
          bootstrapSeededAt: "2026-12-20T00:00:00.000Z",
        });

        await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "bay" });

        expect((await fs.lstat(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME))).isSymbolicLink()).toBe(true);
        expect(await fs.readFile(outsidePath, "utf-8")).toBe("# outside\n");
      } finally {
        await fs.rm(rootDir, { recursive: true, force: true });
      }
    },
  );

  it("keeps a non-main agent's BOOTSTRAP.md untouched when workspace-state has no bootstrapSeededAt", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");
    const custom = "# Custom agent bootstrap\nKeep these instructions.\n";
    await writeWorkspaceFile({ dir: tempDir, name: DEFAULT_BOOTSTRAP_FILENAME, content: custom });

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "ada" });

    expect(await fs.readFile(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME), "utf-8")).toBe(custom);
    const state = await readWorkspaceState(tempDir);
    expect(state.setupCompletedAt).toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(state.bootstrapSeededAt).toBeUndefined();

    // A later turn leaves the custom file untouched too.
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "ada" });
    expect(await fs.readFile(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME), "utf-8")).toBe(custom);
  });

  it("recovers partial initialization for main when BOOTSTRAP.md landed before AGENTS.md and state", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");
    await writeWorkspaceFile({
      dir: tempDir,
      name: DEFAULT_BOOTSTRAP_FILENAME,
      content: "# BOOTSTRAP.md\n\nStale pre-seeded copy.\n",
    });

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "main" });

    await expect(fs.access(path.join(tempDir, DEFAULT_AGENTS_FILENAME))).resolves.toBeUndefined();
    await expect(fs.access(path.join(tempDir, DEFAULT_SENTRY_FILENAME))).resolves.toBeUndefined();
    await expectBootstrapSeeded(tempDir);
    expect((await readWorkspaceState(tempDir)).setupCompletedAt).toBeUndefined();
    expect(await fs.readFile(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME), "utf-8")).toContain("first-run-setup");
  });

  it("keeps first-run onboarding working when the main agent has another id or display name", async () => {
    const atlasDir = await makeTempWorkspace("player-one-workspace-atlas-");
    const atlasPartialDir = await makeTempWorkspace("player-one-workspace-atlas-partial-");
    const literalMainDir = await makeTempWorkspace("player-one-workspace-literal-main-");
    await writeWorkspaceFile({ dir: atlasPartialDir, name: DEFAULT_AGENTS_FILENAME, content: "existing" });

    await withTempConfig(
      {
        configRaw: JSON.stringify({
          agents: {
            list: [
              { id: "atlas", default: true, name: "Atlas", workspace: atlasDir },
              { id: "main", name: "Helper", workspace: literalMainDir },
            ],
          },
        }),
      },
      async () => {
        await ensureAgentWorkspace({ dir: atlasDir, ensureBootstrapFiles: true, agentId: "atlas" });
        await expectBootstrapSeeded(atlasDir);
        expect((await readWorkspaceState(atlasDir)).setupCompletedAt).toBeUndefined();

        await ensureAgentWorkspace({ dir: atlasPartialDir, ensureBootstrapFiles: true, agentId: "atlas" });
        await expectBootstrapSeeded(atlasPartialDir);
        expect((await readWorkspaceState(atlasPartialDir)).setupCompletedAt).toBeUndefined();

        await ensureAgentWorkspace({ dir: literalMainDir, ensureBootstrapFiles: true, agentId: "main" });
        await expectCompletedWithoutBootstrap(literalMainDir);
      },
    );

    const renamedMainDir = await makeTempWorkspace("player-one-workspace-renamed-main-");
    await withTempConfig(
      {
        configRaw: JSON.stringify({
          agents: {
            list: [{ id: "main", default: true, name: "Nova", identity: { name: "Nova" }, workspace: renamedMainDir }],
          },
        }),
      },
      async () => {
        await ensureAgentWorkspace({ dir: renamedMainDir, ensureBootstrapFiles: true, agentId: "main" });
        await expectBootstrapSeeded(renamedMainDir);
        expect((await readWorkspaceState(renamedMainDir)).setupCompletedAt).toBeUndefined();
      },
    );
  });

  it("skips BOOTSTRAP.md and state marks when a non-main agent shares main's folder", async () => {
    const ongoingDir = await makeTempWorkspace("player-one-workspace-shared-ongoing-");
    const ongoingBootstrap = "# BOOTSTRAP.md\n\nOngoing main onboarding.\n";
    await writeWorkspaceFile({
      dir: ongoingDir,
      name: DEFAULT_BOOTSTRAP_FILENAME,
      content: ongoingBootstrap,
    });
    await writeWorkspaceState(ongoingDir, {
      version: 1,
      bootstrapSeededAt: "2026-12-28T00:00:00.000Z",
    });

    await withTempConfig(
      {
        configRaw: JSON.stringify({
          agents: {
            list: [
              { id: "main", default: true, workspace: ongoingDir },
              { id: "voice", workspace: ongoingDir },
            ],
          },
        }),
      },
      async () => {
        const result = await ensureAgentWorkspace({
          dir: ongoingDir,
          ensureBootstrapFiles: true,
          agentId: "voice",
        });

        expect(result.agentsPath).toBeDefined();
        await expect(fs.access(path.join(ongoingDir, DEFAULT_AGENTS_FILENAME))).resolves.toBeUndefined();
        expect(await fs.readFile(path.join(ongoingDir, DEFAULT_BOOTSTRAP_FILENAME), "utf-8")).toBe(ongoingBootstrap);
        await expectBootstrapSeeded(ongoingDir);
        expect((await readWorkspaceState(ongoingDir)).setupCompletedAt).toBeUndefined();
      },
    );

    const freshSharedDir = await makeTempWorkspace("player-one-workspace-shared-fresh-");
    await withTempConfig(
      {
        configRaw: JSON.stringify({
          agents: {
            list: [
              { id: "main", default: true, workspace: freshSharedDir },
              { id: "voice", workspace: freshSharedDir },
            ],
          },
        }),
      },
      async () => {
        await ensureAgentWorkspace({ dir: freshSharedDir, ensureBootstrapFiles: true, agentId: "voice" });
        await expect(fs.access(path.join(freshSharedDir, DEFAULT_AGENTS_FILENAME))).resolves.toBeUndefined();
        await expect(fs.access(path.join(freshSharedDir, DEFAULT_BOOTSTRAP_FILENAME))).rejects.toMatchObject({
          code: "ENOENT",
        });
        await expect(fs.access(path.join(freshSharedDir, ...WORKSPACE_STATE_PATH_SEGMENTS))).rejects.toMatchObject({
          code: "ENOENT",
        });
        await expect(fs.access(path.join(freshSharedDir, ".git"))).rejects.toMatchObject({ code: "ENOENT" });

        await ensureAgentWorkspace({ dir: freshSharedDir, ensureBootstrapFiles: true, agentId: "main" });
        await expectBootstrapSeeded(freshSharedDir);
        expect((await readWorkspaceState(freshSharedDir)).setupCompletedAt).toBeUndefined();
      },
    );
  });

  it("still seeds AGENTS.md and SENTRY.md while skipping BOOTSTRAP.md handling when config or an agent file cannot be read", async () => {
    const seededDir = await makeTempWorkspace("player-one-workspace-unreadable-seeded-");
    const emptyMainDir = await makeTempWorkspace("player-one-workspace-unreadable-main-");
    const newAgentDir = await makeTempWorkspace("player-one-workspace-unreadable-new-agent-");
    const originalBootstrap = "# BOOTSTRAP.md\n\nExisting seeded file.\n";
    await writeWorkspaceFile({ dir: seededDir, name: DEFAULT_BOOTSTRAP_FILENAME, content: originalBootstrap });
    await writeWorkspaceState(seededDir, {
      version: 1,
      bootstrapSeededAt: "2026-12-20T00:00:00.000Z",
    });

    await withTempConfig({ configRaw: "{ invalid json5" }, async () => {
      const seededResult = await ensureAgentWorkspace({
        dir: seededDir,
        ensureBootstrapFiles: true,
        agentId: "bay",
      });
      expect(seededResult.agentsPath).toBeDefined();
      await expect(fs.access(path.join(seededDir, DEFAULT_AGENTS_FILENAME))).resolves.toBeUndefined();
      await expect(fs.access(path.join(seededDir, DEFAULT_SENTRY_FILENAME))).resolves.toBeUndefined();
      expect(await fs.readFile(path.join(seededDir, DEFAULT_BOOTSTRAP_FILENAME), "utf-8")).toBe(originalBootstrap);
      expect((await readWorkspaceState(seededDir)).setupCompletedAt).toBeUndefined();

      const emptyResult = await ensureAgentWorkspace({
        dir: emptyMainDir,
        ensureBootstrapFiles: true,
        agentId: "main",
      });
      expect(emptyResult.agentsPath).toBeDefined();
      await expect(fs.access(path.join(emptyMainDir, DEFAULT_AGENTS_FILENAME))).resolves.toBeUndefined();
      await expect(fs.access(path.join(emptyMainDir, DEFAULT_SENTRY_FILENAME))).resolves.toBeUndefined();
      await expect(fs.access(path.join(emptyMainDir, DEFAULT_BOOTSTRAP_FILENAME))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(fs.access(path.join(emptyMainDir, ...WORKSPACE_STATE_PATH_SEGMENTS))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    // Once config is readable again, main still recovers and gets BOOTSTRAP.md.
    await ensureAgentWorkspace({ dir: emptyMainDir, ensureBootstrapFiles: true, agentId: "main" });
    await expectBootstrapSeeded(emptyMainDir);
    expect((await readWorkspaceState(emptyMainDir)).setupCompletedAt).toBeUndefined();

    // A damaged file for one agent must not keep a new agent from getting AGENTS.md and SENTRY.md.
    await withTempConfig(
      {
        configRaw: JSON.stringify({ agents: { defaults: {} } }),
        agentFilesMode: "only",
        agentFiles: { atlas: "{ broken agent json" },
      },
      async () => {
        const newAgentResult = await ensureAgentWorkspace({
          dir: newAgentDir,
          ensureBootstrapFiles: true,
          agentId: "writer",
        });
        expect(newAgentResult.agentsPath).toBeDefined();
        await expect(fs.access(path.join(newAgentDir, DEFAULT_AGENTS_FILENAME))).resolves.toBeUndefined();
        await expect(fs.access(path.join(newAgentDir, DEFAULT_SENTRY_FILENAME))).resolves.toBeUndefined();
        await expect(fs.access(path.join(newAgentDir, DEFAULT_BOOTSTRAP_FILENAME))).rejects.toMatchObject({
          code: "ENOENT",
        });
        await expect(fs.access(path.join(newAgentDir, ...WORKSPACE_STATE_PATH_SEGMENTS))).rejects.toMatchObject({
          code: "ENOENT",
        });

        const seededResult = await ensureAgentWorkspace({
          dir: seededDir,
          ensureBootstrapFiles: true,
          agentId: "bay",
        });
        expect(seededResult.agentsPath).toBeDefined();
        expect(await fs.readFile(path.join(seededDir, DEFAULT_BOOTSTRAP_FILENAME), "utf-8")).toBe(originalBootstrap);
        expect((await readWorkspaceState(seededDir)).setupCompletedAt).toBeUndefined();
      },
    );
  });

  it("recovers partial initialization by creating BOOTSTRAP.md when marker is missing", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");
    await writeWorkspaceFile({ dir: tempDir, name: DEFAULT_AGENTS_FILENAME, content: "existing" });

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "main" });

    await expectBootstrapSeeded(tempDir);
  });

  it("does not recreate BOOTSTRAP.md after completion, even when a core file is recreated", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "main" });
    await writeWorkspaceFile({ dir: tempDir, name: DEFAULT_USER_FILENAME, content: "custom" });
    await fs.unlink(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME));
    await fs.unlink(path.join(tempDir, DEFAULT_AGENTS_FILENAME));

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "main" });

    await expect(fs.access(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(fs.access(path.join(tempDir, DEFAULT_AGENTS_FILENAME))).resolves.toBeUndefined();
    const state = await readWorkspaceState(tempDir);
    expect(state.setupCompletedAt).toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  // A workspace seeded by an older build and never finished follows whatever
  // playbook it was given. Before 0.3.257 that playbook wrote the operator's
  // facts to USER.md, which nothing reads, so a person who came back to finish
  // setting up got an empty contact card and no language.
  it("replaces a stale BOOTSTRAP.md with this build's while onboarding is unfinished", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "main" });
    const current = await fs.readFile(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME), "utf-8");
    expect(current).not.toContain("USER.md");
    expect(current).toContain("first-run-setup");

    const stale = "# BOOTSTRAP.md\n\nSave their name and preferences to `USER.md`, then call onboarding_complete.\n";
    await writeWorkspaceFile({ dir: tempDir, name: DEFAULT_BOOTSTRAP_FILENAME, content: stale });
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "main" });

    expect(await fs.readFile(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME), "utf-8")).toBe(current);
    await expect(fs.access(path.join(tempDir, DEFAULT_USER_FILENAME))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readWorkspaceState(tempDir)).setupCompletedAt).toBeUndefined();
  });

  it("leaves a BOOTSTRAP.md alone once setup is recorded as complete", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");
    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "main" });
    const statePath = path.join(tempDir, ...WORKSPACE_STATE_PATH_SEGMENTS);
    await fs.writeFile(
      statePath,
      JSON.stringify({
        version: 1,
        bootstrapSeededAt: "2026-01-01T00:00:00Z",
        setupCompletedAt: "2026-01-02T00:00:00Z",
      }),
    );
    await writeWorkspaceFile({ dir: tempDir, name: DEFAULT_BOOTSTRAP_FILENAME, content: "# kept\n" });

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "main" });

    expect(await fs.readFile(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME), "utf-8")).toBe("# kept\n");
  });

  it("does not re-seed BOOTSTRAP.md for legacy completed workspaces without state marker", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");
    await writeWorkspaceFile({ dir: tempDir, name: DEFAULT_USER_FILENAME, content: "custom" });

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "main" });

    await expect(fs.access(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const state = await readWorkspaceState(tempDir);
    expect(state.bootstrapSeededAt).toBeUndefined();
    expect(state.setupCompletedAt).toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it("treats memory-backed workspaces as existing even when template files are missing", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");
    await fs.mkdir(path.join(tempDir, "memory"), { recursive: true });
    await fs.writeFile(path.join(tempDir, "memory", "2026-02-25.md"), "# Daily log\nSome notes");
    await fs.writeFile(path.join(tempDir, "MEMORY.md"), "# Long-term memory\nImportant stuff");

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "main" });

    await expect(fs.access(path.join(tempDir, DEFAULT_USER_FILENAME))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(path.join(tempDir, DEFAULT_BOOTSTRAP_FILENAME))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const state = await readWorkspaceState(tempDir);
    expect(state.setupCompletedAt).toMatch(/\d{4}-\d{2}-\d{2}T/);
    const memoryContent = await fs.readFile(path.join(tempDir, "MEMORY.md"), "utf-8");
    expect(memoryContent).toBe("# Long-term memory\nImportant stuff");
  });

  it("treats git-backed workspaces as existing even when template files are missing", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");
    await fs.mkdir(path.join(tempDir, ".git"), { recursive: true });
    await fs.writeFile(path.join(tempDir, ".git", "HEAD"), "ref: refs/heads/main\n");

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "main" });

    await expectCompletedWithoutBootstrap(tempDir);
  });

  it("migrates legacy onboardingCompletedAt markers to setupCompletedAt", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");
    await fs.mkdir(path.join(tempDir, ".1p"), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, ...WORKSPACE_STATE_PATH_SEGMENTS),
      JSON.stringify({
        version: 1,
        onboardingCompletedAt: "2026-03-15T02:30:00.000Z",
      }),
    );

    await ensureAgentWorkspace({ dir: tempDir, ensureBootstrapFiles: true, agentId: "main" });

    const state = await readWorkspaceState(tempDir);
    expect(state.setupCompletedAt).toBe("2026-03-15T02:30:00.000Z");
    const persisted = await fs.readFile(path.join(tempDir, ...WORKSPACE_STATE_PATH_SEGMENTS), "utf-8");
    expect(persisted).toContain('"setupCompletedAt": "2026-03-15T02:30:00.000Z"');
  });
});

describe("loadWorkspaceBootstrapFiles", () => {
  const getMemoryEntries = (files: Awaited<ReturnType<typeof loadWorkspaceBootstrapFiles>>) =>
    files.filter((file) => [DEFAULT_MEMORY_FILENAME, DEFAULT_MEMORY_ALT_FILENAME].includes(file.name));

  const expectSingleMemoryEntry = (files: Awaited<ReturnType<typeof loadWorkspaceBootstrapFiles>>, content: string) => {
    const memoryEntries = getMemoryEntries(files);
    expect(memoryEntries).toHaveLength(1);
    expect(memoryEntries[0]?.missing).toBe(false);
    expect(memoryEntries[0]?.content).toBe(content);
  };

  it("includes MEMORY.md when present", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");
    await writeWorkspaceFile({ dir: tempDir, name: "MEMORY.md", content: "memory" });

    const files = await loadWorkspaceBootstrapFiles(tempDir);
    expectSingleMemoryEntry(files, "memory");
  });

  it("includes memory.md when MEMORY.md is absent", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");
    await writeWorkspaceFile({ dir: tempDir, name: "memory.md", content: "alt" });

    const files = await loadWorkspaceBootstrapFiles(tempDir);
    expectSingleMemoryEntry(files, "alt");
  });

  it("never loads a USER.md left in the workspace, and never seeds one", async () => {
    // What an agent knows about the operator is on the operator's contact card
    // (operator ruling, 2026-09-23); a USER.md from before stays on disk as it
    // was and reaches no prompt.
    const fresh = await makeTempWorkspace("player-one-workspace-");
    await ensureAgentWorkspace({ dir: fresh, ensureBootstrapFiles: true, agentId: "ada" });
    await expect(fs.access(path.join(fresh, DEFAULT_USER_FILENAME))).rejects.toMatchObject({ code: "ENOENT" });

    const old = await makeTempWorkspace("player-one-workspace-");
    await writeWorkspaceFile({ dir: old, name: DEFAULT_USER_FILENAME, content: "# About the operator" });
    const files = await loadWorkspaceBootstrapFiles(old);
    expect(files.map((file) => file.name)).not.toContain(DEFAULT_USER_FILENAME);
    await expect(fs.readFile(path.join(old, DEFAULT_USER_FILENAME), "utf-8")).resolves.toBe("# About the operator");
  });

  it("omits memory entries when no memory files exist", async () => {
    const tempDir = await makeTempWorkspace("player-one-workspace-");

    const files = await loadWorkspaceBootstrapFiles(tempDir);
    expect(getMemoryEntries(files)).toHaveLength(0);
  });

  it("treats hardlinked bootstrap aliases as missing", async () => {
    if (process.platform === "win32") {
      return;
    }
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-workspace-hardlink-"));
    try {
      const workspaceDir = path.join(rootDir, "workspace");
      const outsideDir = path.join(rootDir, "outside");
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });
      const outsideFile = path.join(outsideDir, DEFAULT_AGENTS_FILENAME);
      const linkPath = path.join(workspaceDir, DEFAULT_AGENTS_FILENAME);
      await fs.writeFile(outsideFile, "outside", "utf-8");
      try {
        await fs.link(outsideFile, linkPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EXDEV") {
          return;
        }
        throw err;
      }

      const files = await loadWorkspaceBootstrapFiles(workspaceDir);
      const agents = files.find((file) => file.name === DEFAULT_AGENTS_FILENAME);
      expect(agents?.missing).toBe(true);
      expect(agents?.content).toBeUndefined();
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });
});

describe("filterBootstrapFilesForSession", () => {
  const mockFiles: WorkspaceBootstrapFile[] = [
    { name: "AGENTS.md", path: "/w/AGENTS.md", content: "", missing: false },
    { name: "ROLE.md", path: "/w/ROLE.md", content: "", missing: false },
    { name: "USER.md", path: "/w/USER.md", content: "", missing: false },
    { name: "HEARTBEAT.md", path: "/w/HEARTBEAT.md", content: "", missing: false },
    { name: "BOOTSTRAP.md", path: "/w/BOOTSTRAP.md", content: "", missing: false },
    { name: "MEMORY.md", path: "/w/MEMORY.md", content: "", missing: false },
  ];

  it("returns all files for main session (no sessionKey)", () => {
    const result = filterBootstrapFilesForSession(mockFiles);
    expect(result).toHaveLength(mockFiles.length);
  });

  it("returns all files for normal (non-subagent, non-cron) session key", () => {
    const result = filterBootstrapFilesForSession(mockFiles, "agent:default:chat:main");
    expect(result).toHaveLength(mockFiles.length);
  });

  it("filters to allowlist for subagent sessions", () => {
    const result = filterBootstrapFilesForSession(mockFiles, "agent:default:subagent:task-1");
    expectSubagentAllowedBootstrapNames(result);
  });

  it("filters to allowlist for cron sessions", () => {
    const result = filterBootstrapFilesForSession(mockFiles, "agent:default:cron:daily-check");
    expectSubagentAllowedBootstrapNames(result);
  });
});
