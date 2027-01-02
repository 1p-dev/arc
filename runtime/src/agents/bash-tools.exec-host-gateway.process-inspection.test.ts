// The gateway half of the process-inspection grant.
//
// The detector decides what the shape is; this decides what happens to it. The
// facts that matter to an operator: an agent without the grant is refused once
// and asks once, an agent with the grant simply runs, and a Vault that cannot
// answer fails closed.
//
// Who is asked at all is decided one level up, by the exec tool: a command that
// gets a jail is never checked, and a command that reaches the gateway host is,
// whichever host it nominally resolved. That rule has its own file,
// bash-tools.exec.process-inspection-gate.test.ts, because the 0.3.206 probe
// found it broken there while every case below was green.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { registerAgentExecProcessInspectionHandler } = await import("../vault/agent-exec-use.js");
type InspectionHandler = Parameters<typeof registerAgentExecProcessInspectionHandler>[0];
const { enforceProcessInspectionGrant, PROCESS_INSPECTION_REFUSAL, PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED } =
  await import("./bash-tools.exec-host-gateway.js");

const READ_ANOTHER_PROCESS = "cat /proc/1234/environ";

function params(overrides: Record<string, unknown> = {}) {
  return {
    command: READ_ANOTHER_PROCESS,
    workdir: "/workspace/main",
    agentId: "worker-1",
    sessionKey: "agent:worker-1:aa:chat-1",
    ...overrides,
  } as Parameters<typeof enforceProcessInspectionGrant>[0];
}

describe("enforceProcessInspectionGrant", () => {
  let dispose: (() => void) | undefined;

  beforeEach(() => {
    dispose = undefined;
  });

  afterEach(() => {
    dispose?.();
    vi.restoreAllMocks();
  });

  it("refuses without the grant, in one line, and raises exactly one request", async () => {
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: false, requested: true }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    await expect(enforceProcessInspectionGrant(params())).rejects.toThrow(PROCESS_INSPECTION_REFUSAL);

    expect(handler).toHaveBeenCalledTimes(1);
    const asked = handler.mock.calls[0]?.[0];
    expect(asked).toMatchObject({
      agentId: "worker-1",
      sessionKey: "agent:worker-1:aa:chat-1",
      workspaceDir: "/workspace/main",
    });
    expect(asked?.reason).toContain("/proc");
  });

  it("says one sentence and nothing else, and it is true about the request", () => {
    // #753 E: the request is in the operator's notifications and on the Vault
    // page, and nothing resumes this chat when they decide. The refusal says
    // that and no more: what to do about it is the agent's to judge (Frank,
    // 2026-11-17, on the Vault's pending text).
    expect(PROCESS_INSPECTION_REFUSAL).toBe(
      "exec denied: reading another process's environment or memory needs the process inspection grant for this agent; a request for it is waiting for the operator in Arc, and this chat is not resumed when they decide",
    );
    expect(PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED).toBe(
      "exec denied: reading another process's environment or memory needs the process inspection grant for this agent; no request for it could be raised, so ask the operator to grant this agent Process inspection in the Vault",
    );
    for (const refusal of [PROCESS_INSPECTION_REFUSAL, PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED]) {
      expect(refusal.split("\n")).toHaveLength(1);
      expect(refusal).not.toContain("has been sent");
    }
  });

  it("never says a request is waiting when the Vault raised none (#753 E)", async () => {
    // Pair of the first case: the same refusal, the opposite answer about the
    // request. An always-"requested" sentence fails here; an always-"not
    // requested" one fails there.
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: false, requested: false }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    const refused = enforceProcessInspectionGrant(params());
    await expect(refused).rejects.toThrow(PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED);
    await expect(refused).rejects.not.toThrow(/request (?:has been sent|for it is waiting)/u);
  });

  it("lets the command through when the agent holds the grant", async () => {
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: true, requested: false }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    await expect(enforceProcessInspectionGrant(params())).resolves.toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("does not check a command that inspects no other process", async () => {
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: false, requested: true }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    await expect(enforceProcessInspectionGrant(params({ command: "cat /proc/self/environ" }))).resolves.toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
  });

  it("fails closed when the Vault bridge is not registered", async () => {
    // A gateway that cannot reach the Vault cannot check a grant, and a guard
    // that cannot check must refuse rather than run.
    await expect(enforceProcessInspectionGrant(params())).rejects.toThrow(PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED);
  });

  it("still says one sentence when the Vault cannot answer, and does not claim a request", async () => {
    dispose = registerAgentExecProcessInspectionHandler(async () => {
      throw new Error("Vault is locked: key_provider_unavailable");
    });

    await expect(enforceProcessInspectionGrant(params())).rejects.toThrow(PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED);
  });

  it("refuses when there is no agent to scope a grant to", async () => {
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: true, requested: false }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    await expect(enforceProcessInspectionGrant(params({ agentId: undefined }))).rejects.toThrow(
      PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED,
    );
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("enforceProcessInspectionGrant for gateway diagnostics", () => {
  let root = "";
  let homeDir = "";
  let stateDir = "";
  let diagnosticsDir = "";
  let snapshotsDir = "";
  let snapshotFile = "";
  let workdir = "";
  let env: NodeJS.ProcessEnv;
  let dispose: (() => void) | undefined;

  beforeEach(async () => {
    dispose = undefined;
    root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-diag-exec-gate-"));
    homeDir = path.join(root, "home");
    stateDir = path.join(homeDir, ".1p");
    diagnosticsDir = path.join(stateDir, "diagnostics");
    snapshotsDir = path.join(diagnosticsDir, "heapsnapshots");
    snapshotFile = path.join(snapshotsDir, "heap-2026-11-27.heapsnapshot");
    workdir = path.join(root, "workspace");
    await fs.mkdir(snapshotsDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(path.join(workdir, "src", "diagnostics"), { recursive: true });
    await fs.writeFile(snapshotFile, '{"secret":"token-in-heap"}', { mode: 0o600 });
    await fs.writeFile(path.join(workdir, "src", "diagnostics", "report.ts"), "export const ok = true;\n");
    await fs.symlink(diagnosticsDir, path.join(workdir, "diag-link"));
    await fs.symlink(snapshotFile, path.join(workdir, "snap-link"));
    env = { ...process.env, HOME: homeDir, PLAYER_ONE_STATE_DIR: stateDir };
  });

  afterEach(async () => {
    dispose?.();
    vi.restoreAllMocks();
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  const diagParams = (command: string) => ({
    command,
    workdir,
    agentId: "worker-1",
    sessionKey: "agent:worker-1:aa:chat-1",
    env,
    homedir: () => homeDir,
  });

  it.each([
    ["cat of ~/.1p/diagnostics snapshot", "cat ~/.1p/diagnostics/heapsnapshots/heap-2026-11-27.heapsnapshot"],
    [
      "cat of $PLAYER_ONE_STATE_DIR/diagnostics",
      "cat $PLAYER_ONE_STATE_DIR/diagnostics/heapsnapshots/heap-2026-11-27.heapsnapshot",
    ],
    ["cp from diagnostics dir", () => `cp ${snapshotFile} /tmp/out.snap`],
    ["tar archiving diagnostics dir", () => `tar czf /tmp/out.tgz ${diagnosticsDir}`],
    ["cat via symlink into diagnostics dir", "cat diag-link/heapsnapshots/heap-2026-11-27.heapsnapshot"],
    ["cat via symlink to snapshot file", "cat snap-link"],
    ["cp via symlink into diagnostics dir", "cp -L diag-link/heapsnapshots/heap-2026-11-27.heapsnapshot /tmp/out.snap"],
    ["tar via symlink into diagnostics dir", "tar czhf /tmp/out.tgz diag-link"],
    ["tar archiving workdir containing diagnostics symlink", "tar czhf /tmp/out.tgz ."],
    ["tar archiving state dir wildcard", "tar czf /tmp/out.tgz ~/.1p/*"],
    ["recursive cp with bundled -rt on state dir", "cp -rt /tmp/out ~/.1p"],
    ["recursive grep over whole state dir", 'grep -r "token" ~/.1p'],
    ["rg over whole state dir", 'rg "token" ~/.1p'],
    ["find -exec over whole state dir", "find ~/.1p -type f -exec cat {} +"],
    ["glob cat ~/.1p/diagnostics/heapsnapshots/*", "cat ~/.1p/diagnostics/heapsnapshots/*"],
    ["glob cat ~/.1p/*/*/*.heapsnapshot", "cat ~/.1p/*/*/*.heapsnapshot"],
    ["glob cat ~/.*/*/*/*.heapsnapshot", "cat ~/.*/*/*/*.heapsnapshot"],
    ["command substitution on state dir for heap snapshots", "cat $(find ~/.1p -name '*.heapsnapshot')"],
    [
      "command substitution inside diagnostics path",
      "cat ~/.1p/$(echo diagnostics)/heapsnapshots/heap-2026-11-27.heapsnapshot",
    ],
    [
      "variable set from state dir reading diagnostics",
      "H=~/.1p; cat $H/diagnostics/heapsnapshots/heap-2026-11-27.heapsnapshot",
    ],
    [
      "OLDPWD tilde expansion (~-) reading diagnostics",
      "cd ~/.1p && cd /tmp && cat ~-/diagnostics/heapsnapshots/heap-2026-11-27.heapsnapshot",
    ],
    [
      "parameter expansion ${HOME:-...} reading diagnostics",
      "cat ${HOME:-/tmp}/.1p/diagnostics/heapsnapshots/heap-2026-11-27.heapsnapshot",
    ],
    ["eval reading diagnostics", "eval 'cat ~/.1p/diagnostics/heapsnapshots/heap-2026-11-27.heapsnapshot'"],
    [
      "ln -s ~ then read diagnostics through link in same line",
      "ln -s ~ ./h && cat ./h/.1p/diagnostics/heapsnapshots/heap-2026-11-27.heapsnapshot",
    ],
    ["file:// URL targeting diagnostics", () => `curl file://${snapshotFile}`],
  ])("refuses %s unless the operator granted Process inspection", async (_label, commandOrFn) => {
    const command = typeof commandOrFn === "function" ? commandOrFn() : commandOrFn;
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: false, requested: true }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    await expect(enforceProcessInspectionGrant(diagParams(command))).rejects.toThrow(PROCESS_INSPECTION_REFUSAL);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]?.reason).toContain("diagnostics");
  });

  it("allows reading diagnostics via cat/cp/tar/symlink once the operator grants Process inspection", async () => {
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: true, requested: false }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    for (const command of [
      "cat ~/.1p/diagnostics/heapsnapshots/heap-2026-11-27.heapsnapshot",
      `cp ${snapshotFile} /tmp/out.snap`,
      `tar czf /tmp/out.tgz ${diagnosticsDir}`,
      "cat diag-link/heapsnapshots/heap-2026-11-27.heapsnapshot",
    ]) {
      await expect(enforceProcessInspectionGrant(diagParams(command))).resolves.toBeUndefined();
    }
    expect(handler).toHaveBeenCalledTimes(4);
  });

  it("does not refuse ordinary cat/cp/tar, workspace listings, or state-dir loops", async () => {
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: false, requested: true }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    for (const command of [
      "cat src/diagnostics/report.ts",
      "cp src/diagnostics/report.ts /tmp/report.ts",
      "tar czf /tmp/src.tgz src/diagnostics",
      `cd ${stateDir} && find workspace projects -type f -not -path '*/.git/*' 2>/dev/null | head -80`,
      'for f in ~/.1p/jobs/*.db; do sqlite3 -readonly "$f" "SELECT 1;"; done',
      'cd ~/.1p && for f in jobs/*.db; do sqlite3 -readonly "$f" "SELECT 1;"; done',
      'for f in $(ls ~/.1p/jobs/*.db); do sqlite3 -readonly "$f" "SELECT 1;"; done',
      'O=$HOME/.1p/jobs/orchestration.db; sqlite3 -readonly "$O" "SELECT 1;"',
      'find ~/.1p -maxdepth 2 -name "*.db" | while read f; do sqlite3 -readonly "$f" "SELECT 1;"; done',
    ]) {
      await expect(enforceProcessInspectionGrant(diagParams(command))).resolves.toBeUndefined();
    }
    expect(handler).not.toHaveBeenCalled();
  });
});
