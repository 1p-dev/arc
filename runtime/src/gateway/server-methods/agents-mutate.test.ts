import path from "node:path";
import { describe, expect, it, vi, beforeEach } from "vitest";

/* ------------------------------------------------------------------ */
/* Mocks                                                              */
/* ------------------------------------------------------------------ */

const mocks = vi.hoisted(() => ({
  loadConfigReturn: {} as Record<string, unknown>,
  listAgentEntries: vi.fn(() => [] as Array<{ agentId: string }>),
  findAgentEntryIndex: vi.fn(() => -1),
  applyAgentConfig: vi.fn((_cfg: unknown, _opts: unknown) => ({})),
  pruneAgentConfig: vi.fn(() => ({ config: {}, removedBindings: 0 })),
  writeConfigFile: vi.fn(async () => {}),
  clearAgentDeletionTombstone: vi.fn(),
  deleteAgentEntryFile: vi.fn(),
  ensureAgentWorkspace: vi.fn(async () => {}),
  isWorkspaceSetupCompleted: vi.fn(async () => false),
  resolveAgentDir: vi.fn(() => "/agents/test-agent"),
  resolveAgentWorkspaceDir: vi.fn(() => "/workspace/test-agent"),
  resolveSessionTranscriptsDirForAgent: vi.fn(() => "/transcripts/test-agent"),
  listAgentsForGateway: vi.fn(() => ({
    defaultId: "main",
    mainKey: "agent:main:main",
    scope: "global",
    agents: [],
  })),
  trashAgentData: vi.fn(
    async (): Promise<{ trashBase: string; moved: string[]; failed: Array<{ path: string; error: string }> }> => ({
      trashBase: "/state/.trash",
      moved: [],
      failed: [],
    }),
  ),
  fsAccess: vi.fn(async () => {}),
  fsMkdir: vi.fn(async () => undefined),
  fsRm: vi.fn(async (..._args: unknown[]) => undefined),
  fsRmdir: vi.fn(async (..._args: unknown[]) => undefined),
  fsAppendFile: vi.fn(async () => {}),
  fsReadFile: vi.fn(async () => ""),
  fsStat: vi.fn(async (..._args: unknown[]) => null as import("node:fs").Stats | null),
  fsLstat: vi.fn(async (..._args: unknown[]) => null as import("node:fs").Stats | null),
  fsRealpath: vi.fn(async (p: string) => p),
  fsReadlink: vi.fn(async () => ""),
  fsOpen: vi.fn(async () => ({}) as unknown),
  writeFileWithinRoot: vi.fn(async () => {}),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => mocks.loadConfigReturn,
  writeConfigFile: mocks.writeConfigFile,
}));

// The handlers write through `mutateConfigFile`. Here the fresh config is the
// `loadConfig` fixture and the write is the `writeConfigFile` mock, one attempt,
// so a rejection of the mock is a conflict `mutateConfigFile` could not absorb.
// Its own re-reads and same-key refusals are `mutate.test.ts`'s subject.
vi.mock("../../config/mutate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/mutate.js")>();
  return {
    ...actual,
    mutateConfigFile: async (mutator: (config: Record<string, unknown>) => unknown, opts?: unknown) => {
      const fresh = structuredClone(mocks.loadConfigReturn);
      const result = await mutator(fresh);
      if (result === actual.SKIP_WRITE) {
        return result;
      }
      await (mocks.writeConfigFile as unknown as (config: unknown, options: unknown) => Promise<void>)(fresh, opts);
      return result;
    },
  };
});

vi.mock("../../config/agent-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/agent-files.js")>()),
  clearAgentDeletionTombstone: mocks.clearAgentDeletionTombstone,
  deleteAgentEntryFile: mocks.deleteAgentEntryFile,
}));

vi.mock("../../commands/agents.config.js", () => ({
  applyAgentConfig: mocks.applyAgentConfig,
  findAgentEntryIndex: mocks.findAgentEntryIndex,
  listAgentEntries: mocks.listAgentEntries,
  pruneAgentConfig: mocks.pruneAgentConfig,
}));

vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  listAgentIds: () => ["main"],
  resolveAgentDir: mocks.resolveAgentDir,
  resolveAgentWorkspaceDir: mocks.resolveAgentWorkspaceDir,
}));

vi.mock("../../agents/workspace.js", async () => {
  const actual = await vi.importActual<typeof import("../../agents/workspace.js")>("../../agents/workspace.js");
  return {
    ...actual,
    ensureAgentWorkspace: mocks.ensureAgentWorkspace,
    isWorkspaceSetupCompleted: mocks.isWorkspaceSetupCompleted,
  };
});

vi.mock("../../config/sessions/paths.js", () => ({
  resolveSessionTranscriptsDirForAgent: mocks.resolveSessionTranscriptsDirForAgent,
}));

vi.mock("../../agents/registry/trash-agent-data.js", () => ({
  trashAgentData: mocks.trashAgentData,
}));

// Spread the original: a closed factory here breaks the moment anything newly
// reachable from this module imports another `utils.js` export (#439 added a
// config read that reaches `resolveConfigDir`).
vi.mock("../../utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils.js")>()),
  resolveUserPath: (p: string) => `/resolved${p.startsWith("/") ? "" : "/"}${p}`,
}));

vi.mock("../session-utils.js", () => ({
  listAgentsForGateway: mocks.listAgentsForGateway,
}));

vi.mock("../../infra/fs-safe.js", async () => {
  const actual = await vi.importActual<typeof import("../../infra/fs-safe.js")>("../../infra/fs-safe.js");
  return {
    ...actual,
    writeFileWithinRoot: mocks.writeFileWithinRoot,
  };
});

// Mock node:fs/promises – agents.ts uses `import fs from "node:fs/promises"`
// which resolves to the module namespace default, so we spread actual and
// override the methods we need, plus set `default` explicitly.
vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const patched = {
    ...actual,
    access: mocks.fsAccess,
    mkdir: mocks.fsMkdir,
    rm: mocks.fsRm,
    rmdir: mocks.fsRmdir,
    appendFile: mocks.fsAppendFile,
    readFile: mocks.fsReadFile,
    stat: mocks.fsStat,
    lstat: mocks.fsLstat,
    realpath: mocks.fsRealpath,
    readlink: mocks.fsReadlink,
    open: mocks.fsOpen,
  };
  return { ...patched, default: patched };
});

/* ------------------------------------------------------------------ */
/* Import after mocks are set up                                      */
/* ------------------------------------------------------------------ */

const { ConfigWriteConflictError } = await import("../../config/config.js");
const { __testing: agentsTesting, agentsHandlers } = await import("./agents.js");
const { readAgentCardName } = await import("../../flowdown/runtime/agent-card-names.js");
const { useAgentCardStoreForTests } = await import("../../../test/helpers/agent-cards.js");

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

beforeEach(() => {
  agentsTesting.resetDepsForTests();
});

function makeCall(method: keyof typeof agentsHandlers, params: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = agentsHandlers[method];
  const promise = handler({
    params,
    respond,
    context: {} as never,
    req: { type: "req" as const, id: "1", method },
    client: null,
    isWebchatConnect: () => false,
  });
  return { respond, promise };
}

function createEnoentError() {
  const err = new Error("ENOENT") as NodeJS.ErrnoException;
  err.code = "ENOENT";
  return err;
}

function createErrnoError(code: string) {
  const err = new Error(code) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function makeFileStat(params?: {
  size?: number;
  mtimeMs?: number;
  dev?: number;
  ino?: number;
  nlink?: number;
}): import("node:fs").Stats {
  return {
    isFile: () => true,
    isSymbolicLink: () => false,
    size: params?.size ?? 10,
    mtimeMs: params?.mtimeMs ?? 1234,
    dev: params?.dev ?? 1,
    ino: params?.ino ?? 1,
    nlink: params?.nlink ?? 1,
  } as unknown as import("node:fs").Stats;
}

function mockWorkspaceStateRead(params: { setupCompletedAt?: string; errorCode?: string; rawContent?: string }) {
  agentsTesting.setDepsForTests({
    isWorkspaceSetupCompleted: async () => {
      if (params.errorCode) {
        throw createErrnoError(params.errorCode);
      }
      if (typeof params.rawContent === "string") {
        throw new SyntaxError("Expected property name or '}' in JSON");
      }
      return typeof params.setupCompletedAt === "string" && params.setupCompletedAt.trim().length > 0;
    },
  });
  mocks.isWorkspaceSetupCompleted.mockImplementation(async () => {
    if (params.errorCode) {
      throw createErrnoError(params.errorCode);
    }
    if (typeof params.rawContent === "string") {
      throw new SyntaxError("Expected property name or '}' in JSON");
    }
    return typeof params.setupCompletedAt === "string" && params.setupCompletedAt.trim().length > 0;
  });
}

async function listAgentFileNames(agentId = "main") {
  const { respond, promise } = makeCall("agents.files.list", { agentId });
  await promise;

  const [, result] = respond.mock.calls[0] ?? [];
  const files = (result as { files: Array<{ name: string }> }).files;
  return files.map((file) => file.name);
}

function expectNotFoundResponseAndNoWrite(respond: ReturnType<typeof vi.fn>) {
  expect(respond).toHaveBeenCalledWith(
    false,
    undefined,
    expect.objectContaining({ message: expect.stringContaining("not found") }),
  );
  expect(mocks.writeConfigFile).not.toHaveBeenCalled();
}

async function expectUnsafeWorkspaceFile(method: "agents.files.get" | "agents.files.set") {
  const params =
    method === "agents.files.set"
      ? { agentId: "main", name: "AGENTS.md", content: "x" }
      : { agentId: "main", name: "AGENTS.md" };
  const { respond, promise } = makeCall(method, params);
  await promise;
  expect(respond).toHaveBeenCalledWith(
    false,
    undefined,
    expect.objectContaining({ message: expect.stringContaining("unsafe workspace file") }),
  );
}

beforeEach(() => {
  mocks.fsReadFile.mockImplementation(async () => {
    throw createEnoentError();
  });
  mocks.fsStat.mockImplementation(async () => {
    throw createEnoentError();
  });
  mocks.fsLstat.mockImplementation(async () => {
    throw createEnoentError();
  });
  mocks.fsRealpath.mockImplementation(async (p: string) => p);
  mocks.fsOpen.mockImplementation(
    async () =>
      ({
        stat: async () => makeFileStat(),
        readFile: async () => Buffer.from(""),
        truncate: async () => {},
        writeFile: async () => {},
        close: async () => {},
      }) as unknown,
  );
});

/* ------------------------------------------------------------------ */
/* Tests                                                              */
/* ------------------------------------------------------------------ */

describe("agents.create", () => {
  useAgentCardStoreForTests();

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadConfigReturn = {};
    mocks.findAgentEntryIndex.mockReturnValue(-1);
    mocks.applyAgentConfig.mockImplementation((_cfg, _opts) => ({}));
  });

  it("creates a new agent successfully", async () => {
    const { respond, promise } = makeCall("agents.create", {
      name: "Test Agent",
      workspace: "/home/user/agents/test",
    });
    await promise;

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        ok: true,
        agentId: "test-agent",
        name: "Test Agent",
      }),
      undefined,
    );
    expect(mocks.ensureAgentWorkspace).toHaveBeenCalled();
    expect(mocks.writeConfigFile).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ agentFileReviveIds: ["test-agent"] }),
    );
    expect(mocks.clearAgentDeletionTombstone).not.toHaveBeenCalled();
  });

  it("keeps a tombstoned id untouched when the create commit conflicts", async () => {
    mocks.writeConfigFile.mockRejectedValue(new ConfigWriteConflictError());

    const { respond, promise } = makeCall("agents.create", {
      name: "Test Agent",
      workspace: "/home/user/agents/test",
    });
    await Promise.resolve(promise).catch(() => undefined);

    expect(mocks.writeConfigFile).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ agentFileReviveIds: ["test-agent"] }),
    );
    expect(mocks.clearAgentDeletionTombstone).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "UNAVAILABLE",
        message: expect.stringMatching(/nothing was changed/iu),
      }),
    );
  });

  // #572 gave the create a re-derive of its own, and 0.3.222 a bounded loop.
  // Both now live in `mutateConfigFile`, for every writer; a handler that also
  // looped would multiply its attempts, so a conflict that reaches it is the
  // answer.
  it("leaves the re-reading to mutateConfigFile: a conflict that reaches the handler is answered", async () => {
    mocks.writeConfigFile.mockReset();
    mocks.writeConfigFile.mockResolvedValue(undefined);
    mocks.writeConfigFile.mockRejectedValueOnce(new ConfigWriteConflictError());

    const { respond, promise } = makeCall("agents.create", {
      name: "Test Agent",
      workspace: "/home/user/agents/test",
    });
    await promise;

    expect(mocks.writeConfigFile).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ code: "UNAVAILABLE" }));
  });

  it("says what actually happened when the retry also loses", async () => {
    mocks.writeConfigFile.mockReset();
    mocks.writeConfigFile.mockResolvedValue(undefined);
    mocks.writeConfigFile.mockRejectedValue(new ConfigWriteConflictError());

    const { respond, promise } = makeCall("agents.create", {
      name: "Test Agent",
      workspace: "/home/user/agents/test",
    });
    await Promise.resolve(promise).catch(() => undefined);

    expect(mocks.writeConfigFile).toHaveBeenCalledTimes(1);
    const message = String(respond.mock.calls.at(-1)?.[2]?.message ?? "");
    // The old wording asked the caller to reload and retry, which does nothing
    // for a caller whose baseline is already fresh: it is not stale, it is
    // overtaken. And it never said the part that matters most.
    expect(message).toMatch(/nothing was changed/iu);
    expect(message).not.toMatch(/reload the agent list/iu);
  });

  it("leaves the filesystem as it found it when the create is refused", async () => {
    mocks.writeConfigFile.mockReset();
    mocks.writeConfigFile.mockResolvedValue(undefined);
    // The bite: assert the FILESYSTEM, not merely that the call returned an
    // error. Both directories are absent by default in this harness.
    mocks.writeConfigFile.mockRejectedValue(new ConfigWriteConflictError());

    const { promise } = makeCall("agents.create", {
      name: "Test Agent",
      workspace: "/home/user/agents/test",
    });
    await Promise.resolve(promise).catch(() => undefined);

    const removed = mocks.fsRm.mock.calls.map((call) => String(call[0]));
    expect(removed).toContain("/transcripts/test-agent");
    expect(removed).toContain("/resolved/home/user/agents/test");
  });

  it("does not remove a workspace directory that already existed", async () => {
    mocks.writeConfigFile.mockReset();
    mocks.writeConfigFile.mockResolvedValue(undefined);
    // The way this fix could do real damage, and nothing else would catch it:
    // `workspace` may point at a folder the operator already had.
    mocks.fsStat.mockImplementation(async (...args: unknown[]) => {
      const target = typeof args[0] === "string" ? args[0] : "";
      if (target === "/resolved/home/user/agents/test") {
        return {} as import("node:fs").Stats;
      }
      throw createEnoentError();
    });
    mocks.writeConfigFile.mockRejectedValue(new ConfigWriteConflictError());

    const { promise } = makeCall("agents.create", {
      name: "Test Agent",
      workspace: "/home/user/agents/test",
    });
    await Promise.resolve(promise).catch(() => undefined);

    const removed = mocks.fsRm.mock.calls.map((call) => String(call[0]));
    expect(removed).toContain("/transcripts/test-agent");
    expect(removed).not.toContain("/resolved/home/user/agents/test");
  });

  it("ensures workspace is set up before writing config", async () => {
    const callOrder: string[] = [];
    mocks.ensureAgentWorkspace.mockImplementation(async () => {
      callOrder.push("ensureAgentWorkspace");
    });
    mocks.writeConfigFile.mockImplementation(async () => {
      callOrder.push("writeConfigFile");
    });

    const { promise } = makeCall("agents.create", {
      name: "Order Test",
      workspace: "/tmp/ws",
    });
    await promise;

    expect(callOrder.indexOf("ensureAgentWorkspace")).toBeLessThan(callOrder.indexOf("writeConfigFile"));
  });

  it("rejects creating an agent with reserved 'main' id", async () => {
    const { respond, promise } = makeCall("agents.create", {
      name: "main",
      workspace: "/tmp/ws",
    });
    await promise;

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("reserved") }),
    );
  });

  it("rejects recreating the reserved Engram agent", async () => {
    const { respond, promise } = makeCall("agents.create", {
      name: "Engram",
      workspace: "/tmp/replacement-engram",
    });
    await promise;

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("reserved") }),
    );
    expect(mocks.ensureAgentWorkspace).not.toHaveBeenCalled();
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  });

  it("rejects creating a duplicate agent", async () => {
    mocks.findAgentEntryIndex.mockReturnValue(0);

    const { respond, promise } = makeCall("agents.create", {
      name: "Existing",
      workspace: "/tmp/ws",
    });
    await promise;

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("already exists") }),
    );
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  });

  it("rejects invalid params (missing name)", async () => {
    const { respond, promise } = makeCall("agents.create", {
      workspace: "/tmp/ws",
    });
    await promise;

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("invalid") }),
    );
  });

  // An agent's name, emoji and picture live on its contact card (36c23b5cd3,
  // 51eb4ddf58); the registration carries none of them.
  it("puts the name on the agent's contact card, not on its registration", async () => {
    const { promise } = makeCall("agents.create", {
      name: "Plain Agent",
      workspace: "/tmp/ws",
    });
    await promise;

    expect(readAgentCardName("plain-agent")?.name).toBe("Plain Agent");
    for (const [, opts] of mocks.applyAgentConfig.mock.calls) {
      expect(opts).not.toHaveProperty("name");
      expect(opts).not.toHaveProperty("emoji");
    }
    // IDENTITY.md is no longer written.
    expect(mocks.fsAppendFile).not.toHaveBeenCalled();
  });

  it("puts the emoji on the card beside the name", async () => {
    const { promise } = makeCall("agents.create", {
      name: "Fancy Agent",
      workspace: "/tmp/ws",
      emoji: "🤖",
    });
    await promise;

    expect(readAgentCardName("fancy-agent")).toMatchObject({ name: "Fancy Agent", emoji: "🤖" });
    for (const [, opts] of mocks.applyAgentConfig.mock.calls) {
      expect(opts).not.toHaveProperty("emoji");
      expect(opts).not.toHaveProperty("avatar");
    }
  });

  it("refuses a picture given as a web address before it makes anything", async () => {
    const { respond, promise } = makeCall("agents.create", {
      name: "Fancy Agent",
      workspace: "/tmp/ws",
      avatar: "https://example.com/avatar.png",
    });
    await promise;

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("not a web address") }),
    );
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
    expect(readAgentCardName("fancy-agent")).toBeUndefined();
  });
});

describe("agents.update", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadConfigReturn = {};
    mocks.findAgentEntryIndex.mockReturnValue(0);
    mocks.applyAgentConfig.mockImplementation((_cfg, _opts) => ({}));
  });

  it("updates an existing agent successfully", async () => {
    const { respond, promise } = makeCall("agents.update", {
      agentId: "test-agent",
      name: "Updated Name",
    });
    await promise;

    expect(respond).toHaveBeenCalledWith(true, { ok: true, agentId: "test-agent" }, undefined);
    expect(mocks.writeConfigFile).toHaveBeenCalled();
  });

  it("rejects updating a nonexistent agent", async () => {
    mocks.findAgentEntryIndex.mockReturnValue(-1);

    const { respond, promise } = makeCall("agents.update", {
      agentId: "nonexistent",
    });
    await promise;

    expectNotFoundResponseAndNoWrite(respond);
  });

  it("ensures workspace when workspace changes", async () => {
    const { promise } = makeCall("agents.update", {
      agentId: "test-agent",
      workspace: "/new/workspace",
    });
    await promise;

    expect(mocks.ensureAgentWorkspace).toHaveBeenCalled();
  });

  it("does not ensure workspace when workspace is unchanged", async () => {
    const { promise } = makeCall("agents.update", {
      agentId: "test-agent",
      name: "Just a rename",
    });
    await promise;

    expect(mocks.ensureAgentWorkspace).not.toHaveBeenCalled();
  });

  it("rejects identity and workspace changes for the reserved Engram agent", async () => {
    const { respond, promise } = makeCall("agents.update", {
      agentId: "engram",
      workspace: "/moved/engram",
    });
    await promise;

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("reserved system agent") }),
    );
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
    expect(mocks.ensureAgentWorkspace).not.toHaveBeenCalled();
  });

  it("rejects the legacy model pin for Engram so Model Routing remains authoritative", async () => {
    const { respond, promise } = makeCall("agents.update", {
      agentId: "engram",
      model: "provider/legacy-pin",
    });
    await promise;

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("Model Router") }),
    );
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  });
});

describe("agents.delete", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadConfigReturn = {};
    mocks.findAgentEntryIndex.mockReturnValue(0);
    mocks.pruneAgentConfig.mockReturnValue({ config: {}, removedBindings: 2 });
  });

  it("deletes an existing agent and trashes files by default", async () => {
    const { respond, promise } = makeCall("agents.delete", {
      agentId: "test-agent",
    });
    await promise;

    // The answer carries what the trash took and what it could not, so a clean
    // `ok` can no longer stand over a workspace still in place (0.3.245
    // shakedown, abnormality 11).
    expect(respond).toHaveBeenCalledWith(
      true,
      {
        ok: true,
        agentId: "test-agent",
        removedBindings: 2,
        trashed: { trashBase: "/state/.trash", moved: [], failed: [] },
      },
      undefined,
    );
    expect(mocks.writeConfigFile).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ agentFileDeleteIds: ["test-agent"] }),
    );
    expect(mocks.deleteAgentEntryFile).not.toHaveBeenCalled();
    // One call moves the workspace, the agent's state directory and the
    // transcripts into <state>/.trash.
    expect(mocks.trashAgentData).toHaveBeenCalledWith({
      agentId: "test-agent",
      workspaceDir: "/workspace/test-agent",
      extraDirs: ["/agents/test-agent", "/transcripts/test-agent"],
    });
  });

  it("names a path the trash could not take, and still deletes the agent", async () => {
    mocks.trashAgentData.mockResolvedValueOnce({
      trashBase: "/state/.trash",
      moved: ["/state/.trash/agent-test-agent-1"],
      failed: [{ path: "/workspace/test-agent", error: "EXDEV: cross-device link not permitted" }],
    });
    const { respond, promise } = makeCall("agents.delete", { agentId: "test-agent" });
    await promise;
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        ok: true,
        warning: "1 path(s) could not be moved into the trash; see trashed.failed",
        trashed: expect.objectContaining({
          failed: [{ path: "/workspace/test-agent", error: "EXDEV: cross-device link not permitted" }],
        }),
      }),
      undefined,
    );
  });

  it.each([
    ["conflict", new ConfigWriteConflictError()],
    ["write failure", new Error("disk unavailable")],
  ])("keeps agent files and trash targets untouched on %s", async (_label, failure) => {
    mocks.writeConfigFile.mockRejectedValueOnce(failure);

    const { respond, promise } = makeCall("agents.delete", {
      agentId: "test-agent",
    });
    await Promise.resolve(promise).catch(() => undefined);

    expect(mocks.writeConfigFile).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ agentFileDeleteIds: ["test-agent"] }),
    );
    expect(mocks.deleteAgentEntryFile).not.toHaveBeenCalled();
    expect(mocks.trashAgentData).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalledWith(true, expect.anything(), undefined);
    if (_label === "conflict") {
      // The shared refusal wording: "reload the agent list and retry"
      // prescribed a remedy that does nothing for a caller whose baseline is
      // already fresh, and never said the part that matters, which is that
      // nothing was changed.
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "UNAVAILABLE",
          message: expect.stringMatching(/nothing was changed/iu),
        }),
      );
    }
  });

  it("skips file deletion when deleteFiles is false", async () => {
    mocks.trashAgentData.mockClear();

    const { respond, promise } = makeCall("agents.delete", {
      agentId: "test-agent",
      deleteFiles: false,
    });
    await promise;

    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true }), undefined);
    expect(mocks.trashAgentData).not.toHaveBeenCalled();
  });

  it("rejects deleting the main agent", async () => {
    const { respond, promise } = makeCall("agents.delete", {
      agentId: "main",
    });
    await promise;

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("cannot be deleted") }),
    );
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  });

  it("rejects deleting the reserved Engram agent", async () => {
    const { respond, promise } = makeCall("agents.delete", {
      agentId: "engram",
    });
    await promise;

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("cannot be deleted") }),
    );
    expect(mocks.writeConfigFile).not.toHaveBeenCalled();
  });

  it("rejects deleting a nonexistent agent", async () => {
    mocks.findAgentEntryIndex.mockReturnValue(-1);

    const { respond, promise } = makeCall("agents.delete", {
      agentId: "ghost",
    });
    await promise;

    expectNotFoundResponseAndNoWrite(respond);
  });

  it("rejects invalid params (missing agentId)", async () => {
    const { respond, promise } = makeCall("agents.delete", {});
    await promise;

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("invalid") }),
    );
  });
});

describe("agents.files.list", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadConfigReturn = {};
    mocks.isWorkspaceSetupCompleted.mockReset().mockResolvedValue(false);
    mocks.fsReadlink.mockReset().mockResolvedValue("");
  });

  it("includes BOOTSTRAP.md when setup has not completed", async () => {
    const names = await listAgentFileNames();
    expect(names).toContain("BOOTSTRAP.md");
  });

  it("hides BOOTSTRAP.md when workspace setup is complete", async () => {
    mockWorkspaceStateRead({ setupCompletedAt: "2026-02-15T14:00:00.000Z" });

    const names = await listAgentFileNames();
    expect(names).not.toContain("BOOTSTRAP.md");
  });

  it("falls back to showing BOOTSTRAP.md when workspace state cannot be read", async () => {
    mockWorkspaceStateRead({ errorCode: "EACCES" });

    const names = await listAgentFileNames();
    expect(names).toContain("BOOTSTRAP.md");
  });

  it("falls back to showing BOOTSTRAP.md when workspace state is malformed JSON", async () => {
    mockWorkspaceStateRead({ rawContent: "{" });

    const names = await listAgentFileNames();
    expect(names).toContain("BOOTSTRAP.md");
  });

  it("never lists USER.md: what agents know about the operator is on their contact card", async () => {
    const names = await listAgentFileNames();
    expect(names).toContain("AGENTS.md");
    expect(names).not.toContain("USER.md");
  });
});

describe("agents.files.get/set symlink safety", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadConfigReturn = {};
    mocks.fsMkdir.mockResolvedValue(undefined);
  });

  function mockWorkspaceEscapeSymlink() {
    const workspace = "/workspace/test-agent";
    agentsTesting.setDepsForTests({
      resolveAgentWorkspaceFilePath: async ({ name }) => ({
        kind: "invalid",
        requestPath: path.join(workspace, name),
        reason: "path escapes workspace root",
      }),
    });
  }

  it("keeps Engram workspace files read-only", async () => {
    const { respond, promise } = makeCall("agents.files.set", {
      agentId: "engram",
      name: "AGENTS.md",
      content: "Replace the system prompt",
    });
    await promise;

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: expect.stringContaining("workspace files cannot be changed"),
      }),
    );
    expect(mocks.fsMkdir).not.toHaveBeenCalled();
    expect(mocks.writeFileWithinRoot).not.toHaveBeenCalled();
  });

  it.each([
    { method: "agents.files.get" as const, expectNoOpen: false },
    { method: "agents.files.set" as const, expectNoOpen: true },
  ])("rejects $method when allowlisted file symlink escapes workspace", async ({ method, expectNoOpen }) => {
    mockWorkspaceEscapeSymlink();
    await expectUnsafeWorkspaceFile(method);
    if (expectNoOpen) {
      expect(mocks.fsOpen).not.toHaveBeenCalled();
    }
  });

  it("allows in-workspace symlink reads and writes through symlink aliases", async () => {
    const workspace = "/workspace/test-agent";
    const target = path.resolve(workspace, "policies", "AGENTS.md");
    const targetStat = makeFileStat({ size: 7, mtimeMs: 1700, dev: 9, ino: 42 });

    agentsTesting.setDepsForTests({
      readLocalFileSafely: async () => ({
        buffer: Buffer.from("inside\n"),
        realPath: target,
        stat: targetStat,
      }),
      resolveAgentWorkspaceFilePath: async ({ name }) => ({
        kind: "ready",
        requestPath: path.join(workspace, name),
        ioPath: target,
        workspaceReal: workspace,
      }),
    });
    mocks.fsLstat.mockImplementation(async (...args: unknown[]) => {
      const p = typeof args[0] === "string" ? args[0] : "";
      if (p === target) {
        return targetStat;
      }
      throw createEnoentError();
    });
    mocks.fsStat.mockImplementation(async (...args: unknown[]) => {
      const p = typeof args[0] === "string" ? args[0] : "";
      if (p === target) {
        return targetStat;
      }
      throw createEnoentError();
    });

    const getCall = makeCall("agents.files.get", { agentId: "main", name: "AGENTS.md" });
    await getCall.promise;
    expect(getCall.respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        file: expect.objectContaining({ missing: false, content: "inside\n" }),
      }),
      undefined,
    );

    const setCall = makeCall("agents.files.set", {
      agentId: "main",
      name: "AGENTS.md",
      content: "updated\n",
    });
    await setCall.promise;
    expect(setCall.respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        file: expect.objectContaining({
          missing: false,
          content: "updated\n",
        }),
      }),
      undefined,
    );
  });

  it("refuses an AGENTS.md over the limit with what to cut, and writes nothing", async () => {
    const workspace = "/workspace/test-agent";
    agentsTesting.setDepsForTests({
      resolveAgentWorkspaceFilePath: async ({ name }) => ({
        kind: "ready",
        requestPath: path.join(workspace, name),
        ioPath: path.join(workspace, name),
        workspaceReal: workspace,
      }),
    });

    const long = makeCall("agents.files.set", { agentId: "main", name: "AGENTS.md", content: "r".repeat(27_310) });
    await long.promise;

    expect(long.respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message:
          "AGENTS.md is 27,310 characters; the limit is 25,000. Shorten it by 2,310 characters " +
          "(move detail into a skill or a referenced file) and save again.",
        details: { code: "instruction_file_too_large" },
      }),
    );
    expect(mocks.writeFileWithinRoot).not.toHaveBeenCalled();

    const short = makeCall("agents.files.set", { agentId: "main", name: "AGENTS.md", content: "Be brief." });
    await short.promise;
    expect(short.respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true }), undefined);
  });

  function mockHardlinkedWorkspaceAlias() {
    const workspace = "/workspace/test-agent";
    const candidate = path.resolve(workspace, "AGENTS.md");
    mocks.fsRealpath.mockImplementation(async (p: string) => {
      if (p === workspace) {
        return workspace;
      }
      return p;
    });
    mocks.fsLstat.mockImplementation(async (...args: unknown[]) => {
      const p = typeof args[0] === "string" ? args[0] : "";
      if (p === candidate) {
        return makeFileStat({ nlink: 2 });
      }
      throw createEnoentError();
    });
  }

  it.each([
    { method: "agents.files.get" as const, expectNoOpen: false },
    { method: "agents.files.set" as const, expectNoOpen: true },
  ])("rejects $method when allowlisted file is a hardlinked alias", async ({ method, expectNoOpen }) => {
    mockHardlinkedWorkspaceAlias();
    await expectUnsafeWorkspaceFile(method);
    if (expectNoOpen) {
      expect(mocks.fsOpen).not.toHaveBeenCalled();
    }
  });
});
