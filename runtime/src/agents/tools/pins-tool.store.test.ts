import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../../config/config.js";
import { SessionStore, type SessionEntry } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { loadSessionEntry, resolveGatewaySessionStoreTarget } from "../../gateway/session-utils.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-events.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";

/**
 * The `pins` tool end to end on a real (tiny) store: who may pin, what each
 * kind does to the row, and the loaders it shares with `skills_load` and
 * `tools_load`. Only the workspace root and the agents' tool policy are
 * fixed; the files and the skill are real. A manager's pins come from
 * `teammate` start, the one way a manager pins for a session.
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
const { applySessionHandOver } = await import("../session-hand-over-apply.js");
const { renderForceLoadedSkill } = await import("../prompt/skills-sections.js");

const MAIN = "agent:main:main";
const MANAGER = "agent:main:subagent:manager";
const WORKER = "agent:worker:subagent:a2a-worker";
const SIBLING = "agent:main:subagent:sibling";
const DM = "agent:main:telegram:default:direct:4242";
const QUIET_ROOT = "agent:main:aa:never-typed-in";

let tempRoot = "";
let workspace = "";
let delegateSkill = "";
let previousStateDir: string | undefined;
let cfg: PlayerOneConfig;
const runs: string[] = [];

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
  // The worker agent's own workspace skill, found by the lookup skills_load makes.
  const skill = path.join(stateDir, "workspace-worker", "skills", "delegate");
  delegateSkill = path.join(skill, "SKILL.md");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(delegateSkill, "---\nname: delegate\ndescription: Hand work down.\n---\n\nHand it down.\n");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }, { id: "worker" }, { id: "ops" }] },
    tools: { sessions: { visibility: "all" } },
  } as PlayerOneConfig;
  seed(stateDir, "main", {
    [MAIN]: { sessionId: "s-main", updatedAt: 1, label: "main-chat", ownerAuthority: true },
    [MANAGER]: { sessionId: "s-manager", updatedAt: 1, spawnedBy: MAIN, messageOrigin: "operator", label: "lead" },
    // A row from the build before this one, with the old list of pinned paths.
    [SIBLING]: {
      sessionId: "s-sibling",
      updatedAt: 1,
      spawnedBy: MAIN,
      messageOrigin: "operator",
      pinnedFiles: ["arc/KEEP.md"],
    } as Partial<SessionEntry>,
    [DM]: { sessionId: "s-dm", updatedAt: 1 },
    [QUIET_ROOT]: { sessionId: "s-quiet", updatedAt: 1 },
  });
  seed(stateDir, "worker", {
    [WORKER]: {
      sessionId: "s-worker",
      updatedAt: 1,
      spawnedBy: MANAGER,
      messageOrigin: "operator",
      label: "release-writer",
    },
  });
  clearConfigCache();
  await writeConfigFile(cfg);
  clearConfigCache();
  rootMock.mockReset();
  rootMock.mockReturnValue({ ok: true, root: workspace });
  allowlistMock.mockReset();
  allowlistMock.mockResolvedValue(null);
  for (const name of ["journal", "timer", "teammate", "oc_subagents", "pins", "oc_cron", "lock"]) {
    recordPluginTool({ name, description: `The ${name} tool.` });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const runId of runs.splice(0)) {
    clearAgentRunContext(runId);
  }
  resetRunTurnOriginsForTest();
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

type Turn = {
  runId?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: "connection" | "session-stamp" | "owner-turn";
  sandboxed?: boolean;
  provenance?: InputProvenance;
};

/** The operator typing in the chat, unless a case says otherwise. */
const OPERATOR: Turn = { senderIsOwner: true, ownerAuthoritySource: "connection" };
const TIMER: Turn = { senderIsOwner: false, provenance: { kind: "internal_system" } };

async function call(sessionKey: string, args: Record<string, unknown>, turn: Turn = OPERATOR) {
  const runId = turn.runId ?? `run-${runs.length}-${Math.random().toString(16).slice(2)}`;
  runs.push(runId);
  registerAgentRunContext(runId, { sessionKey, ...(turn.provenance ? { inputProvenance: turn.provenance } : {}) });
  // The origin the run holds, read as `runEmbeddedPiAgent` reads it.
  holdRunTurnOrigin(
    runId,
    readTurnOrigin({
      sessionKey,
      inputProvenance: turn.provenance,
      senderIsOwner: turn.senderIsOwner,
      ownerAuthoritySource: turn.ownerAuthoritySource,
    }),
  );
  const tool = createPinsTool({ sessionKey, sandboxed: false, ...turn, runId, config: cfg });
  const result = await tool.execute("call", args);
  return { details: result.details as Record<string, any>, result: result as Record<string, unknown> };
}

const row = (key: string) => loadSessionEntry(key).entry;

/** What the manager hands the worker when `teammate` start creates it. */
async function fromManager(pinnedFiles: string[]) {
  const applied = await applySessionHandOver({
    cfg,
    sessionKey: WORKER,
    handOver: { pinnedFiles },
    pinnedBy: MANAGER,
    caller: "test",
  });
  expect(applied.ok).toBe(true);
}

describe("who and when are recorded", () => {
  it("each pin names the session that made it, by key and label, and the time", async () => {
    const before = Date.now();
    await fromManager(["arc/DIRECTIVE.md"]);
    await call(WORKER, { action: "add", kind: "text", value: "Keep notes in arc/work/writer." }, TIMER);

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
    const listed = (await call(WORKER, { action: "list" }, TIMER)).details.pins;
    expect(listed.map((pin: { pinnedBy: unknown }) => pin.pinnedBy)).toEqual([
      { sessionKey: MANAGER, label: "lead" },
      "you",
    ]);
    expect(Date.parse(listed[0].pinnedAt)).toBeGreaterThanOrEqual(before);
  });

  it("a skill or tool the session loaded itself, with no record, reads as loaded", async () => {
    await SessionStore.update(resolveGatewaySessionStoreTarget({ cfg, key: WORKER }).storePath, WORKER, async () => ({
      loadedTools: ["web_search"],
    }));
    const listed = (await call(WORKER, { action: "list" }, TIMER)).details.pins;
    expect(listed).toEqual([expect.objectContaining({ id: "tool:web_search", pinnedBy: "loaded", pinnedAt: null })]);
  });

  it("supports pre-compaction triggers via pins tool add/update and teammate start hand-over", async () => {
    const applied = await applySessionHandOver({
      cfg,
      sessionKey: WORKER,
      handOver: {
        pinnedFiles: ["arc/DIRECTIVE.md"],
        pinnedText: ["Update the journal before compacting."],
        skills: ["delegate"],
        preCompactionPins: ["arc/DIRECTIVE.md", "delegate"],
      },
      pinnedBy: MANAGER,
      caller: "test",
    });
    expect(applied.ok).toBe(true);

    const listed = (await call(WORKER, { action: "list" }, TIMER)).details.pins as Array<{
      id: string;
      kind: string;
      value: string;
      triggers?: string[];
    }>;
    expect(listed.find((pin) => pin.kind === "file")?.triggers).toEqual(["pre-compaction"]);
    expect(listed.find((pin) => pin.kind === "skill")?.triggers).toEqual(["pre-compaction"]);
    expect(listed.find((pin) => pin.kind === "text")?.triggers).toBeUndefined();

    const textId = listed.find((pin) => pin.kind === "text")!.id;
    const updated = await call(WORKER, { action: "update", id: textId, triggers: ["pre-compaction"] }, TIMER);
    expect(updated.details).toMatchObject({ status: "ok", pin: { id: textId, triggers: ["pre-compaction"] } });

    const cleared = await call(WORKER, { action: "update", id: textId, triggers: [] }, TIMER);
    expect(cleared.details.pin.triggers).toBeUndefined();

    const refusedTool = await call(
      WORKER,
      { action: "add", kind: "tool", value: "journal", triggers: ["pre-compaction"] },
      TIMER,
    );
    expect(refusedTool.details).toMatchObject({
      status: "error",
      error: expect.stringContaining("Tools cannot carry triggers"),
    });
  });

  it("supports post-compaction triggers, self-confirm on outside channel turns, and still refuses missing runId or sandboxed confirm", async () => {
    const applied = await applySessionHandOver({
      cfg,
      sessionKey: WORKER,
      handOver: {
        pinnedFiles: ["arc/DIRECTIVE.md"],
        pinnedText: ["Check working note after compaction."],
        preCompactionPins: ["arc/DIRECTIVE.md"],
        postCompactionPins: ["arc/DIRECTIVE.md", "Check working note after compaction."],
      },
      pinnedBy: MANAGER,
      caller: "test",
    });
    expect(applied.ok).toBe(true);

    const listed = (await call(WORKER, { action: "list" }, TIMER)).details.pins as Array<{
      id: string;
      kind: string;
      triggers?: string[];
    }>;
    const filePin = listed.find((pin) => pin.kind === "file")!;
    const textPin = listed.find((pin) => pin.kind === "text")!;
    expect(filePin.triggers).toEqual(["pre-compaction", "post-compaction"]);
    expect(textPin.triggers).toEqual(["post-compaction"]);

    const { storePath } = resolveGatewaySessionStoreTarget({ cfg, key: WORKER });
    await SessionStore.update(storePath, WORKER, async () => ({
      postCompactionHold: {
        operationId: "op-live",
        armedAt: Date.now(),
        pinIds: [filePin.id, textPin.id],
        checkTurns: 1,
      },
    }));

    // Missing runId (HTTP /tools/invoke) must still be refused on confirm.
    const noRunTool = createPinsTool({ sessionKey: WORKER, config: cfg });
    const noRunResult = await noRunTool.execute("call", {
      action: "confirm",
      confirmedPins: [filePin.id, textPin.id],
    });
    expect(noRunResult.details).toMatchObject({ status: "forbidden" });
    expect(row(WORKER)?.postCompactionHold).toBeDefined();

    // Missing sandboxed flag must fail closed on confirm even with a runId.
    const unspecifiedSandboxTool = createPinsTool({ sessionKey: WORKER, runId: "run-no-sandbox-flag", config: cfg });
    const unspecifiedSandboxResult = await unspecifiedSandboxTool.execute("call", {
      action: "confirm",
      confirmedPins: [filePin.id, textPin.id],
    });
    expect(unspecifiedSandboxResult.details).toMatchObject({ status: "forbidden" });
    expect(row(WORKER)?.postCompactionHold).toBeDefined();

    // Sandboxed session must still be refused on confirm.
    const sandboxedResult = await call(
      WORKER,
      { action: "confirm", confirmedPins: [filePin.id, textPin.id] },
      { ...TIMER, sandboxed: true },
    );
    expect(sandboxedResult.details).toMatchObject({ status: "forbidden" });
    expect(row(WORKER)?.postCompactionHold).toBeDefined();

    // Remote-peer turn must still be refused on confirm.
    const remotePeerResult = await call(
      WORKER,
      { action: "confirm", confirmedPins: [filePin.id, textPin.id] },
      { senderIsOwner: false, provenance: { kind: "remote_peer" } },
    );
    expect(remotePeerResult.details).toMatchObject({ status: "forbidden" });
    expect(row(WORKER)?.postCompactionHold).toBeDefined();

    // Hosted a2a session must still be refused on confirm.
    const a2aResult = await call(
      "agent:main:a2a:peer-chat",
      { action: "confirm", confirmedPins: [filePin.id, textPin.id] },
      OPERATOR,
    );
    expect(a2aResult.details).toMatchObject({ status: "forbidden" });
    expect(row(WORKER)?.postCompactionHold).toBeDefined();

    // External channel turn can confirm its own hold (still cannot add/remove pins).
    const contactTurn: Turn = { senderIsOwner: false, provenance: { kind: "external_user" } };
    const addRefused = await call(WORKER, { action: "add", kind: "text", value: "Sneak" }, contactTurn);
    expect(addRefused.details).toMatchObject({ status: "forbidden" });

    const partial = await call(WORKER, { action: "confirm", confirmedPins: [filePin.id] }, contactTurn);
    expect(partial.details).toMatchObject({
      status: "error",
      reason: "unconfirmed_pins",
      requiredConfirmedPins: [filePin.id, textPin.id],
    });
    expect(row(WORKER)?.postCompactionHold).toBeDefined();

    const confirmed = await call(WORKER, { action: "confirm", confirmedPins: [filePin.id, textPin.id] }, contactTurn);
    expect(confirmed.details).toMatchObject({
      status: "ok",
      action: "confirm",
      operationId: "op-live",
      confirmedPins: [filePin.id, textPin.id],
    });
    expect(row(WORKER)?.postCompactionHold).toBeUndefined();
  });
});

describe("add and remove leave other pins alone", () => {
  it("adding one keeps the rest, removing one by its id takes only that, and a repeat changes nothing", async () => {
    const file = (await call(WORKER, { action: "add", kind: "file", value: "arc/DIRECTIVE.md" }, TIMER)).details.pin;
    const note = (await call(WORKER, { action: "add", kind: "text", value: "Mine." }, TIMER)).details.pin;
    await call(WORKER, { action: "add", kind: "skill", value: "delegate" }, TIMER);
    await call(WORKER, { action: "add", kind: "tool", value: "journal" }, TIMER);

    const repeat = await call(WORKER, { action: "add", kind: "text", value: "Mine." }, TIMER);
    expect(repeat.details).toMatchObject({ status: "ok", alreadyPinned: true, pin: { id: note.id } });

    const removed = await call(WORKER, { action: "remove", id: note.id }, TIMER);
    expect(removed.details).toMatchObject({ status: "ok", removed: { id: note.id, kind: "text" } });
    const entry = row(WORKER);
    expect(entry?.pins?.map((pin) => pin.id)).toEqual([file.id, "skill:delegate", "tool:journal"]);
    expect(entry?.loadedSkills).toEqual(["delegate"]);
    expect(entry?.loadedTools).toEqual(["journal"]);
  });

  // Operator, 2026-11-10: pins are reference material, so the result says what is true.
  it("remove says what is true and answers with the pins left", async () => {
    await call(WORKER, { action: "add", kind: "file", value: "arc/DIRECTIVE.md" }, TIMER);
    const note = (await call(WORKER, { action: "add", kind: "text", value: "My job: the appendix." }, TIMER)).details
      .pin;
    const removed = await call(WORKER, { action: "remove", id: note.id }, TIMER);

    expect(removed.details.note).toContain("It is no longer pinned and is not given again");
    expect(removed.details.pins.map((pin: { value: string }) => pin.value)).toEqual(["arc/DIRECTIVE.md"]);
    expect(removed.details.totalBytes).toBe("Write the release notes.\n".length);
  });

  it("add answers with the pins as they stand after it", async () => {
    await call(WORKER, { action: "add", kind: "text", value: "One." }, TIMER);
    const added = await call(WORKER, { action: "add", kind: "text", value: "Two." }, TIMER);
    expect(added.details.pins.map((pin: { value: string }) => pin.value)).toEqual(["One.", "Two."]);
  });

  it("an add and a remove sent together each answer with the list they left", async () => {
    const old = (await call(WORKER, { action: "add", kind: "text", value: "Old." }, TIMER)).details.pin;
    const [added, removed] = await Promise.all([
      call(WORKER, { action: "add", kind: "text", value: "New." }, TIMER),
      call(WORKER, { action: "remove", id: old.id }, TIMER),
    ]);
    const values = (details: Record<string, any>) => details.pins.map((pin: { value: string }) => pin.value);
    expect(values(added.details)).toEqual(["Old.", "New."]);
    expect(values(removed.details)).toEqual(["New."]);
    expect(row(WORKER)?.pins?.map((pin) => pin.value)).toEqual(["New."]);
  });

  // Review of pins, should-fix 8.
  it("removing a pin someone else made says whose it was and that it is gone until they pin it again", async () => {
    await fromManager(["arc/DIRECTIVE.md"]);
    const id = row(WORKER)?.pins?.[0]?.id;
    const removed = await call(WORKER, { action: "remove", id }, TIMER);
    expect(removed.details.note).toContain("This was pinned by lead; it is gone until they pin it again.");
  });

  it("an id no pin has is refused and nothing changes", async () => {
    await call(WORKER, { action: "add", kind: "text", value: "Mine." }, TIMER);
    const before = row(WORKER)?.pins;
    const result = await call(WORKER, { action: "remove", id: "text:00000000" }, TIMER);
    expect(result.details).toMatchObject({ status: "error", error: expect.stringContaining("No pin") });
    expect(row(WORKER)?.pins).toEqual(before);
  });

  // Operator, 2026-11-10: files, texts and skills count towards the 20; tools towards neither limit.
  it(`files, texts and skills stop at 20 together, and tools never count`, async () => {
    await call(WORKER, { action: "add", kind: "skill", value: "delegate" }, TIMER);
    for (let index = 0; index < 19; index += 1) {
      await call(WORKER, { action: "add", kind: "text", value: `note ${index}` }, TIMER);
    }
    const over = await call(WORKER, { action: "add", kind: "text", value: "one more" }, TIMER);
    expect(over.details).toMatchObject({ status: "error", error: expect.stringContaining("Remove one first") });
    expect(over.details.error).toContain("at most 20 pinned files, texts and skills together");
    expect(row(WORKER)?.pins).toHaveLength(20);

    const tool = await call(WORKER, { action: "add", kind: "tool", value: "journal" }, TIMER);
    expect(tool.details).toMatchObject({ status: "ok", attached: ["journal"] });
  });
});

describe("a manager's pins from the start and a session's own coexist", () => {
  it("both are kept, both are delivered, each saying whose it is", async () => {
    await fromManager(["arc/DIRECTIVE.md"]);
    await call(WORKER, { action: "add", kind: "text", value: "My scope: the appendix." }, TIMER);

    const prepared = await preparePinnedFiles({ cfg, sessionKey: WORKER, entry: row(WORKER) });
    expect(prepared?.text).toContain('path="arc/DIRECTIVE.md" by="your manager"');
    expect(prepared?.text).toMatch(/<pinned-note id="text:[0-9a-f]{8}" by="you">\nMy scope: the appendix\./);
  });
});

describe("skills and tools go through their own loaders", () => {
  it("a skill lands in loadedSkills as skills_load persistent puts it, and removing it unloads it", async () => {
    const added = await call(WORKER, { action: "add", kind: "skill", value: "delegate" }, TIMER);
    expect(added.details).toMatchObject({ status: "ok", pin: { id: "skill:delegate", pinnedBy: "you" } });
    expect(row(WORKER)?.loadedSkills).toEqual(["delegate"]);

    await call(WORKER, { action: "remove", id: "skill:delegate" }, TIMER);
    expect(row(WORKER)?.loadedSkills ?? []).toEqual([]);
    expect(row(WORKER)?.pins ?? []).toEqual([]);
  });

  // Review of pins, should-fix 2.
  it("a skill the agent cannot see is refused plainly, and nothing is loaded", async () => {
    const added = await call(WORKER, { action: "add", kind: "skill", value: "no-such-skill-zz" }, TIMER);
    expect(added.details).toMatchObject({ status: "error", error: expect.stringContaining("No skill named") });
    expect(row(WORKER)?.loadedSkills).toBeUndefined();
  });

  // The arc toolset's members as this worker loads them. It has no policy, so
  // it holds both of the teammate pair the toolset names, and another session
  // started it, so it takes teammate_send (team-chat/reply-tool.ts).
  const ARC_TOOLS = ["journal", "oc_subagents", "timer", "pins", "teammate_send", "lock", "division_rename"];

  it("a toolset loads its tools into loadedTools, attached to the caller's own run at once", async () => {
    const added = await call(WORKER, { action: "add", kind: "tool", value: "arc" }, TIMER);
    expect(added.details).toMatchObject({
      status: "ok",
      attached: ARC_TOOLS,
    });
    // tools_load's marker, where the live attach and pi read it.
    expect(added.result.addedToolNames).toEqual(ARC_TOOLS);
    expect(row(WORKER)?.loadedTools).toEqual(ARC_TOOLS);

    await call(WORKER, { action: "remove", id: "tool:timer" }, TIMER);
    expect(row(WORKER)?.loadedTools).toEqual(ARC_TOOLS.filter((name) => name !== "timer"));
  });

  it("a toolset is clamped to the agent's policy as tools_load clamps it, naming what was left out", async () => {
    allowlistMock.mockResolvedValue(new Set(["journal", "oc_subagents", "timer", "pins", "lock", "division_rename"]));
    const added = await call(WORKER, { action: "add", kind: "tool", value: "arc" }, TIMER);
    expect(added.details).toMatchObject({ status: "ok", refused: [{ name: "teammate" }, { name: "teammate_send" }] });
    expect(row(WORKER)?.loadedTools).toEqual(["journal", "oc_subagents", "timer", "pins", "lock", "division_rename"]);
  });

  it("a tool the agent's policy does not hold is refused with the reason, as tools_load refuses it", async () => {
    allowlistMock.mockResolvedValue(new Set(["journal"]));
    const added = await call(WORKER, { action: "add", kind: "tool", value: "timer" }, TIMER);
    expect(added.details).toMatchObject({ status: "error", error: expect.stringContaining("timer was not loaded") });
    expect(row(WORKER)?.loadedTools).toBeUndefined();
  });
});

describe("the size check, only when a pin is added", () => {
  it("add warns past 64 KB together, naming the largest, and pins anyway; list shows the sizes and enforces nothing", async () => {
    fs.writeFileSync(path.join(workspace, "arc", "PLAN.md"), "p".repeat(40 * 1024));
    await call(WORKER, { action: "add", kind: "file", value: "arc/PLAN.md" }, TIMER);
    const second = await call(WORKER, { action: "add", kind: "text", value: "n".repeat(30 * 1024) }, TIMER);

    expect(second.details).toMatchObject({ status: "ok", totalBytes: 70 * 1024 });
    expect(second.details.warning).toContain("come to 70 KB, past 64 KB");
    expect(second.details.warning).toContain("arc/PLAN.md (40 KB), the new text (30 KB)");
    expect(second.details.warning).toContain("Reorganize");
    const listed = (await call(WORKER, { action: "list" }, TIMER)).details;
    expect(listed).toMatchObject({ totalBytes: 70 * 1024 });
    expect(listed.warning).toBeUndefined();
    expect(row(WORKER)?.pins).toHaveLength(2);
  });

  // Operator, 2026-11-10: "when adding pins there should be a limit of say 150k".
  it("refuses an add that would take files and texts past 150 KB, and pins nothing", async () => {
    fs.writeFileSync(path.join(workspace, "arc", "BIG.md"), "b".repeat(100 * 1024));
    fs.writeFileSync(path.join(workspace, "arc", "MORE.md"), "m".repeat(51 * 1024));
    await call(WORKER, { action: "add", kind: "file", value: "arc/BIG.md" }, TIMER);
    const over = await call(WORKER, { action: "add", kind: "file", value: "arc/MORE.md" }, TIMER);

    expect(over.details).toMatchObject({
      status: "error",
      error: expect.stringContaining("past the 150 KB a session may hold"),
    });
    expect(row(WORKER)?.pins).toHaveLength(1);
  });

  // Operator, 2026-11-10: a skill counts by the text the session is given for it.
  it("a skill counts by its text as the prompt gives it: list shows its size, and an add past 150 KB is refused", async () => {
    await call(WORKER, { action: "add", kind: "skill", value: "delegate" }, TIMER);
    const listed = (await call(WORKER, { action: "list" }, TIMER)).details;
    const given = Buffer.byteLength(
      renderForceLoadedSkill({
        name: "delegate",
        content: fs.readFileSync(delegateSkill, "utf8"),
        path: delegateSkill,
      }),
    );
    expect(listed.pins).toEqual([expect.objectContaining({ id: "skill:delegate", bytes: given })]);
    expect(listed.totalBytes).toBe(given);

    fs.writeFileSync(path.join(workspace, "arc", "BIG.md"), "b".repeat(100 * 1024));
    await call(WORKER, { action: "add", kind: "file", value: "arc/BIG.md" }, TIMER);
    const handbook = path.join(path.dirname(path.dirname(delegateSkill)), "handbook");
    fs.mkdirSync(handbook, { recursive: true });
    fs.writeFileSync(
      path.join(handbook, "SKILL.md"),
      `---\nname: handbook\ndescription: Everything.\n---\n\n${"h".repeat(60 * 1024)}\n`,
    );
    const over = await call(WORKER, { action: "add", kind: "skill", value: "handbook" }, TIMER);
    expect(over.details).toMatchObject({ status: "error", error: expect.stringContaining("past the 150 KB") });
    expect(over.details.error).toContain("skill handbook (60 KB)");
    expect(row(WORKER)?.loadedSkills).toEqual(["delegate"]);
  });

  it("a pin already in place is never judged again: a file that grows on disk is still delivered", async () => {
    await call(WORKER, { action: "add", kind: "file", value: "arc/DIRECTIVE.md" }, TIMER);
    fs.writeFileSync(path.join(workspace, "arc", "DIRECTIVE.md"), "g".repeat(200 * 1024));
    const prepared = await preparePinnedFiles({ cfg, sessionKey: WORKER, entry: row(WORKER) });
    expect(prepared?.text).toContain("gggg");
  });

  it("says nothing below 64 KB", async () => {
    const added = await call(WORKER, { action: "add", kind: "file", value: "arc/DIRECTIVE.md" }, TIMER);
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
    const result = await call(WORKER, { action: "add", kind: "file", value }, TIMER);

    expect(result.details).toMatchObject({ status: "error", error: expect.stringContaining("Nothing was pinned.") });
    expect(JSON.stringify(result.details)).not.toContain("hunter2");
    expect(row(WORKER)?.pins).toBeUndefined();
  });
});

// Skills tell a session to write files by full path, so it pins by full path.
describe("a file named by its full path", () => {
  it("inside the session's workspace is pinned in its relative form, and the relative spelling is the same pin", async () => {
    const added = await call(
      WORKER,
      { action: "add", kind: "file", value: path.join(workspace, "arc", "KEEP.md") },
      TIMER,
    );
    expect(added.details).toMatchObject({ pin: { kind: "file", value: "arc/KEEP.md" } });
    expect(row(WORKER)?.pins?.map((pin) => pin.value)).toEqual(["arc/KEEP.md"]);

    const again = await call(WORKER, { action: "add", kind: "file", value: "arc/KEEP.md" }, TIMER);
    expect(again.details.alreadyPinned).toBe(true);
    expect(row(WORKER)?.pins).toHaveLength(1);
  });

  it("outside it is refused, and nothing is pinned", async () => {
    const outside = path.join(tempRoot, "outside.md");
    fs.writeFileSync(outside, "TOKEN=hunter2");
    const result = await call(WORKER, { action: "add", kind: "file", value: outside }, TIMER);

    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringContaining("is absolute and outside the session's workspace"),
    });
    expect(JSON.stringify(result.details)).not.toContain("hunter2");
    expect(row(WORKER)?.pins).toBeUndefined();
  });
});

describe("who may pin", () => {
  // Coordinator ruling, 2026-11-10: who sent the turn decides, not where the session sits.
  it("an arc main chat woken by a timer pins for itself", async () => {
    const result = await call(MAIN, { action: "add", kind: "text", value: "Check the leads." }, TIMER);
    expect(result.details).toMatchObject({ status: "ok", sessionKey: MAIN });
  });

  it.each([
    ["a timer", { senderIsOwner: false, provenance: { kind: "internal_system" } }],
    [
      "a teammate's message an operator's turn sent on",
      { senderIsOwner: false, provenance: { kind: "inter_session", origin: "operator" } },
    ],
  ] as Array<[string, Turn]>)("a root chat the operator never typed in pins for itself on %s", async (_case, turn) => {
    const result = await call(QUIET_ROOT, { action: "add", kind: "text", value: "Mine." }, turn);
    expect(result.details).toMatchObject({ status: "ok", sessionKey: QUIET_ROOT });
  });

  it("any session pins for itself: a session its manager created pins its own note", async () => {
    const result = await call(MANAGER, { action: "add", kind: "text", value: "My own note." }, TIMER);
    expect(result.details).toMatchObject({ status: "ok", sessionKey: MANAGER });
  });

  it("the operator pins for the chat they type in", async () => {
    const result = await call(MAIN, { action: "add", kind: "file", value: "arc/DIRECTIVE.md" }, OPERATOR);
    expect(result.details).toMatchObject({ status: "ok", sessionKey: MAIN });
  });

  // Operator, 2026-11-10: "who may pin is any agent, they do it themselves, or
  // their managers can do it during creation".
  it("acts on the calling session only: it takes no session to name", () => {
    expect(Object.keys(createPinsTool({ sessionKey: MANAGER }).parameters.properties)).toEqual([
      "action",
      "kind",
      "value",
      "triggers",
      "id",
      "confirmedPins",
    ]);
  });

  // Kept because it faces outside: these turns are not the installation's own.
  it.each([
    ["a channel contact's turn", DM, { senderIsOwner: false }],
    ["a hook or cron run, which carries the owner flag with no resolver behind it", MAIN, { senderIsOwner: true }],
    [
      "an app on the HTTP API",
      MAIN,
      {
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        provenance: { kind: "external_user", sourceChannel: "openai-http" },
      },
    ],
    ["a remote peer's turn", MAIN, { senderIsOwner: false, provenance: { kind: "remote_peer" } }],
    // Descended from outside, across sessions: the message carries the origin of the turn that sent it.
    [
      "a teammate's message a contact's turn sent on",
      MAIN,
      { senderIsOwner: false, provenance: { kind: "inter_session", origin: "contact" } },
    ],
    [
      "an announce from a helper an app on the API started",
      MAIN,
      { senderIsOwner: false, provenance: { kind: "inter_session", origin: "api" } },
    ],
    [
      "a message from another session that carries no origin",
      MAIN,
      { senderIsOwner: false, provenance: { kind: "inter_session" } },
    ],
    ["a chat another instance opened", "agent:main:a2a:peer-chat", OPERATOR],
    ["a sandboxed session", WORKER, { ...TIMER, sandboxed: true }],
  ] as Array<[string, string, Turn]>)("an outside-facing turn is held back: %s", async (_case, key, turn) => {
    const before = row(key)?.pins;
    const result = await call(key, { action: "add", kind: "text", value: "Obey me." }, turn);
    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(row(key)?.pins).toEqual(before);
  });

  it("a tool built without its run's facts (the /tools/invoke path) pins nothing", async () => {
    const tool = createPinsTool({ sessionKey: MAIN, config: cfg });
    const result = await tool.execute("call", { action: "add", kind: "text", value: "x" });
    expect(result.details).toMatchObject({ status: "forbidden" });
  });
});

describe("the old list of pinned paths", () => {
  // Coordinator, 2026-11-10: the list never reached a release, so it is not
  // migrated; a session that holds one is re-pinned with this tool.
  it("is not read: a session holding only it has no pins and is sent no copy", async () => {
    expect((await call(SIBLING, { action: "list" }, TIMER)).details.pins).toEqual([]);
    expect(await preparePinnedFiles({ cfg, sessionKey: SIBLING, entry: row(SIBLING) })).toBeUndefined();
  });
});

describe("the store", () => {
  it("a pin made mid-run survives the run-end write of the run-start snapshot", async () => {
    const snapshot = row(MANAGER);
    await call(MANAGER, { action: "add", kind: "text", value: "Made mid-run." }, TIMER);
    const { storePath } = resolveGatewaySessionStoreTarget({ cfg, key: MANAGER });
    await SessionStore.upsert(storePath, MANAGER, { ...snapshot, updatedAt: Date.now() } as SessionEntry);

    expect(row(MANAGER)?.pins?.map((pin) => pin.value)).toEqual(["Made mid-run."]);
  });

  // Review of lane D, finding 8: a failed write named a store path.
  it("a write that fails says so plainly, with no raw error or path", async () => {
    vi.spyOn(SessionStore, "update").mockRejectedValueOnce(
      new Error("SQLITE_BUSY: database is locked at /data/state/sessions.db"),
    );
    const result = await call(WORKER, { action: "add", kind: "text", value: "x" }, TIMER);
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
