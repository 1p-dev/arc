import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry, SessionPin } from "../../config/sessions/types.js";
import { loadSessionEntry } from "../../gateway/session-utils.js";

/**
 * A session that takes a position over gets its last holder's pins (Frank,
 * 2026-11-17), after the start's own, which win. On a real (tiny) store, as
 * the pins RPC test runs: each pin is added through the add every pin takes,
 * so one that cannot be added is named and never fails the rest.
 */

const rootMock = vi.hoisted(() => vi.fn());
vi.mock("../../sessions/pinned-files-root.js", () => ({ resolvePinnedFilesRoot: rootMock }));
const folderMock = vi.hoisted(() => vi.fn());
vi.mock("../session-project-workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-project-workspace.js")>()),
  resolveWorkspaceFolder: folderMock,
}));

const { pinInherited } = await import("./pins-service.js");

const OLD = "agent:main:subagent:old";
const NEW = "agent:main:subagent:new";
const MANAGER = { sessionKey: "agent:main:subagent:manager", label: "lead" };
const HOLDER = { sessionKey: OLD, label: "writer" };

let tempRoot = "";
let previousStateDir: string | undefined;
let cfg: PlayerOneConfig;

const pin = (id: string, kind: SessionPin["kind"], value: string, by: SessionPin["by"], at: number): SessionPin => ({
  id,
  kind,
  value,
  by,
  at,
});

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pins-inherit-")));
  const stateDir = path.join(tempRoot, "state");
  const workspace = path.join(tempRoot, "workspace");
  fs.mkdirSync(path.join(workspace, "arc"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "arc", "DIRECTIVE.md"), "Write the release notes.\n");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }] },
  } as PlayerOneConfig;
  const dir = path.join(stateDir, "agents", "main", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "sessions.json"),
    JSON.stringify({
      [OLD]: {
        sessionId: "s-old",
        updatedAt: 1,
        label: "writer~s-old",
        status: "killed",
        pins: [
          pin("file:1", "file", "arc/DIRECTIVE.md", MANAGER, 5),
          pin("text:1", "text", "The logo is blue.", { operator: true }, 6),
          pin("file:2", "file", "arc/GONE.md", MANAGER, 7),
        ],
        // Loaded by the holder itself, with no pin record: neither is visible to the new session's agent.
        loadedSkills: ["no-such-skill"],
        loadedTools: ["no_such_tool"],
      } satisfies Partial<SessionEntry>,
      [NEW]: {
        sessionId: "s-new",
        updatedAt: 1,
        label: "writer",
        pins: [pin("file:9", "file", "arc/DIRECTIVE.md", { sessionKey: "agent:main:main" }, 100)],
      } satisfies Partial<SessionEntry>,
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

const inherit = async () =>
  await pinInherited(
    { cfg, sessionKey: NEW, self: false, pinnedBy: HOLDER, ownerRuns: false, now: 1_000 },
    { entry: loadSessionEntry(OLD).entry as SessionEntry, pinner: HOLDER },
  );

describe("pinInherited: the holder's pins, after the start's own", () => {
  it("copies each pin as its pinner's, names each that cannot come, and leaves the holder's in place", async () => {
    const result = await inherit();

    // One new pin: the start had pinned the directive itself, so it is not counted.
    expect(result).toEqual({
      carried: 1,
      notCarried: [
        { kind: "file", value: "arc/GONE.md", reason: expect.stringContaining("is not in the session's workspace") },
        { kind: "skill", value: "no-such-skill", reason: expect.stringContaining("No skill named") },
        { kind: "tool", value: "no_such_tool", reason: expect.any(String) },
      ],
    });
    const pins = loadSessionEntry(NEW).entry?.pins ?? [];
    expect(pins.map(({ kind, value, by, at }) => ({ kind, value, by, at }))).toEqual([
      // The start's own pin of the same file keeps its record: the start's win.
      { kind: "file", value: "arc/DIRECTIVE.md", by: { sessionKey: "agent:main:main" }, at: 100 },
      // The operator's text is still the operator's, from when it was pinned.
      { kind: "text", value: "The logo is blue.", by: { operator: true }, at: 6 },
    ]);
    expect(loadSessionEntry(OLD).entry?.pins).toHaveLength(3);
  });

  it("a pin whose add throws is named, and the ones after it still come", async () => {
    rootMock.mockImplementationOnce(() => {
      throw new Error("EIO reading the workspace");
    });
    const result = await inherit();

    expect(result.carried).toBe(1);
    expect(result.notCarried[0]).toEqual({ kind: "file", value: "arc/DIRECTIVE.md", reason: "it could not be added" });
    expect(loadSessionEntry(NEW).entry?.pins?.some((held) => held.kind === "text")).toBe(true);
  });

  it("copies the same pins once, however often it runs", async () => {
    await inherit();
    await inherit();

    expect(loadSessionEntry(NEW).entry?.pins).toHaveLength(2);
  });
});
