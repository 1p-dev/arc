import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CHUNK 09 SERIES B PIN -- `installLlmCaptureHooks`, which had NO coverage of
 * any kind before this file: nothing in any test tree named the module, the
 * installer, or either hook it owns. It sits on the PER-TURN path (three of the
 * nine hooks the plugin installs). The pins were written against the plugin
 * implementation and only the import line changed when it moved, because every
 * double already named the module the code binds rather than the seam.
 *
 * What is doubled and what is not, deliberately:
 *
 *  - the per-session failure ledger (`agents/memory/turn-failures.ts`) is REAL.
 *    It is a `resolveGlobalSingleton` store with its own reader
 *    (`getRecentFailures`), so a double would only prove the hook called a
 *    function -- the real thing proves what the next prompt build will see.
 *  - the prompt-capture store (`agents/prompt-config/capture.ts`) is REAL, under
 *    a temporary state dir and a real agent registration, so the disk half of
 *    the capture is exercised exactly as production does. Recipe borrowed from
 *    `prompt-capture.test.ts` (chunk 13). The store is gated on
 *    `diagnostics.promptCapture`, so these tests pin the runtime config
 *    snapshot on -- and one describe block below pins what happens with it off,
 *    which is the default every tenant runs.
 *  - `workspaceList`, `emitWorkspaceFilesUpdated` and the turn-timing marks are
 *    doubled AT THE RUNTIME MODULE, not at the seam: the seam re-exports them
 *    with live bindings, so the same double bites before and after the move.
 *    A double aimed at `player-one/plugin-sdk/...` would go inert the moment the
 *    subject stopped being plugin code.
 */

const mocks = vi.hoisted(() => ({
  workspaceList: vi.fn(async () => [] as Array<{ id: string; localPath: string }>),
  emitWorkspaceFilesUpdated: vi.fn(),
  recordLlmInput: vi.fn(),
  recordLlmOutput: vi.fn(),
}));

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceList: mocks.workspaceList,
}));

vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  // importOriginal plus one override: the publishers module carries the whole
  // event surface and a bare factory would blank it for every other importer in
  // this file's graph.
  ...(await importOriginal<Record<string, unknown>>()),
  emitWorkspaceFilesUpdated: mocks.emitWorkspaceFilesUpdated,
}));

vi.mock("../../runtime/src/agents/pi-embedded-runner/turn-timing-hooks.js", async (
  importOriginal,
) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  recordLlmInput: mocks.recordLlmInput,
  recordLlmOutput: mocks.recordLlmOutput,
}));

import {
  captureCacheKey,
  getLlmInputCache,
  loadCaptureFromDisk,
  promptCaptureDir,
} from "../../runtime/src/agents/prompt-config/capture.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../runtime/src/config/io.js";
import {
  clearFailures,
  getRecentFailures,
} from "../../runtime/src/agents/memory/turn-failures.js";
import { installLlmCaptureHooks } from "../../runtime/src/sessions/llm-capture-hooks.js";

const AGENT = "ada";
const SESSION = "agent:ada:main";

let stateDir: string;
let workspace: string;
const savedEnv = new Map<string, string | undefined>();

type Hook = (event: any, ctx: any) => unknown;

/** Install and return the hooks by name, in registration order. */
function install() {
  const registered: Array<{ name: string; handler: Hook }> = [];
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  installLlmCaptureHooks({
    on(name: string, handler: Hook) {
      registered.push({ name, handler });
    },
    logger,
  } as any);
  const byName = (name: string): Hook => {
    const found = registered.find((entry) => entry.name === name);
    if (!found) throw new Error(`hook not registered: ${name}`);
    return found.handler;
  };
  return {
    logger,
    order: registered.map((entry) => entry.name),
    afterToolCall: byName("after_tool_call"),
    llmInput: byName("llm_input"),
    llmOutput: byName("llm_output"),
  };
}

/**
 * Poll for a real fire-and-forget disk write rather than sleeping a guess, for up to `budgetMs` of wall clock. The
 * budget is generous because a passing wait returns as soon as the write lands: on a loaded runner a write took over a
 * second, past the old 200 polls of 5 ms, and the case failed with `null` (build box, 25 Nov 2026). A wait that must
 * see nothing happen passes its own short budget.
 */
async function settled(until: () => boolean | Promise<boolean>, budgetMs = 15_000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (await until()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** How long a case waits to see that nothing was written: the old poll's whole budget. */
const NOTHING_WRITTEN_MS = 1_000;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lane09b-llm-capture-"));
  workspace = path.join(stateDir, "workspaces", AGENT);
  fs.mkdirSync(workspace, { recursive: true });
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "HOME", "USERPROFILE"]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.HOME = stateDir;
  process.env.USERPROFILE = stateDir;
  fs.writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH,
    `${JSON.stringify({ agents: { list: [{ id: AGENT, name: "Ada", workspace }] } }, null, 2)}\n`,
    "utf-8",
  );
  setRuntimeConfigSnapshot({ diagnostics: { promptCapture: true } } as never);
  getLlmInputCache().clear();
  clearFailures(SESSION);
  mocks.workspaceList.mockReset();
  mocks.workspaceList.mockResolvedValue([]);
  mocks.emitWorkspaceFilesUpdated.mockReset();
  mocks.recordLlmInput.mockReset();
  mocks.recordLlmOutput.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  clearRuntimeConfigSnapshot();
  getLlmInputCache().clear();
  clearFailures(SESSION);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("installLlmCaptureHooks registration", () => {
  it("registers exactly three hooks, in this order", () => {
    // The order is the contract this move must not touch: the runner sorts by
    // priority then INSERTION order, and these three carry no priority.
    expect(install().order).toEqual(["after_tool_call", "llm_input", "llm_output"]);
  });
});

describe("after_tool_call: the per-session failure ledger", () => {
  it("records a detected failure under the session key", async () => {
    const { afterToolCall } = install();
    await afterToolCall(
      // `isError: true` summarises from `result`/`content`, NOT from `error`:
      // the flagged path is the runtime's, and the body is what it flagged.
      { toolName: "workspace_write_file", isError: true, result: "EACCES: permission denied" },
      { sessionKey: SESSION },
    );
    const recorded = getRecentFailures(SESSION);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.toolName).toBe("workspace_write_file");
    expect(recorded[0]?.errorSummary).toContain("EACCES");
  });

  it("reads the details envelope, so a RETURNED {status:'error'} is recorded too", async () => {
    // The comment in the hook argues for this: without `details`, a failure the
    // tool RETURNS rather than throws reads as a success here.
    const { afterToolCall } = install();
    await afterToolCall(
      {
        toolName: "hosting",
        result: { details: { status: "error", error: "deploy_rejected" } },
        details: { status: "error", error: "deploy_rejected" },
      },
      { sessionKey: SESSION },
    );
    expect(getRecentFailures(SESSION)).toHaveLength(1);
  });

  it("does NOT record an exploratory failure", async () => {
    // A `not_found` probe is a legitimate outcome; recording it would arm the
    // success-after-failure hint and force a save-the-lesson ceremony on the
    // next successful call.
    const { afterToolCall } = install();
    await afterToolCall(
      { toolName: "workspace_read_file", details: { status: "error", code: "not_found" } },
      { sessionKey: SESSION },
    );
    expect(getRecentFailures(SESSION)).toEqual([]);
  });

  it("does NOT record a completed exit-0 exec whose output contains shell error words", async () => {
    const { afterToolCall } = install();
    await afterToolCall(
      {
        toolName: "exec",
        isError: false,
        result: [{ type: "text", text: "log line: permission denied" }],
        details: { status: "completed", exitCode: 0 },
      },
      { sessionKey: SESSION },
    );
    expect(getRecentFailures(SESSION)).toEqual([]);
  });

  it("clears the ledger on a direct skill save", async () => {
    const { afterToolCall } = install();
    await afterToolCall(
      { toolName: "workspace_write_file", isError: true, result: "boom" },
      { sessionKey: SESSION },
    );
    expect(getRecentFailures(SESSION)).toHaveLength(1);
    // A direct skill save is an `edit` of a SKILL.md (or a
    // `project_skills_admin` update) -- the agent has just written the lesson
    // down, so the ledger that would nag it about the same failure is cleared.
    await afterToolCall(
      { toolName: "edit", params: { path: "/skills/deploy/SKILL.md" } },
      { sessionKey: SESSION },
    );
    expect(getRecentFailures(SESSION)).toEqual([]);
  });

  it("records nothing when the context carries no session key", async () => {
    const { afterToolCall } = install();
    await afterToolCall({ toolName: "write", isError: true, result: "boom" }, {});
    expect(getRecentFailures(SESSION)).toEqual([]);
    // CONTROL: the same event WITH a session key does record, so the empty
    // result above is the guard and not a broken fixture.
    await afterToolCall({ toolName: "write", isError: true, result: "boom" }, { sessionKey: SESSION });
    expect(getRecentFailures(SESSION)).toHaveLength(1);
  });
});

describe("after_tool_call: workspace file events", () => {
  const WORKSPACE_ID = "ws-1";

  function withWorkspace(root: string) {
    mocks.workspaceList.mockResolvedValue([{ id: WORKSPACE_ID, localPath: root }]);
  }

  it("emits workspace.files.updated with the workspace-relative path", async () => {
    const root = path.join(stateDir, "ws");
    fs.mkdirSync(path.join(root, "docs"), { recursive: true });
    withWorkspace(root);
    const { afterToolCall } = install();
    await afterToolCall(
      { toolName: "write", params: { path: path.join(root, "docs", "note.md") } },
      { sessionKey: SESSION },
    );
    expect(mocks.emitWorkspaceFilesUpdated).toHaveBeenCalledWith(WORKSPACE_ID, {
      action: "write",
      origin: "builtin_tool",
      path: "docs/note.md",
    });
  });

  it("omits the path when the write is the workspace root itself", async () => {
    const root = path.join(stateDir, "ws");
    fs.mkdirSync(root, { recursive: true });
    withWorkspace(root);
    const { afterToolCall } = install();
    await afterToolCall({ toolName: "edit", params: { path: root } }, { sessionKey: SESSION });
    expect(mocks.emitWorkspaceFilesUpdated).toHaveBeenCalledWith(WORKSPACE_ID, {
      action: "edit",
      origin: "builtin_tool",
    });
  });

  it("emits nothing for a path outside every workspace", async () => {
    const root = path.join(stateDir, "ws");
    fs.mkdirSync(root, { recursive: true });
    withWorkspace(root);
    const { afterToolCall } = install();
    await afterToolCall(
      { toolName: "write", params: { path: path.join(stateDir, "elsewhere", "x.md") } },
      { sessionKey: SESSION },
    );
    expect(mocks.emitWorkspaceFilesUpdated).not.toHaveBeenCalled();
  });

  it("emits nothing for a sibling path that merely shares the workspace prefix", async () => {
    // `/ws` must not match `/ws-other/...`: the guard is the separator, not
    // startsWith on the bare root.
    const root = path.join(stateDir, "ws");
    fs.mkdirSync(`${root}-other`, { recursive: true });
    withWorkspace(root);
    const { afterToolCall } = install();
    await afterToolCall(
      { toolName: "write", params: { path: path.join(`${root}-other`, "x.md") } },
      { sessionKey: SESSION },
    );
    expect(mocks.emitWorkspaceFilesUpdated).not.toHaveBeenCalled();
  });

  it("emits nothing for a tool outside the write set, even one that writes files", async () => {
    const root = path.join(stateDir, "ws");
    fs.mkdirSync(root, { recursive: true });
    withWorkspace(root);
    const { afterToolCall } = install();
    await afterToolCall(
      { toolName: "apply_diff", params: { path: path.join(root, "x.md") } },
      { sessionKey: SESSION },
    );
    expect(mocks.emitWorkspaceFilesUpdated).not.toHaveBeenCalled();
    expect(mocks.workspaceList).not.toHaveBeenCalled();
  });

  it("accepts the three parameter spellings for the written path", async () => {
    const root = path.join(stateDir, "ws");
    fs.mkdirSync(root, { recursive: true });
    withWorkspace(root);
    const { afterToolCall } = install();
    for (const params of [
      { path: path.join(root, "a.md") },
      { file_path: path.join(root, "b.md") },
      { filePath: path.join(root, "c.md") },
    ]) {
      await afterToolCall({ toolName: "write", params }, { sessionKey: SESSION });
    }
    expect(mocks.emitWorkspaceFilesUpdated).toHaveBeenCalledTimes(3);
  });

  it("caches the workspace list for 30 seconds, then refetches", async () => {
    vi.useFakeTimers();
    const root = path.join(stateDir, "ws");
    fs.mkdirSync(root, { recursive: true });
    withWorkspace(root);
    const { afterToolCall } = install();
    const event = { toolName: "write", params: { path: path.join(root, "a.md") } };
    await afterToolCall(event, { sessionKey: SESSION });
    await afterToolCall(event, { sessionKey: SESSION });
    expect(mocks.workspaceList).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30_001);
    await afterToolCall(event, { sessionKey: SESSION });
    expect(mocks.workspaceList).toHaveBeenCalledTimes(2);
  });

  it("survives a throwing workspace lookup without breaking the hook chain", async () => {
    mocks.workspaceList.mockRejectedValue(new Error("db gone"));
    const { afterToolCall, logger } = install();
    await expect(
      afterToolCall(
        { toolName: "write", params: { path: path.join(stateDir, "ws", "a.md") } },
        { sessionKey: SESSION },
      ),
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("[after_tool_call] error:"));
  });
});

describe("llm_input", () => {
  const event = {
    systemPrompt: "you are Ada",
    prompt: "hello",
    historyMessages: [{}, {}, {}],
    provider: "anthropic",
    model: "claude-opus-4-8",
    imagesCount: 2,
    tools: [{ name: "read", description: "read a file", inputSchema: { type: "object" } }],
  };

  it("marks turn timing BEFORE the capture guards, so a promptless turn still records", async () => {
    const { llmInput } = install();
    await llmInput({}, { agentId: AGENT, sessionKey: SESSION });
    expect(mocks.recordLlmInput).toHaveBeenCalledWith(AGENT, SESSION);
    expect(getLlmInputCache().size).toBe(0);
  });

  it("marks an unknown agent rather than skipping the timing mark", async () => {
    const { llmInput } = install();
    await llmInput(event, {});
    expect(mocks.recordLlmInput).toHaveBeenCalledWith("unknown", "");
  });

  it("stores the capture with the token counts reset to null", async () => {
    const { llmInput } = install();
    await llmInput(event, { agentId: AGENT, sessionKey: SESSION });
    const stored = getLlmInputCache().get(captureCacheKey(AGENT, SESSION));
    expect(stored).toMatchObject({
      systemPrompt: "you are Ada",
      userPrompt: "hello",
      historyCount: 3,
      provider: "anthropic",
      model: "claude-opus-4-8",
      imagesCount: 2,
      sessionKey: SESSION,
      inputTokens: null,
      outputTokens: null,
    });
    expect(stored?.tools).toEqual([
      { name: "read", description: "read a file", schema: { type: "object" } },
    ]);
    expect(typeof stored?.capturedAt).toBe("number");
  });

  it("defaults every optional field rather than storing undefined", async () => {
    const { llmInput } = install();
    await llmInput({ systemPrompt: "s" }, { agentId: AGENT });
    const stored = getLlmInputCache().get(captureCacheKey(AGENT, null));
    expect(stored).toMatchObject({
      userPrompt: "",
      historyCount: 0,
      provider: "",
      model: "",
      imagesCount: 0,
      tools: [],
      sessionKey: null,
    });
  });

  it("writes the capture to disk, where the Observe surface reads it back", async () => {
    const { llmInput } = install();
    await llmInput(event, { agentId: AGENT, sessionKey: SESSION });
    await settled(async () => (await loadCaptureFromDisk(AGENT, SESSION)) !== null);
    expect(await loadCaptureFromDisk(AGENT, SESSION)).toMatchObject({
      systemPrompt: "you are Ada",
      sessionKey: SESSION,
    });
  });
});

describe("llm_output", () => {
  async function capture() {
    const hooks = install();
    await hooks.llmInput(
      { systemPrompt: "you are Ada", prompt: "hello" },
      { agentId: AGENT, sessionKey: SESSION },
    );
    return hooks;
  }

  it("marks turn timing before the usage guards, so a usage-less response still ends the span", async () => {
    const { llmOutput } = await capture();
    llmOutput({}, { agentId: AGENT, sessionKey: SESSION });
    expect(mocks.recordLlmOutput).toHaveBeenCalledWith(AGENT, SESSION);
  });

  it("sums input + cacheRead + cacheWrite onto the cached capture", async () => {
    // The accounting the hook's own comment documents: the DISPLAYED input is
    // the full context the model processed, not just the uncached slice.
    const { llmOutput } = await capture();
    llmOutput(
      { usage: { input: 10, cacheRead: 1_000, cacheWrite: 200, output: 42 } },
      { agentId: AGENT, sessionKey: SESSION },
    );
    expect(getLlmInputCache().get(captureCacheKey(AGENT, SESSION))).toMatchObject({
      inputTokens: 1_210,
      outputTokens: 42,
    });
  });

  it("keeps the previous counts when a bucket is missing rather than zeroing them", async () => {
    const { llmOutput } = await capture();
    llmOutput({ usage: { input: 5 } }, { agentId: AGENT, sessionKey: SESSION });
    llmOutput({ usage: { output: 7 } }, { agentId: AGENT, sessionKey: SESSION });
    expect(getLlmInputCache().get(captureCacheKey(AGENT, SESSION))).toMatchObject({
      inputTokens: 5,
      outputTokens: 7,
    });
  });

  it("does nothing when there is no usage, no agent, or no cached capture", async () => {
    const { llmOutput } = await capture();
    const key = captureCacheKey(AGENT, SESSION);
    llmOutput({}, { agentId: AGENT, sessionKey: SESSION });
    llmOutput({ usage: { input: 9 } }, {});
    llmOutput({ usage: { input: 9 } }, { agentId: "other", sessionKey: SESSION });
    expect(getLlmInputCache().get(key)).toMatchObject({ inputTokens: null, outputTokens: null });
    expect(getLlmInputCache().get(captureCacheKey("other", SESSION))).toBeUndefined();
    // CONTROL: the same call for the captured agent DOES patch, so the three
    // no-ops above mean the guards and not a dead fixture.
    llmOutput({ usage: { input: 9 } }, { agentId: AGENT, sessionKey: SESSION });
    expect(getLlmInputCache().get(key)).toMatchObject({ inputTokens: 9 });
  });

  it("ignores a zero-total usage with no output rather than blanking the capture", async () => {
    const { llmOutput } = await capture();
    llmOutput(
      { usage: { input: 0, cacheRead: 0, cacheWrite: 0 } },
      { agentId: AGENT, sessionKey: SESSION },
    );
    expect(getLlmInputCache().get(captureCacheKey(AGENT, SESSION))).toMatchObject({
      inputTokens: null,
      outputTokens: null,
    });
  });

  it("re-writes the patched capture to disk", async () => {
    const { llmOutput } = await capture();
    await settled(async () => (await loadCaptureFromDisk(AGENT, SESSION)) !== null);
    llmOutput({ usage: { input: 3, cacheRead: 4 } }, { agentId: AGENT, sessionKey: SESSION });
    await settled(async () => (await loadCaptureFromDisk(AGENT, SESSION))?.inputTokens === 7);
    expect(await loadCaptureFromDisk(AGENT, SESSION)).toMatchObject({ inputTokens: 7 });
  });
});

describe("the diagnostics.promptCapture switch on the hook path", () => {
  const event = {
    systemPrompt: "you are Ada",
    prompt: "hello",
    historyMessages: [{}],
    provider: "anthropic",
    model: "claude-opus-4-8",
    tools: [{ name: "read", description: "read a file", inputSchema: { type: "object" } }],
  };

  it("off, llm_input still marks turn timing but captures nothing anywhere", async () => {
    setRuntimeConfigSnapshot({ diagnostics: { promptCapture: false } } as never);
    const { llmInput } = install();
    await llmInput(event, { agentId: AGENT, sessionKey: SESSION });

    // Timing is not part of the capture feature and must survive the switch.
    expect(mocks.recordLlmInput).toHaveBeenCalledWith(AGENT, SESSION);
    expect(getLlmInputCache().size).toBe(0);
    await settled(async () => false, NOTHING_WRITTEN_MS);
    expect(fs.existsSync(promptCaptureDir(AGENT))).toBe(false);
    expect(fs.readdirSync(workspace)).toEqual([]);
  });

  it("CONTROL: the same event with the switch ON captures, so the above is the switch", async () => {
    const { llmInput } = install();
    await llmInput(event, { agentId: AGENT, sessionKey: SESSION });
    expect(getLlmInputCache().size).toBe(1);
    await settled(async () => (await loadCaptureFromDisk(AGENT, SESSION)) !== null);
    expect(await loadCaptureFromDisk(AGENT, SESSION)).toMatchObject({ systemPrompt: "you are Ada" });
  });

  it("off, llm_output marks timing and patches nothing", async () => {
    // Capture the turn with the switch on, then turn it off mid-flight: the
    // operator can flip the config between the request and the response, and
    // the patch must not be what re-creates a file the sweep just deleted.
    const hooks = install();
    await hooks.llmInput(event, { agentId: AGENT, sessionKey: SESSION });
    await settled(async () => (await loadCaptureFromDisk(AGENT, SESSION)) !== null);
    fs.rmSync(promptCaptureDir(AGENT), { recursive: true, force: true });

    setRuntimeConfigSnapshot({ diagnostics: { promptCapture: false } } as never);
    hooks.llmOutput({ usage: { input: 3, cacheRead: 4 } }, { agentId: AGENT, sessionKey: SESSION });
    expect(mocks.recordLlmOutput).toHaveBeenCalledWith(AGENT, SESSION);
    await settled(async () => false, NOTHING_WRITTEN_MS);
    expect(fs.existsSync(promptCaptureDir(AGENT))).toBe(false);
  });
});
