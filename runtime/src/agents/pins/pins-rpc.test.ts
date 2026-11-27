import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { loadSessionEntry } from "../../gateway/session-utils.js";

/**
 * The gateway's `pins.*` methods on a real (tiny) store: the operator's way
 * in, for the UI to come, through the same implementation the tool uses
 * (operator, 2026-11-10: "centralize the code, because ui will also need it").
 */

const rootMock = vi.hoisted(() => vi.fn());
vi.mock("../../sessions/pinned-files-root.js", () => ({ resolvePinnedFilesRoot: rootMock }));
// The registered workspace the root is in, which the orchestration store answers (session-project-workspace.test.ts).
const folderMock = vi.hoisted(() => vi.fn());
vi.mock("../session-project-workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-project-workspace.js")>()),
  resolveWorkspaceFolder: folderMock,
}));

const { createPinsHandlers, PINS_RPC_METHODS: M } = await import("./pins-rpc.js");
const { resolveRequiredOperatorScopeForMethod } = await import("../../gateway/method-scopes.js");

const WORKER = "agent:main:subagent:worker";
const HARNESS = "agent:main:acp:coder";
let tempRoot = "";
let previousStateDir: string | undefined;

type Call = { ok: boolean; result?: Record<string, any>; error?: { message?: string } };

async function call(method: string, params: unknown): Promise<Call> {
  const respond = vi.fn();
  await createPinsHandlers()[method]?.({
    params,
    respond,
    client: { connect: { role: "operator", scopes: ["operator.admin"] } },
  } as never);
  const [ok, result, error] = respond.mock.calls[0] ?? [];
  return { ok: ok === true, result, error };
}

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pins-rpc-")));
  const stateDir = path.join(tempRoot, "state");
  const workspace = path.join(tempRoot, "workspace");
  fs.mkdirSync(path.join(workspace, "arc"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "arc", "DIRECTIVE.md"), "Write the release notes.\n");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  const cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }] },
  } as PlayerOneConfig;
  const dir = path.join(stateDir, "agents", "main", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "sessions.json"),
    JSON.stringify({
      [WORKER]: { sessionId: "s-worker", updatedAt: 1, label: "writer" } satisfies Partial<SessionEntry>,
      [HARNESS]: { sessionId: "s-harness", updatedAt: 1, label: "coder" } satisfies Partial<SessionEntry>,
    }),
  );
  clearConfigCache();
  await writeConfigFile(cfg);
  clearConfigCache();
  rootMock.mockReset();
  rootMock.mockReturnValue({ ok: true, root: workspace });
  folderMock.mockReset();
  folderMock.mockReturnValue({ workspaceId: "ws-writer", path: "" });
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearConfigCache();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("the scopes", () => {
  // Review of pins, re-check must-fix 2: a write-scoped client is every
  // internal re-entry and backend caller, so changing a session's pins as the
  // operator is ADMIN, like sessions.patch and chat.inject.
  it("pins.list is READ; pins.add, pins.update and pins.remove are ADMIN", () => {
    expect(resolveRequiredOperatorScopeForMethod(M.list)).toBe("operator.read");
    expect(resolveRequiredOperatorScopeForMethod(M.add)).toBe("operator.admin");
    expect(resolveRequiredOperatorScopeForMethod(M.update)).toBe("operator.admin");
    expect(resolveRequiredOperatorScopeForMethod(M.remove)).toBe("operator.admin");
  });
});

describe("pins.add, pins.update, pins.list and pins.remove", () => {
  it("supports pre-compaction triggers on pins.add and pins.update, and refuses them on tools", async () => {
    const added = await call(M.add, {
      sessionKey: WORKER,
      kind: "file",
      value: "arc/DIRECTIVE.md",
      triggers: ["pre-compaction"],
    });
    expect(added.result).toMatchObject({
      ok: true,
      pin: { kind: "file", value: "arc/DIRECTIVE.md", triggers: ["pre-compaction"] },
    });

    const cleared = await call(M.update, {
      sessionKey: WORKER,
      id: added.result?.pin.id,
      triggers: [],
    });
    expect(cleared.result).toMatchObject({ ok: true, pin: { id: added.result?.pin.id } });
    expect(cleared.result?.pin.triggers).toBeUndefined();

    const reenabled = await call(M.update, {
      sessionKey: WORKER,
      id: added.result?.pin.id,
      triggers: ["pre-compaction"],
    });
    expect(reenabled.result).toMatchObject({ ok: true, pin: { triggers: ["pre-compaction"] } });

    const refusedTool = await call(M.add, {
      sessionKey: WORKER,
      kind: "tool",
      value: "journal",
      triggers: ["pre-compaction"],
    });
    expect(refusedTool.ok).toBe(false);
    expect(refusedTool.error?.message).toContain("Tools cannot carry triggers");
  });
  it("the operator pins, lists and removes through the one implementation, recorded as the operator's", async () => {
    const added = await call(M.add, { sessionKey: WORKER, kind: "file", value: "arc/DIRECTIVE.md" });
    expect(added.result).toMatchObject({ ok: true, pin: { kind: "file", value: "arc/DIRECTIVE.md", pinnedBy: "you" } });
    expect(loadSessionEntry(WORKER).entry?.pins?.[0]?.by).toEqual({ operator: true });

    const listed = await call(M.list, { sessionKey: WORKER });
    expect(listed.result).toMatchObject({ ok: true, totalBytes: "Write the release notes.\n".length });
    expect(listed.result?.pins).toHaveLength(1);

    const removed = await call(M.remove, { sessionKey: WORKER, id: added.result?.pin.id });
    expect(removed.result).toMatchObject({ ok: true, pins: [], removed: { kind: "file" } });
    expect(removed.result?.note).toContain("what that session has already read of it stays in its context");
  });

  it("the operator's refusal past the size limit advises in its own words, without the tool's syntax", async () => {
    // A file just past the 150 KB a session may hold, in the session's workspace.
    fs.writeFileSync(path.join(tempRoot, "workspace", "big.md"), "x".repeat(151 * 1024));
    const refused = await call(M.add, { sessionKey: WORKER, kind: "file", value: "big.md" });
    expect(refused.result).toMatchObject({ ok: false, code: "refused" });
    expect(refused.result?.message).toContain("add one short index file that names the others for the agent to read");
    expect(refused.result?.message).not.toMatch(/\bpins?\b|action=/i);
  });

  it("a file named by its full path inside the workspace is pinned as its relative path", async () => {
    const full = path.join(tempRoot, "workspace", "arc", "DIRECTIVE.md");
    const added = await call(M.add, { sessionKey: WORKER, kind: "file", value: full });
    expect(added.result).toMatchObject({ ok: true, pin: { kind: "file", value: "arc/DIRECTIVE.md" } });
    expect(loadSessionEntry(WORKER).entry?.pins?.map((pin) => pin.value)).toEqual(["arc/DIRECTIVE.md"]);

    // Then the relative spelling is the same pin.
    const again = await call(M.add, { sessionKey: WORKER, kind: "file", value: "arc/DIRECTIVE.md" });
    expect(again.result).toMatchObject({ ok: true, alreadyPinned: true });
  });

  it("a file named by its full path outside the workspace is refused, and nothing is pinned", async () => {
    const outside = path.join(tempRoot, "outside.md");
    fs.writeFileSync(outside, "Not for the session.\n");
    const refused = await call(M.add, { sessionKey: WORKER, kind: "file", value: outside });
    expect(refused.result).toMatchObject({
      ok: false,
      code: "refused",
      message: expect.stringContaining("is absolute and outside the session's workspace"),
    });
    expect(loadSessionEntry(WORKER).entry?.pins).toBeUndefined();
  });

  // Skills run A2 (2026-11-17): the arc's folder is in the project's workspace, and the chat's own is another.
  describe("a file in the project's workspace, beside the session's own", () => {
    const projectDir = () => path.join(tempRoot, "project-workspace");

    beforeEach(() => {
      fs.mkdirSync(path.join(projectDir(), "choir-arc"), { recursive: true });
      fs.writeFileSync(path.join(projectDir(), "choir-arc", "ARC.md"), "The arc.\n");
      fs.mkdirSync(path.join(tempRoot, "another-project"), { recursive: true });
      fs.writeFileSync(path.join(tempRoot, "another-project", "SECRET.md"), "Not this project's.\n");
      fs.symlinkSync(
        path.join(tempRoot, "another-project", "SECRET.md"),
        path.join(projectDir(), "choir-arc", "LINK.md"),
      );
      rootMock.mockReturnValue({ ok: true, root: path.join(tempRoot, "workspace"), also: [projectDir()] });
    });

    it("pins, by its relative path or its full path, as one pin", async () => {
      const relative = await call(M.add, { sessionKey: WORKER, kind: "file", value: "choir-arc/ARC.md" });
      expect(relative.result).toMatchObject({ ok: true, pin: { kind: "file", value: "choir-arc/ARC.md" } });

      const full = await call(M.add, {
        sessionKey: WORKER,
        kind: "file",
        value: path.join(projectDir(), "choir-arc", "ARC.md"),
      });
      expect(full.result).toMatchObject({ ok: true, alreadyPinned: true });
      expect(loadSessionEntry(WORKER).entry?.pins).toHaveLength(1);
    });

    it("a file in another project's workspace is refused", async () => {
      const refused = await call(M.add, {
        sessionKey: WORKER,
        kind: "file",
        value: path.join(tempRoot, "another-project", "SECRET.md"),
      });
      expect(refused.result).toMatchObject({
        ok: false,
        code: "refused",
        message: expect.stringContaining("outside the session's workspace and its project's workspace"),
      });
      expect(loadSessionEntry(WORKER).entry?.pins).toBeUndefined();
    });

    it("a full path whose name the session's own workspace also has is refused, not stored as that other file", async () => {
      fs.mkdirSync(path.join(tempRoot, "workspace", "choir-arc"), { recursive: true });
      fs.writeFileSync(path.join(tempRoot, "workspace", "choir-arc", "ARC.md"), "Not the arc.\n");
      // The project's is the first workspace here, so the one the name would be read from is the session's own.
      rootMock.mockReturnValue({ ok: true, root: projectDir(), also: [path.join(tempRoot, "workspace")] });
      const refused = await call(M.add, {
        sessionKey: WORKER,
        kind: "file",
        value: path.join(tempRoot, "workspace", "choir-arc", "ARC.md"),
      });

      expect(refused.result).toMatchObject({
        ok: false,
        message: expect.stringContaining("has the same name as a file in the session's other workspace"),
      });
      expect(loadSessionEntry(WORKER).entry?.pins).toBeUndefined();
    });

    it("a link is refused", async () => {
      const refused = await call(M.add, { sessionKey: WORKER, kind: "file", value: "choir-arc/LINK.md" });
      expect(refused.result).toMatchObject({
        ok: false,
        message: expect.stringContaining("not a link, and not a protected file"),
      });
      expect(loadSessionEntry(WORKER).entry?.pins).toBeUndefined();
    });
  });

  it("a refusal is an answer with its message", async () => {
    const refused = await call(M.add, { sessionKey: WORKER, kind: "file", value: "../outside.md" });
    expect(refused.result).toMatchObject({ ok: false, code: "refused" });
  });

  it("a session the store does not hold is an answer, not a fault", async () => {
    const unknown = await call(M.list, { sessionKey: "agent:main:subagent:nobody" });
    expect(unknown.result).toMatchObject({ ok: false, code: "unknown_session" });
  });

  it.each([
    ["no sessionKey", M.list, {}],
    ["a param the method does not take", M.list, { sessionKey: WORKER, label: "writer" }],
    ["a kind that is not one", M.add, { sessionKey: WORKER, kind: "folder", value: "arc" }],
  ])("a malformed request is refused at the boundary: %s", async (_case, method, params) => {
    const result = await call(method, params);
    expect(result.ok).toBe(false);
    expect(result.error?.message).toBeTruthy();
  });
});

describe("what pins.list adds for the operator's surface", () => {
  // The chat settings modal's Pinned items tab shows the total against the limit and offers the session's own files
  // (ui/src/components/chat-settings/pinned/): the answer carries both, so the UI restates neither.
  it("the limits an add is judged against, and the workspace folder a file's path is relative to", async () => {
    folderMock.mockReturnValue({ workspaceId: "ws-writer", path: "teams/writer" });
    const listed = await call(M.list, { sessionKey: WORKER });
    expect(listed.result).toMatchObject({
      ok: true,
      pins: [],
      totalBytes: 0,
      limits: { pins: 20, bytes: 150 * 1024, warningBytes: 64 * 1024, textBytes: 64 * 1024 },
      filesRoot: { workspaceId: "ws-writer", path: "teams/writer" },
    });
    expect(listed.result).not.toHaveProperty("refused");
    expect(listed.result).not.toHaveProperty("filesRefused");
    expect(folderMock).toHaveBeenCalledWith(rootMock.mock.results[0]?.value.root);
  });

  it("a root no registered workspace holds gives no folder: a path can still be typed", async () => {
    folderMock.mockReturnValue(null);
    const listed = await call(M.list, { sessionKey: WORKER });
    expect(listed.result).toMatchObject({ ok: true });
    expect(listed.result).not.toHaveProperty("filesRoot");
  });

  it("a sandboxed session says why no file can be added, and texts still can", async () => {
    rootMock.mockReturnValue({ ok: false, reason: "sandboxed" });
    const listed = await call(M.list, { sessionKey: WORKER });
    expect(listed.result?.filesRefused).toBe("Files cannot be pinned to a session that runs in a sandbox.");
    expect(listed.result).not.toHaveProperty("refused");
    expect(listed.result).not.toHaveProperty("filesRoot");
    // The same words the add itself refuses with.
    const added = await call(M.add, { sessionKey: WORKER, kind: "file", value: "arc/DIRECTIVE.md" });
    expect(added.result).toMatchObject({ ok: false, message: listed.result?.filesRefused });
  });

  it("a coding-harness session says why neither a file nor a text can reach it", async () => {
    const listed = await call(M.list, { sessionKey: HARNESS });
    expect(listed.result?.refused).toMatch(/coding-harness session/);
    expect(listed.result).not.toHaveProperty("filesRoot");
    const added = await call(M.add, { sessionKey: HARNESS, kind: "text", value: "Keep it short." });
    expect(added.result).toMatchObject({ ok: false, message: listed.result?.refused });
  });

  it("the agents' own list is unchanged: only the gateway's answer carries these", async () => {
    const { listPins } = await import("./pins-service.js");
    const { loadConfig } = await import("../../config/config.js");
    const own = await listPins({
      cfg: loadConfig(),
      sessionKey: WORKER,
      self: true,
      pinnedBy: { sessionKey: WORKER },
      ownerRuns: false,
      now: Date.now(),
    });
    expect(Object.keys(own).toSorted()).toEqual(["ok", "pins", "totalBytes"]);
  });
});
