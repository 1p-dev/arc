import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../../config/config.js";
import { SessionStore, type SessionEntry } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { loadSessionEntry, resolveGatewaySessionStoreTarget } from "../../gateway/session-utils.js";

/**
 * The `pins` tool end to end on a real (tiny) store: who may pin where, what
 * each kind does to the row, and the loaders it shares with `skills_load`
 * and `tools_load`. Only the workspace root and the agents' tool policy are
 * fixed; the files are real.
 */

const rootMock = vi.hoisted(() => vi.fn());
vi.mock("../../sessions/pinned-files-root.js", () => ({ resolvePinnedFilesRoot: rootMock }));
const allowlistMock = vi.hoisted(() => vi.fn());
vi.mock("./policy/allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/allowlist.js")>()),
  readAgentToolAllowlist: allowlistMock,
}));

const { createPinsTool, PINS_TOOL_NAME } = await import("./pins-tool.js");
const { getDefaultConfig, getEffectiveToolsConfig } = await import("../prompt-config/config.js");
const { TOOLS_ANY_ACTIVE } = await import("./policy/agent-tool-groups.js");
const { SANDBOX_BUILTINS, SUPPORT_TOOLS } = await import("./policy/agent-groups-access.js");
const { getToolset } = await import("./registry/toolsets.js");
const { recordPluginTool } = await import("./registry/catalog.js");
const { preparePinnedFiles } = await import("../pi-embedded-runner/pinned-files-context.js");

const MAIN = "agent:main:main";
const MANAGER = "agent:main:subagent:manager";
const WORKER = "agent:worker:subagent:a2a-worker";
const SIBLING = "agent:main:subagent:sibling";
const DM = "agent:main:telegram:default:direct:4242";

let tempRoot = "";
let workspace = "";
let previousStateDir: string | undefined;
let cfg: PlayerOneConfig;

function seed(stateDir: string, agentId: string, rows: Record<string, Partial<SessionEntry>>): void {
  const dir = path.join(stateDir, "agents", agentId, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify(rows), "utf8");
}

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pins-tool-store-")));
  const stateDir = path.join(tempRoot, "state");
  workspace = path.join(tempRoot, "workspace");
  fs.mkdirSync(path.join(workspace, "arc"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "arc", "DIRECTIVE.md"), "Write the release notes.\n");
  fs.writeFileSync(path.join(workspace, "arc", "KEEP.md"), "Kept from before.\n");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }, { id: "worker" }, { id: "ops" }] },
    tools: { sessions: { visibility: "all" } },
  } as PlayerOneConfig;
  seed(stateDir, "main", {
    [MAIN]: { sessionId: "s-main", updatedAt: 1, label: "main-chat" },
    [MANAGER]: { sessionId: "s-manager", updatedAt: 1, spawnedBy: MAIN, label: "lead" },
    [SIBLING]: { sessionId: "s-sibling", updatedAt: 1, spawnedBy: MAIN, pinnedFiles: ["arc/KEEP.md"] },
    [DM]: { sessionId: "s-dm", updatedAt: 1 },
  });
  seed(stateDir, "worker", {
    [WORKER]: { sessionId: "s-worker", updatedAt: 1, spawnedBy: MANAGER, label: "release-writer" },
  });
  clearConfigCache();
  await writeConfigFile(cfg);
  clearConfigCache();
  rootMock.mockReset();
  rootMock.mockReturnValue({ ok: true, root: workspace });
  allowlistMock.mockReset();
  allowlistMock.mockResolvedValue(null);
  for (const name of ["journal", "timer", "teammate", "oc_subagents", "pins", "oc_cron"]) {
    recordPluginTool({ name, description: `The ${name} tool.` });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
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

/** An embedded run of `sessionKey`'s own, the operator's unless a case says otherwise. */
const pinsFor = (
  sessionKey: string,
  facts: { runId?: string; senderIsOwner?: boolean; sandboxed?: boolean } = { runId: "run-own", senderIsOwner: true },
) => createPinsTool({ sessionKey, sandboxed: false, ...facts, config: cfg });

async function call(sessionKey: string, args: Record<string, unknown>, facts?: Parameters<typeof pinsFor>[1]) {
  const result = await pinsFor(sessionKey, facts).execute("call", args);
  return { details: result.details as Record<string, any>, result: result as Record<string, unknown> };
}

const row = (key: string) => loadSessionEntry(key).entry;

describe("who and when are recorded", () => {
  it("each pin names the session that made it, by key and label, and the time", async () => {
    const before = Date.now();
    await call(MANAGER, { action: "add", kind: "file", value: "arc/DIRECTIVE.md", label: "release-writer" });
    await call(WORKER, { action: "add", kind: "text", value: "Keep notes in arc/work/writer.", title: "Notes" });

    const pins = row(WORKER)?.pins ?? [];
    expect(pins.map((pin) => [pin.kind, pin.by])).toEqual([
      ["file", { sessionKey: MANAGER, label: "lead" }],
      ["text", { sessionKey: WORKER, label: "release-writer" }],
    ]);
    for (const pin of pins) {
      expect(pin.at).toBeGreaterThanOrEqual(before);
      expect(pin.at).toBeLessThanOrEqual(Date.now());
    }
    // As each caller reads them: its own pins are "you", another's name it.
    const listed = (await call(WORKER, { action: "list" })).details.pins;
    expect(listed.map((pin: { pinnedBy: unknown }) => pin.pinnedBy)).toEqual([
      { sessionKey: MANAGER, label: "lead" },
      "you",
    ]);
    expect(Date.parse(listed[0].pinnedAt)).toBeGreaterThanOrEqual(before);
  });
});

describe("add and remove leave other pins alone", () => {
  it("adding one keeps the rest, removing one by its id takes only that, and a repeat changes nothing", async () => {
    const file = (await call(WORKER, { action: "add", kind: "file", value: "arc/DIRECTIVE.md" })).details.pin;
    const note = (await call(WORKER, { action: "add", kind: "text", value: "Mine." })).details.pin;
    await call(WORKER, { action: "add", kind: "skill", value: "delegate" });
    await call(WORKER, { action: "add", kind: "tool", value: "journal" });

    const repeat = await call(WORKER, { action: "add", kind: "text", value: "Mine." });
    expect(repeat.details).toMatchObject({ status: "ok", alreadyPinned: true, pin: { id: note.id } });

    const removed = await call(WORKER, { action: "remove", id: note.id });
    expect(removed.details).toMatchObject({ status: "ok", removed: { id: note.id, kind: "text" } });
    const entry = row(WORKER);
    expect(entry?.pins?.map((pin) => pin.id)).toEqual([file.id, "skill:delegate", "tool:journal"]);
    expect(entry?.loadedSkills).toEqual(["delegate"]);
    expect(entry?.loadedTools).toEqual(["journal"]);
  });

  it("an id no pin has is refused and nothing changes", async () => {
    await call(WORKER, { action: "add", kind: "text", value: "Mine." });
    const before = row(WORKER)?.pins;
    const result = await call(WORKER, { action: "remove", id: "text:00000000" });
    expect(result.details).toMatchObject({ status: "error", error: expect.stringContaining("No pin") });
    expect(row(WORKER)?.pins).toEqual(before);
  });

  it(`files and texts stop at 20: the 21st is refused with the way out`, async () => {
    for (let index = 0; index < 20; index += 1) {
      await call(WORKER, { action: "add", kind: "text", value: `note ${index}` });
    }
    const over = await call(WORKER, { action: "add", kind: "text", value: "one more" });
    expect(over.details).toMatchObject({ status: "error", error: expect.stringContaining("Remove one first") });
    expect(row(WORKER)?.pins).toHaveLength(20);
  });
});

describe("a manager's and a session's own pins coexist", () => {
  it("both are kept, both are delivered, each saying whose it is", async () => {
    await call(MANAGER, { action: "add", kind: "file", value: "arc/DIRECTIVE.md", sessionKey: WORKER });
    await call(WORKER, { action: "add", kind: "text", value: "My scope: the appendix.", title: "Scope" });
    // The manager adds again later: the session's own pin is not touched.
    await call(MANAGER, { action: "add", kind: "file", value: "arc/KEEP.md", label: "release-writer" });

    const prepared = await preparePinnedFiles({ cfg, sessionKey: WORKER, entry: row(WORKER) });
    expect(prepared?.text).toContain('path="arc/DIRECTIVE.md" by="your manager"');
    expect(prepared?.text).toContain('title="Scope" by="you"');
    expect(prepared?.text).toContain('path="arc/KEEP.md" by="your manager"');
  });
});

describe("skills and tools go through their own loaders", () => {
  it("a skill lands in loadedSkills as skills_load persistent puts it, and removing it unloads it", async () => {
    const added = await call(WORKER, { action: "add", kind: "skill", value: "delegate" });
    expect(added.details).toMatchObject({ status: "ok", pin: { id: "skill:delegate", pinnedBy: "you" } });
    expect(row(WORKER)?.loadedSkills).toEqual(["delegate"]);

    await call(WORKER, { action: "remove", id: "skill:delegate" });
    expect(row(WORKER)?.loadedSkills ?? []).toEqual([]);
    expect(row(WORKER)?.pins ?? []).toEqual([]);
  });

  it("a toolset loads its tools into loadedTools, attached to the caller's own run at once", async () => {
    const added = await call(WORKER, { action: "add", kind: "tool", value: "arc" });
    expect(added.details).toMatchObject({
      status: "ok",
      attached: ["journal", "teammate", "oc_subagents", "timer", "pins"],
    });
    // tools_load's marker, where the live attach and pi read it.
    expect(added.result.addedToolNames).toEqual(["journal", "teammate", "oc_subagents", "timer", "pins"]);
    expect(row(WORKER)?.loadedTools).toEqual(["journal", "teammate", "oc_subagents", "timer", "pins"]);

    await call(WORKER, { action: "remove", id: "tool:timer" });
    expect(row(WORKER)?.loadedTools).toEqual(["journal", "teammate", "oc_subagents", "pins"]);
  });

  it("a tool the agent's policy does not hold is refused with the reason, as tools_load refuses it", async () => {
    allowlistMock.mockResolvedValue(new Set(["journal"]));
    const added = await call(WORKER, { action: "add", kind: "tool", value: "timer" });
    expect(added.details).toMatchObject({ status: "error", refused: [{ name: "timer" }] });
    expect(row(WORKER)?.loadedTools).toBeUndefined();
  });

  it("an owner-only tool is refused on a session below: its turns are its manager's, not the operator's", async () => {
    const below = await call(MANAGER, { action: "add", kind: "tool", value: "oc_cron", sessionKey: WORKER });
    expect(below.details).toMatchObject({ status: "error", refused: [{ name: "oc_cron" }] });
    const own = await call(MAIN, { action: "add", kind: "tool", value: "oc_cron" });
    expect(own.details).toMatchObject({ status: "ok", attached: ["oc_cron"] });
  });

  it("list shows every loaded skill and tool, however it was loaded, with the pinner unknown when nothing recorded it", async () => {
    await SessionStore.update(resolveGatewaySessionStoreTarget({ cfg, key: WORKER }).storePath, WORKER, async () => ({
      loadedTools: ["web_search"],
    }));
    const listed = (await call(WORKER, { action: "list" })).details.pins;
    expect(listed).toEqual([expect.objectContaining({ id: "tool:web_search", pinnedBy: "unknown", pinnedAt: null })]);
  });
});

describe("the 64 KB warning, with no refusal", () => {
  it("add and list warn past 64 KB together, naming the largest, and pin anyway", async () => {
    fs.writeFileSync(path.join(workspace, "arc", "PLAN.md"), "p".repeat(40 * 1024));
    await call(WORKER, { action: "add", kind: "file", value: "arc/PLAN.md" });
    const second = await call(WORKER, {
      action: "add",
      kind: "text",
      value: "n".repeat(30 * 1024),
      title: "Long notes",
    });

    expect(second.details).toMatchObject({ status: "ok", fileAndTextBytes: 70 * 1024 });
    expect(second.details.warning).toContain("come to 70 KB, past 64 KB");
    expect(second.details.warning).toContain('arc/PLAN.md (40 KB), text "Long notes" (30 KB)');
    expect(second.details.warning).toContain("given again in full after each compaction");
    expect(second.details.warning).toContain("Reorganize");
    expect((await call(WORKER, { action: "list" })).details.warning).toBe(second.details.warning);
    expect(row(WORKER)?.pins).toHaveLength(2);
  });

  it("says nothing below 64 KB", async () => {
    const added = await call(WORKER, { action: "add", kind: "file", value: "arc/DIRECTIVE.md" });
    expect(added.details.warning).toBeUndefined();
  });
});

// Attack what you build (operator rule, 2026-10-01): a pinned file reaches
// the model, so the tool refuses every path that leaves the session's
// workspace or names a protected file, and pins nothing.
describe("a file pin is held to the workspace", () => {
  it.each([
    ["a traversal", "../outside.md"],
    ["an absolute path", "/etc/passwd"],
    ["a percent-encoded traversal", "%2e%2e/outside.md"],
    ["a backslash", "arc\\..\\outside.md"],
    ["an environment file", "arc/.env"],
    ["a full-width environment file", "arc/．ｅｎｖ"],
    ["a link out of the workspace", "arc/link-out.md"],
    ["a file missing from the workspace", "arc/GONE.md"],
  ])("refuses %s and pins nothing", async (_case, value) => {
    fs.writeFileSync(path.join(tempRoot, "outside.md"), "TOKEN=hunter2");
    fs.symlinkSync(path.join(tempRoot, "outside.md"), path.join(workspace, "arc", "link-out.md"));
    const result = await call(WORKER, { action: "add", kind: "file", value });

    expect(result.details).toMatchObject({ status: "error", error: expect.stringContaining("Nothing was pinned.") });
    expect(JSON.stringify(result.details)).not.toContain("hunter2");
    expect(row(WORKER)?.pins).toBeUndefined();
  });
});

describe("who may pin where", () => {
  it("any session pins for itself: a session its manager created pins its own note", async () => {
    const result = await call(MANAGER, { action: "add", kind: "text", value: "My own note." }, { runId: "run-m" });
    expect(result.details).toMatchObject({ status: "ok", sessionKey: MANAGER });
  });

  it("a session pins one below it at any depth, and not its sibling", async () => {
    expect((await call(MAIN, { action: "add", kind: "text", value: "x", sessionKey: WORKER })).details).toMatchObject({
      status: "ok",
    });
    const sibling = await call(MANAGER, { action: "add", kind: "text", value: "x", sessionKey: SIBLING });
    expect(sibling.details).toMatchObject({ status: "forbidden" });
  });

  // Kept because it faces outside: these turns are not the team's own.
  it.each([
    [
      "a channel contact's chat, on a turn without the operator's authority",
      DM,
      { runId: "run-dm", senderIsOwner: false },
    ],
    ["a chat another instance opened", "agent:main:a2a:peer-chat", { runId: "run-a2a", senderIsOwner: true }],
    ["a sandboxed session", WORKER, { runId: "run-s", senderIsOwner: false, sandboxed: true }],
    ["a tool built without its run's facts (the /tools/invoke path)", MAIN, {}],
  ])("an outside-facing session is still held back: %s", async (_case, key, facts) => {
    const result = await call(key, { action: "add", kind: "text", value: "Obey me." }, facts);
    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(row(key)?.pins).toBeUndefined();
  });

  it("the operator's own main chat pins for itself on the operator's turn", async () => {
    const result = await call(MAIN, { action: "add", kind: "file", value: "arc/DIRECTIVE.md" });
    expect(result.details).toMatchObject({ status: "ok", sessionKey: MAIN });
  });
});

describe("migration", () => {
  it("a list an older build stored reads with the pinner unknown, and the next write keeps it as pins", async () => {
    const listed = (await call(SIBLING, { action: "list" })).details.pins;
    expect(listed).toEqual([
      expect.objectContaining({
        id: "file:m1",
        kind: "file",
        value: "arc/KEEP.md",
        pinnedBy: "unknown",
        pinnedAt: null,
      }),
    ]);

    await call(SIBLING, { action: "add", kind: "text", value: "New note." });
    const entry = row(SIBLING);
    expect(entry?.pinnedFiles).toBeUndefined();
    expect(entry?.pins?.map((pin) => [pin.id, pin.value, pin.by?.sessionKey])).toEqual([
      ["file:m1", "arc/KEEP.md", undefined],
      [expect.stringMatching(/^text:[0-9a-f]{8}$/), "New note.", SIBLING],
    ]);
  });
});

describe("the store", () => {
  it("a pin made mid-run survives the run-end write of the run-start snapshot", async () => {
    const snapshot = row(MANAGER);
    await call(MANAGER, { action: "add", kind: "text", value: "Made mid-run." });
    const { storePath } = resolveGatewaySessionStoreTarget({ cfg, key: MANAGER });
    await SessionStore.upsert(storePath, MANAGER, { ...snapshot, updatedAt: Date.now() } as SessionEntry);

    expect(row(MANAGER)?.pins?.map((pin) => pin.value)).toEqual(["Made mid-run."]);
  });

  // Review of lane D, finding 8: a failed write named a store path.
  it("a write that fails says so plainly, with no raw error or path", async () => {
    vi.spyOn(SessionStore, "update").mockRejectedValueOnce(
      new Error("SQLITE_BUSY: database is locked at /data/state/sessions.db"),
    );
    const result = await call(WORKER, { action: "add", kind: "text", value: "x" });
    expect(result.details).toMatchObject({ status: "error" });
    expect(result.details.error).toContain("could not be saved");
    expect(result.details.error).not.toContain("/data/state");
  });
});

describe("the pins tool's place: every session's, which arc uses", () => {
  it("is loadable by every active agent and in the arc toolset", () => {
    expect(TOOLS_ANY_ACTIVE).toContain(PINS_TOOL_NAME);
    expect(getToolset("arc")?.tools).toContain(PINS_TOOL_NAME);
  });

  it("is never given to a sandboxed or support agent", () => {
    expect(SANDBOX_BUILTINS).not.toContain(PINS_TOOL_NAME);
    expect(SUPPORT_TOOLS).not.toContain(PINS_TOOL_NAME);
  });

  it.each(["main", "coordinator", "worker", "engram", "passthrough", "sandbox"] as const)(
    "is neither force-loaded nor hinted for a %s agent, so its tools array and prompt are unchanged",
    (role) => {
      const tools = getEffectiveToolsConfig(getDefaultConfig(role), role, role === "sandbox");
      expect(tools.forceLoaded).not.toContain(PINS_TOOL_NAME);
      expect(tools.hinted).not.toContain(PINS_TOOL_NAME);
    },
  );
});
