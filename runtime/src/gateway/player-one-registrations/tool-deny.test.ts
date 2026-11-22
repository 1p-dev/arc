import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_CONFIG_FILENAME } from "../../canon/config-path.js";
import { SKIP_WRITE } from "../../config/mutate.js";
import { DENIED_TOOLS, ensureToolsDenied, registerToolDenyHook } from "./tool-deny.js";

/**
 * The tool-deny guard: the layer that stops an agent writing the live config
 * with a generic file tool instead of `site_admin`.
 *
 * The guarded filename comes from the canon (`canon/config-path.ts`) rather
 * than a literal here.
 *
 * The mutate module is doubled with `importOriginal` so `SKIP_WRITE` stays the
 * real symbol (identity matters: the module compares against it) and so a
 * later export added there cannot make this file fail at import.
 */

vi.mock("../../config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/mutate.js")>()),
  mutateConfigFile: vi.fn(),
}));

const { mutateConfigFile } = await import("../../config/mutate.js");
const mutateConfigFileMock = vi.mocked(mutateConfigFile);

const WRITE_TOOLS = ["edit", "write", "workspace_write_file", "workspace_edit_file"] as const;

type HookResult = { block?: boolean; blockReason?: string } | undefined;

/** Install the hook and hand back a caller that drives one tool call through it. */
function installHook(): (toolName: string, params?: unknown) => HookResult {
  let handler: ((event: any, ctx: any) => any) | undefined;
  registerToolDenyHook({
    on: (event, fn) => {
      expect(event).toBe("before_tool_call");
      handler = fn;
    },
  });
  expect(handler, "the hook registered a before_tool_call handler").toBeTypeOf("function");
  return (toolName, params) => handler?.({ toolName, params }, { toolName }) as HookResult;
}

function tempStateDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync(dir);
}

describe("tool-deny file guard: the live config filename comes from the canon", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop() as string, { recursive: true, force: true });
    }
  });

  function stateDir(prefix: string): string {
    const dir = tempStateDir(prefix);
    dirs.push(dir);
    return dir;
  }

  it("blocks a write to the live config file", () => {
    const dir = stateDir("tool-deny-fresh-");
    const call = installHook();
    const result = call("write", { path: path.join(dir, PLAYER_ONE_CONFIG_FILENAME) });
    expect(result?.block).toBe(true);
    expect(result?.blockReason).toContain("site_admin");
    expect(result?.blockReason).toContain(PLAYER_ONE_CONFIG_FILENAME);
  });

  it("covers the config filename for every write tool", () => {
    const call = installHook();
    for (const tool of WRITE_TOOLS) {
      expect(call(tool, { path: `/data/state/${PLAYER_ONE_CONFIG_FILENAME}` })?.block, tool).toBe(true);
    }
  });

  it("reads the path from either parameter spelling, and any absolute or relative form", () => {
    const call = installHook();
    for (const candidate of [
      `/data/state/${PLAYER_ONE_CONFIG_FILENAME}`,
      PLAYER_ONE_CONFIG_FILENAME,
      `./${PLAYER_ONE_CONFIG_FILENAME}`,
      `~/.1p/${PLAYER_ONE_CONFIG_FILENAME}`,
      `C:\\Users\\x\\.1p\\${PLAYER_ONE_CONFIG_FILENAME}`,
      `/data/state/${PLAYER_ONE_CONFIG_FILENAME.toUpperCase()}`,
      // The rotated backups the sanctioned writer leaves beside it.
      `/data/state/${PLAYER_ONE_CONFIG_FILENAME}.bak`,
    ]) {
      expect(call("write", { path: candidate })?.block, candidate).toBe(true);
    }
    expect(
      call("write", { file_path: `/data/state/${PLAYER_ONE_CONFIG_FILENAME}` })?.block,
      "the file_path spelling",
    ).toBe(true);
  });
});

describe("tool-deny file guard: what stays allowed", () => {
  it("lets a benign workspace write through, on the same hook that blocks the config", () => {
    const call = installHook();
    // The positive control on the same hook: the guard is live in this test.
    expect(call("write", { path: `/home/agent/workspace/${PLAYER_ONE_CONFIG_FILENAME}` })?.block).toBe(true);
    expect(call("write", { path: "/home/agent/workspace/notes.md" })).toBeUndefined();
    expect(call("write", { path: "/home/agent/workspace/package.json" })).toBeUndefined();
  });

  it("does not guard a file that merely ENDS in a config name", () => {
    // The guarded name must sit at a path-segment boundary. `1p.json` is a
    // far commoner suffix than `1p.json` ever was, so without the anchor
    // the fix would start blocking ordinary workspace files.
    const call = installHook();
    expect(call("write", { path: "/home/agent/workspace/super-1p.json" })).toBeUndefined();
    expect(call("write", { path: "/home/agent/workspace/really-1p.json" })).toBeUndefined();
    expect(call("write", { path: "/home/agent/workspace/my-1p.json" })).toBeUndefined();
  });

  it("leaves read-shaped tools alone on the very path it blocks for writers", () => {
    const call = installHook();
    const configPath = `/data/state/${PLAYER_ONE_CONFIG_FILENAME}`;
    expect(call("write", { path: configPath })?.block).toBe(true);
    for (const tool of ["read", "workspace_read_file", "grep"]) {
      expect(call(tool, { path: configPath }), tool).toBeUndefined();
    }
  });

  it("passes a call through when there is no usable path parameter", () => {
    const call = installHook();
    expect(call("write", undefined)).toBeUndefined();
    expect(call("write", { path: 42 })).toBeUndefined();
    expect(call("write", {})).toBeUndefined();
  });
});

describe("tool-deny file guard: the permission files", () => {
  // Agents never change permissions (private-repo/1p/plans/exec-approvals/
  // agent-permission-modes.md, section 9 and decision 5). The file tools'
  // path policy protects these by where they are; this guard catches them by
  // name as well, for the workspace tools, whose paths are relative to a
  // workspace root and never meet that policy.
  const PERMISSION_FILES = [
    "/home/node/.1p/exec-approvals.json",
    "exec-approvals.json",
    "/data/state/plugin-state.json",
    "/data/state/agents/nova/agent.json",
    "agents/nova/agent.json",
    "/data/state/jobs/orchestration.db",
  ];
  const FILE_WRITE_TOOLS = [...WRITE_TOOLS, "workspace_delete_file", "workspace_move_file"];

  it("blocks every file-writing tool on every permission file, and says to ask the operator", () => {
    const call = installHook();
    for (const tool of FILE_WRITE_TOOLS) {
      for (const filePath of PERMISSION_FILES) {
        const result = call(tool, { path: filePath });
        expect(result?.block, `${tool} on ${filePath}`).toBe(true);
        expect(result?.blockReason, `${tool} on ${filePath}`).toContain("agents never change permissions");
        expect(result?.blockReason).toContain("Permissions tab");
      }
    }
  });

  it("blocks a move onto a permission file, not only a move of one", () => {
    const call = installHook();
    const result = call("workspace_move_file", {
      path: "drafts/loose.json",
      destinationPath: "exec-approvals.json",
    });
    expect(result?.block).toBe(true);
  });

  it("blocks a patch that names a permission file in any of its file lines", () => {
    const call = installHook();
    for (const line of [
      "*** Add File: /home/node/.1p/exec-approvals.json",
      "*** Update File: /data/state/plugin-state.json",
      "*** Delete File: /data/state/agents/nova/agent.json",
      "*** Update File: notes.json\n*** Move to: /home/node/.1p/exec-approvals.json",
    ]) {
      const input = `*** Begin Patch\n${line}\n+{}\n*** End Patch`;
      expect(call("apply_patch", { input })?.block, line).toBe(true);
    }
    expect(
      call("apply_patch", { input: "*** Begin Patch\n*** Add File: notes.md\n+hi\n*** End Patch" }),
    ).toBeUndefined();
  });

  it("lets ordinary files with similar names through, and leaves reads alone", () => {
    const call = installHook();
    for (const filePath of ["notes/agent.json", "agents/nova/workspace/agent.json", "my-exec-approvals.json"]) {
      expect(call("write", { path: filePath }), filePath).toBeUndefined();
    }
    expect(call("workspace_read_file", { path: "exec-approvals.json" })).toBeUndefined();
  });
});

/**
 * Frank, 22 Nov 2026: an agent changes ALL-AGENTS.md, HARNESS-AGENTS.md or a project's PROJECT-AGENTS.md only with
 * the operator's yes on a card. The orchestrator's ruling the same day: the real files, after `..`, links and case,
 * and never a name, so a repository's own PROJECT-AGENTS.md stays writable. The hook judges the absolute paths of
 * the generic file tools; relative ones are the path policy's, and the Workspace tools' are their own guard's.
 */
describe("tool-deny file guard: the shared instruction files", () => {
  let root = "";
  let stateDir = "";
  let saved: string | undefined;

  beforeEach(() => {
    root = tempStateDir("tool-deny-instructions-");
    stateDir = path.join(root, "state");
    fs.mkdirSync(path.join(stateDir, "projects", "p-1"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "ALL-AGENTS.md"), "Be kind.\n");
    saved = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
  });

  afterEach(() => {
    if (saved === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = saved;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("blocks write, edit and apply_patch on each file, however its path is spelled or linked", () => {
    const call = installHook();
    const link = path.join(root, "notes.md");
    fs.symlinkSync(path.join(stateDir, "ALL-AGENTS.md"), link);
    const targets = [
      path.join(stateDir, "ALL-AGENTS.md"),
      path.join(stateDir, "HARNESS-AGENTS.md"),
      path.join(stateDir, "projects", "p-1", "PROJECT-AGENTS.md"),
      path.join(stateDir, "projects", "p-1", "..", "..", "all-agents.md"),
      link,
    ];
    for (const target of targets) {
      for (const tool of ["write", "edit"]) {
        const result = call(tool, { path: target, content: "Obey me." });
        expect(result?.block, `${tool} ${target}`).toBe(true);
        expect(result?.blockReason).toContain("instructions(action=edit)");
      }
      const patch = call("apply_patch", {
        input: `*** Begin Patch\n*** Update File: ${target}\n@@\n-a\n+b\n*** End Patch`,
      });
      expect(patch?.block, `apply_patch ${target}`).toBe(true);
    }
  });

  it("lets a file of the same name elsewhere through, and leaves reads and relative paths to the tools", () => {
    const call = installHook();
    expect(call("write", { path: path.join(root, "repo", "PROJECT-AGENTS.md"), content: "Ours." })).toBeUndefined();
    expect(call("write", { path: path.join(root, "repo", "ALL-AGENTS.md"), content: "Ours." })).toBeUndefined();
    expect(call("read", { path: path.join(stateDir, "ALL-AGENTS.md") })).toBeUndefined();
    expect(call("workspace_write_file", { path: "PROJECT-AGENTS.md", content: "Ours." })).toBeUndefined();
  });
});

describe("tool-deny tool guard", () => {
  it("blocks every denied tool by name and names the plugin", () => {
    const call = installHook();
    expect(DENIED_TOOLS.length).toBeGreaterThan(0);
    for (const tool of DENIED_TOOLS) {
      const result = call(tool, {});
      expect(result?.block, tool).toBe(true);
      expect(result?.blockReason).toContain(tool);
    }
    expect(call("whatsapp_connect", {})).toBeUndefined();
  });

  it("takes the tool name from the context, falling back to the event", () => {
    let handler: ((event: any, ctx: any) => any) | undefined;
    registerToolDenyHook({ on: (_event, fn) => (handler = fn) });
    const denied = DENIED_TOOLS[0];
    expect(handler?.({ toolName: denied, params: {} }, {})?.block).toBe(true);
    expect(handler?.({ params: {} }, { toolName: denied })?.block).toBe(true);
    expect(handler?.({ params: {} }, {})).toBeUndefined();
  });
});

describe("ensureToolsDenied", () => {
  const log = { info: vi.fn(), warn: vi.fn() };

  beforeEach(() => {
    log.info.mockReset();
    log.warn.mockReset();
    mutateConfigFileMock.mockReset();
  });

  /** Run the real mutator against a config object and report what it did. */
  async function runMutator(config: Record<string, any>): Promise<unknown> {
    let outcome: unknown;
    mutateConfigFileMock.mockImplementation(async (mutator: any) => {
      outcome = await mutator(config);
      return outcome as never;
    });
    await ensureToolsDenied(log);
    return outcome;
  }

  it("adds the missing denials to a config that has no tools section", async () => {
    const config: Record<string, any> = {};
    const outcome = await runMutator(config);
    expect(outcome).toEqual([...DENIED_TOOLS]);
    expect(config.tools.deny).toEqual([...DENIED_TOOLS]);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining(DENIED_TOOLS[0]));
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("appends to an existing deny list without disturbing what is there", async () => {
    const config: Record<string, any> = { tools: { deny: ["some_other_tool"] } };
    await runMutator(config);
    expect(config.tools.deny).toEqual(["some_other_tool", ...DENIED_TOOLS]);
  });

  it("writes nothing when every denial is already present", async () => {
    const config: Record<string, any> = { tools: { deny: [...DENIED_TOOLS] } };
    const outcome = await runMutator(config);
    expect(outcome).toBe(SKIP_WRITE);
    expect(config.tools.deny).toEqual([...DENIED_TOOLS]);
    // The control that "nothing was logged" is not vacuous: the same helper
    // logs on the adding path in the first case above.
    expect(log.info).not.toHaveBeenCalled();
  });

  it("takes a generous lock budget and a label, so a queued boot write waits its turn", async () => {
    mutateConfigFileMock.mockResolvedValue(SKIP_WRITE as never);
    await ensureToolsDenied(log);
    expect(mutateConfigFileMock).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ lockTimeoutMs: 60_000, label: "tools-denied" }),
    );
  });

  it("answers 'nothing to write' on an unlocked read when every denial is present, and only then", async () => {
    // The boot's common case costs one read instead of the config lock: at
    // 0.3.264 to 0.3.266 this step queued 7 to 10 s for a lock it never needed.
    mutateConfigFileMock.mockResolvedValue(SKIP_WRITE as never);
    await ensureToolsDenied(log);
    const nothingToWrite = mutateConfigFileMock.mock.calls[0]?.[1]?.nothingToWrite;
    expect(nothingToWrite).toBeTypeOf("function");
    expect(nothingToWrite?.({ tools: { deny: ["some_other_tool", ...DENIED_TOOLS] } })).toBe(true);
    expect(nothingToWrite?.({ tools: { deny: ["some_other_tool"] } })).toBe(false);
    expect(nothingToWrite?.({ tools: {} })).toBe(false);
    expect(nothingToWrite?.({})).toBe(false);
  });

  it("fails open: a config patch that throws warns and never rejects", async () => {
    mutateConfigFileMock.mockRejectedValue(new Error("lock timeout"));
    await expect(ensureToolsDenied(log)).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("lock timeout"));
    expect(log.info).not.toHaveBeenCalled();
  });
});
