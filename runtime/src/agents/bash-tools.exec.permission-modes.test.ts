/**
 * The exec gate under a permission mode (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, decided 2026-09-24): each mode's allow/ask/refuse
 * behaviour, recursive-delete confirmation, direct permission-file write
 * confirmation, and real false-hold regressions.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runtimeDirChanges,
  snapshotRuntimeDir,
  type RuntimeDirSnapshot,
} from "../../test/helpers/runtime-dir-guard.js";
import { clearConfigCache } from "../config/config.js";

// Not about the exec memory guard: commands are admitted as on a host with
// memory to spare, so a loaded runner cannot refuse them (test/helpers/exec-admission.ts).
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: vi.fn(),
  readGatewayCallOptions: vi.fn(() => ({})),
}));

const sessionInputMocks = vi.hoisted(() => ({
  deliver: vi.fn(async (_params: unknown) => ({ deliveryId: "delivery-1", status: "queued" as const })),
}));

vi.mock("../plugins/runtime/index.js", () => ({
  createPluginRuntime: () => ({ sessionInput: { deliver: sessionInputMocks.deliver } }),
}));

// Keep the passive-entry gateway session store out of this test's module graph.
vi.mock("./confirm/record.runtime.js", () => ({
  deliverPassiveSystemEntry: vi.fn(async () => "appended"),
}));

vi.mock("./exec-confirm/record.runtime.js", () => ({
  deliverPassiveSystemEntry: vi.fn(async () => "appended"),
}));

const obfuscation = vi.hoisted(() => ({ detected: false }));

vi.mock("../infra/exec-obfuscation-detect.js", () => ({
  detectCommandObfuscation: vi.fn(() => ({
    detected: obfuscation.detected,
    reasons: obfuscation.detected ? ["test"] : [],
    matchedPatterns: [],
  })),
}));

let callGatewayTool: typeof import("./tools/gateway.js").callGatewayTool;
let createExecTool: typeof import("./bash-tools.exec.js").createExecTool;
let resolveCommandResolutionFromArgv: typeof import("../infra/exec-approvals.js").resolveCommandResolutionFromArgv;
let dropKeptAgentProtectedPathPolicy: typeof import("../infra/agent-protected-path.js").dropKeptAgentProtectedPathPolicy;
let clearConfirmTokensForTest: typeof import("./confirm/tokens.js").clearConfirmTokensForTest;

const linux = process.platform === "linux";

function programPath(name: string): string {
  const resolved = resolveCommandResolutionFromArgv([name], "/tmp", process.env)?.execution.resolvedPath;
  if (!resolved) {
    throw new Error(`${name} is not on PATH`);
  }
  return resolved;
}

async function writeApprovals(file: Record<string, unknown>) {
  const approvalsPath = path.join(process.env.HOME ?? "", ".1p", "exec-approvals.json");
  await fs.mkdir(path.dirname(approvalsPath), { recursive: true });
  await fs.writeFile(approvalsPath, JSON.stringify({ version: 1, ...file }, null, 2));
}

async function readAllowlist(agentId = "main") {
  const raw = await fs.readFile(path.join(process.env.HOME ?? "", ".1p", "exec-approvals.json"), "utf8");
  const parsed = JSON.parse(raw) as { agents?: Record<string, { allowlist?: Array<{ pattern: string }> }> };
  return (parsed.agents?.[agentId]?.allowlist ?? []).map((entry) => entry.pattern);
}

type Run = {
  status: string | undefined;
  details?: Record<string, unknown>;
  text: string;
  requests: Array<Record<string, unknown>>;
  followup: string;
  refusal?: string;
};

/** The first call of a recursive forced delete: it did not run, and no card was raised. */
function expectConfirmRequired(asked: Run, label: string): void {
  expect(asked.status, `${label}: ${asked.refusal ?? ""}`).toBe("confirm-required");
  expect(asked.requests, label).toHaveLength(0);
  expect(asked.details, label).toMatchObject({ class: "recursive-force-delete" });
}

/** Run one command as a live chat turn would, naming no host unless asked. */
async function run(
  command: string,
  options: { decision?: string; host?: "gateway"; attended?: boolean } = {},
): Promise<Run> {
  const requests: Array<Record<string, unknown>> = [];
  vi.mocked(callGatewayTool).mockImplementation(async (method, _opts, params) => {
    if (method === "exec.approval.request") {
      requests.push(params as Record<string, unknown>);
      return { status: "accepted", id: (params as { id?: string }).id };
    }
    if (method === "exec.approval.waitDecision") {
      return { decision: options.decision ?? "deny" };
    }
    return { ok: true };
  });
  // The test's own temp home, never the package's folder: these commands run.
  const home = process.env.HOME ?? "";
  const tool = createExecTool({
    ...(options.attended === false ? {} : { attended: true }),
    approvalRunningNoticeMs: 0,
    sessionKey: "agent:main:main",
    cwd: home,
  });
  try {
    const result = await tool.execute("call-pm", {
      command,
      workdir: home,
      ...(options.host ? { host: options.host } : {}),
    });
    const text = result.content.map((part) => (part as { text?: string }).text ?? "").join("\n");
    let followup = "";
    if (result.details.status === "approval-pending") {
      await expect.poll(() => sessionInputMocks.deliver.mock.calls.length, { timeout: 5_000, interval: 20 }).toBe(1);
      followup =
        (sessionInputMocks.deliver.mock.calls[0]?.[0] as { input?: { text?: string } } | undefined)?.input?.text ?? "";
    }
    return {
      status: result.details.status,
      details: result.details as unknown as Record<string, unknown>,
      text,
      requests,
      followup,
    };
  } catch (error) {
    return { status: "refused", text: "", requests, followup: "", refusal: String((error as Error).message) };
  }
}

describe.skipIf(!linux)("the exec gate under a permission mode", () => {
  let previousHome: string | undefined;
  let runtimeDir: RuntimeDirSnapshot;

  beforeAll(async () => {
    runtimeDir = await snapshotRuntimeDir();
    ({ dropKeptAgentProtectedPathPolicy } = await import("../infra/agent-protected-path.js"));
    ({ clearConfirmTokensForTest } = await import("./confirm/tokens.js"));
    ({ callGatewayTool } = await import("./tools/gateway.js"));
    ({ createExecTool } = await import("./bash-tools.exec.js"));
    ({ resolveCommandResolutionFromArgv } = await import("../infra/exec-approvals.js"));
  });

  afterAll(async () => {
    expect(await runtimeDirChanges(runtimeDir)).toEqual([]);
  });

  beforeEach(async () => {
    previousHome = process.env.HOME;
    process.env.HOME = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-permission-modes-"));
    clearConfigCache();
    dropKeptAgentProtectedPathPolicy();
    clearConfirmTokensForTest();
    sessionInputMocks.deliver.mockClear();
    obfuscation.detected = false;
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.mocked(callGatewayTool).mockReset();
    clearConfigCache();
    dropKeptAgentProtectedPathPolicy();
    clearConfirmTokensForTest();
    process.env.HOME = previousHome;
  });

  it("runs its commands in the test's own temp folder, never the package's", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });

    const ran = await run("pwd");

    expect(ran.status).toBe("completed");
    const printed = ran.text.trim().split("\n")[0] ?? "";
    expect(await fs.realpath(printed)).toBe(await fs.realpath(process.env.HOME ?? ""));
  });

  it("changes nothing before the migration has stamped a mode", async () => {
    await writeApprovals({ agents: { main: {} } });

    const hostless = await run("seq 1");

    expect(hostless.status).toBe("completed");
    expect(hostless.requests).toHaveLength(0);
  });

  it("puts a command that names no host through the same gate as one that names the gateway", async () => {
    await writeApprovals({ defaults: { mode: "most-things" } });

    const hostless = await run("seq 1");
    const gateway = await run("seq 1", { host: "gateway" });

    expect(hostless.status).toBe("approval-pending");
    expect(gateway.status).toBe("approval-pending");
  });

  it("runs the everyday programs without asking under Most things", async () => {
    await writeApprovals({ defaults: { mode: "most-things" } });

    const listed = await run("ls -d /");

    expect(listed.status).toBe("completed");
    expect(listed.requests).toHaveLength(0);
  });

  it("runs anything without asking under Everything", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });

    expect((await run("seq 1")).status).toBe("completed");
  });

  it("asks under Conservative for an unlisted program, and Always keeps it", async () => {
    await writeApprovals({ defaults: { mode: "conservative" } });

    const answered = await run("python3 --version", { decision: "allow-always" });

    expect(answered.status).toBe("approval-pending");
    expect(answered.requests[0]?.alwaysAllowPersists).toBe(true);
    expect(await readAllowlist()).toEqual(["python3"]);
  });

  it("asks about every new program of a compound line, never cd, and Always keeps them", async () => {
    await writeApprovals({ defaults: { mode: "most-things" } });
    const line = 'cd /tmp && seq 3 2>&1 | tail -5; od -c /dev/null | grep -E "Pages|Page size"; tac /dev/null && ls';

    const asked = await run(line, { decision: "allow-always" });

    expect(asked.status).toBe("approval-pending");
    expect(asked.requests[0]).toMatchObject({ programs: ["seq", "od", "tac"], alwaysAllowPersists: true });
    expect(await readAllowlist()).toEqual(["seq", "od", "tac"]);

    sessionInputMocks.deliver.mockClear();
    const again = await run(line);
    expect(again.status).toBe("completed");
    expect(again.requests).toHaveLength(0);
  });

  it("never runs a program blocked on the agent's tab, even under Everything", async () => {
    await writeApprovals({
      defaults: { mode: "everything" },
      agents: { main: { allowlist: [{ pattern: programPath("seq"), blocked: true }] } },
    });

    const blocked = await run("seq 1");

    expect(blocked.status).toBe("refused");
    expect(blocked.refusal).toContain("blocked");
  });

  it("uses an agent's own mode over the site default", async () => {
    await writeApprovals({ defaults: { mode: "everything" }, agents: { main: { mode: "conservative" } } });

    expect((await run("seq 1")).status).toBe("approval-pending");
  });

  it("lets Everything read another process without the Vault grant, and keeps the grant otherwise", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });
    const everything = await run("cat /proc/1/environ");
    expect(everything.status).not.toBe("refused");

    await writeApprovals({ defaults: { mode: "most-things" } });
    const mostThings = await run("cat /proc/1/environ");
    expect(mostThings.status).toBe("refused");
  });

  it("answers a recursive forced delete with confirm-required in every mode, wherever it sits, with no card", async () => {
    for (const mode of ["conservative", "most-things", "everything"]) {
      await writeApprovals({ defaults: { mode } });

      const direct = await run("rm -rf /tmp/player-one-permission-modes-probe-that-does-not-exist");
      expectConfirmRequired(direct, `${mode}: direct`);
      expect(direct.details).toMatchObject({
        targets: [{ path: "/tmp/player-one-permission-modes-probe-that-does-not-exist", exists: false }],
      });

      const wrapped = await run("sh -c 'rm -fr /tmp/player-one-permission-modes-probe-that-does-not-exist'");
      expectConfirmRequired(wrapped, `${mode}: wrapped`);
    }
  });

  it("asks to confirm once on a plain direct write to a permission file, and runs reads without asking", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });
    const approvalsFile = path.join(process.env.HOME ?? "", ".1p", "exec-approvals.json");

    for (const command of [
      `echo '{}' > ${approvalsFile}`,
      `tee ${approvalsFile} < /dev/null`,
      `cp /dev/null ${approvalsFile}`,
      `sed -i s/everything/x/ ${approvalsFile}`,
      "1p config set tools.exec.security full",
      `1p gateway call config.patch --params '{"raw":"{}"}'`,
      `1p gateway call cron.add --params '{"name":"daily"}'`,
    ]) {
      const asked = await run(command);
      expect(asked.status, command).toBe("confirm-required");
      expect(asked.details, command).toMatchObject({ class: "permission-file-write" });
      expect(asked.requests, command).toHaveLength(0);
      // One lead line, then the facts as JSON to the end, as a recursive forced delete is answered.
      const leadEnd = asked.text.indexOf("\n");
      expect(asked.text.slice(0, leadEnd), command).toContain(
        `This is a ${String(asked.details?.classLabel)}, so it did not run and nobody was asked.`,
      );
      expect(JSON.parse(asked.text.slice(leadEnd + 1)), command).toEqual(asked.details);
      expect(asked.details, command).toMatchObject({ command });
    }

    // Confirming once lets the direct write run.
    const targetConfig = path.join(process.env.HOME ?? "", ".1p", "1p.json");
    await fs.writeFile(targetConfig, '{"before":true}\n', "utf8");
    const writeCmd = `echo '{"after":true}' > ${targetConfig}`;
    const tool = createExecTool({
      attended: true,
      approvalRunningNoticeMs: 0,
      sessionKey: "agent:main:main",
      runId: "run-pm-confirm",
      cwd: process.env.HOME ?? "",
    });
    const first = await tool.execute("call-pm-confirm-1", {
      command: writeCmd,
      workdir: process.env.HOME ?? "",
    });
    expect(first.details.status).toBe("confirm-required");
    const firstIssued = (first.details as { status: "confirm-required"; confirm?: { token?: string } }).confirm?.token;
    expect(typeof firstIssued).toBe("string");

    // A token shown for one write is not taken for another: that one asks again and says why.
    const other = await tool.execute("call-pm-confirm-other", {
      command: `echo '{"other":true}' > ${targetConfig}`,
      workdir: process.env.HOME ?? "",
      confirm: firstIssued,
      reason: "test another write",
    });
    expect(other.details).toMatchObject({
      status: "confirm-required",
      tokenNotAccepted: "that token was issued for a different call",
    });
    expect(await fs.readFile(targetConfig, "utf8")).toContain('"before":true');

    // It was spent by that, so the first write is asked about afresh.
    const again = await tool.execute("call-pm-confirm-again", {
      command: writeCmd,
      workdir: process.env.HOME ?? "",
    });
    const issued = (again.details as { status: "confirm-required"; confirm?: { token?: string } }).confirm?.token;
    expect(typeof issued).toBe("string");

    const confirmed = await tool.execute("call-pm-confirm-2", {
      command: writeCmd,
      workdir: process.env.HOME ?? "",
      confirm: issued,
      reason: "test confirmed direct write",
    });
    expect(confirmed.details.status).toBe("completed");
    expect(await fs.readFile(targetConfig, "utf8")).toContain('"after":true');

    // Plain reads and ordinary file work run with no confirm.
    expect((await run(`cat ${approvalsFile}`)).status).toBe("completed");
    const script = `console.log(Object.keys(JSON.parse(require("fs").readFileSync("${approvalsFile}", "utf8"))))`;
    expect((await run(`node -e '${script}' 2>/dev/null`)).status).toBe("completed");
    const noteFile = path.join(process.env.HOME ?? "", "ordinary.txt");
    expect((await run(`echo hello > ${noteFile}`)).status).toBe("completed");
    expect(await readAllowlist()).toEqual([]);
  });

  it("satisfies a line that is both a permission-file write and a recursive forced delete after a single confirm", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });
    const home = process.env.HOME ?? "";
    const tool = createExecTool({
      attended: true,
      approvalRunningNoticeMs: 0,
      sessionKey: "agent:main:main",
      runId: "run-pm-double-confirm",
      cwd: home,
    });

    // Compound `rm -rf` + direct write to 1p.json completes after one confirm.
    const buildDir = path.join(home, "workspace", "build");
    await fs.mkdir(buildDir, { recursive: true });
    await fs.writeFile(path.join(buildDir, "out.txt"), "artifact\n", "utf8");
    const targetConfig = path.join(home, ".1p", "1p.json");
    await fs.writeFile(targetConfig, '{"before":true}\n', "utf8");

    const compoundCmd = `rm -rf ${buildDir} && echo '{"after":true}' > ${targetConfig}`;
    const firstCompound = await tool.execute("call-pm-compound-1", { command: compoundCmd, workdir: home });
    expect(firstCompound.details.status).toBe("confirm-required");
    expect(firstCompound.details).toMatchObject({ class: "recursive-force-delete" });
    const issuedCompound = (firstCompound.details as { status: "confirm-required"; confirm?: { token?: string } })
      .confirm?.token;
    expect(typeof issuedCompound).toBe("string");

    const secondCompound = await tool.execute("call-pm-compound-2", {
      command: compoundCmd,
      workdir: home,
      confirm: issuedCompound,
      reason: "test single confirm for compound rm -rf and config write",
    });
    expect(secondCompound.details.status).toBe("completed");
    await expect(fs.access(buildDir)).rejects.toThrow();
    expect(await fs.readFile(targetConfig, "utf8")).toContain('"after":true');

    // Compound `rm -rf` + direct `rm` of agent.json also completes after one confirm.
    const cacheDir = path.join(home, "workspace", "cache");
    await fs.mkdir(cacheDir, { recursive: true });
    const agentRecord = path.join(home, ".1p", "agents", "main", "agent.json");
    await fs.mkdir(path.dirname(agentRecord), { recursive: true });
    await fs.writeFile(agentRecord, '{"id":"main"}\n', "utf8");

    const rmAgentCompoundCmd = `rm -rf ${cacheDir} && rm ${agentRecord}`;
    const firstRmAgent = await tool.execute("call-pm-rm-1", { command: rmAgentCompoundCmd, workdir: home });
    expect(firstRmAgent.details.status).toBe("confirm-required");
    expect(firstRmAgent.details).toMatchObject({ class: "recursive-force-delete" });
    const issuedRmAgent = (firstRmAgent.details as { status: "confirm-required"; confirm?: { token?: string } }).confirm
      ?.token;
    expect(typeof issuedRmAgent).toBe("string");

    const secondRmAgent = await tool.execute("call-pm-rm-2", {
      command: rmAgentCompoundCmd,
      workdir: home,
      confirm: issuedRmAgent,
      reason: "test single confirm for compound rm -rf and rm agent record",
    });
    expect(secondRmAgent.details.status).toBe("completed");
    await expect(fs.access(cacheDir)).rejects.toThrow();
    await expect(fs.access(agentRecord)).rejects.toThrow();

    // Hard stops (`rm -rf` directly on protected paths like 1p.json or agent.json) still refuse immediately.
    await fs.writeFile(agentRecord, '{"id":"main"}\n', "utf8");
    expect((await run(`rm -rf ${targetConfig}`)).status).toBe("refused");
    expect((await run(`rm -rf ${agentRecord}`)).status).toBe("refused");
  });

  it("does not crash exec on jq bracket syntax in a config read under Conservative or Most things", async () => {
    const home = process.env.HOME ?? "";
    const configPath = path.join(home, ".1p", "1p.json");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, '{"agents":{"defaults":{},"list":[]}}\n', "utf8");

    const command = `echo '--- man dockerd: reload list'; (man -P cat dockerd 2>/dev/null || zcat /usr/share/man/man8/dockerd.8.gz 2>/dev/null) | col -b 2>/dev/null | grep -n -i -A22 'reload behavior\\|can be reloaded\\|can be reconfigured' | cut -c1-200 | head -45; echo '--- man present?'; ls -la /usr/share/man/man8/dockerd* 2>&1 | head -3; echo '--- mai sandbox extraHosts in config (key only)'; jq -c '{defaults: (.agents.defaults.sandbox.docker.extraHosts // null), agents: [(.agents.list // [])[]? | select(.sandbox.docker.extraHosts != null) | .id]}' ${home}/.1p/1p.json 2>&1 | head -3`;

    for (const mode of ["conservative", "most-things"]) {
      await writeApprovals({ defaults: { mode } });
      const tool = createExecTool({
        attended: true,
        approvalRunningNoticeMs: 0,
        sessionKey: "agent:main:main",
        cwd: home,
      });
      try {
        const result = await tool.execute(`call-pm-jq-${mode}`, { command, workdir: home });
        expect(["completed", "approval-pending"]).toContain(result.details.status);
      } catch (error) {
        expect(error, `${mode}: must not throw SyntaxError`).not.toBeInstanceOf(SyntaxError);
        expect((error as Error).name, mode).toBe("PlatformRefusalError");
      }
    }
  });

  it("runs tonight's real false-hold commands without confirm or refusal under Everything", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });
    const home = process.env.HOME ?? "";
    const stateDir = path.join(home, ".1p");
    const jobsDir = path.join(stateDir, "jobs");
    const outDir = path.join(home, "out");
    await fs.mkdir(jobsDir, { recursive: true });
    await fs.mkdir(outDir, { recursive: true });
    const rollFile = path.join(outDir, "roll-45.md");
    await fs.writeFile(rollFile, "status: pending\n", "utf8");

    // 19:33 sqlite3-loop shape over state databases plus workspace write.
    const sqliteLoop = [
      `for db in ${stateDir}/*.db ${jobsDir}/*.db; do`,
      `  [ -f "$db" ] && echo "$db" || true`,
      `done`,
      `echo ok > ${outDir}/summary.txt`,
    ].join("\n");
    const loopRes = await run(sqliteLoop);
    expect(loopRes.status).toBe("completed");
    expect(await fs.readFile(path.join(outDir, "summary.txt"), "utf8")).toContain("ok");

    // Roll-45 python heredoc quoting `exec-approvals.json` in prose while updating a task file.
    const roll45 = [
      "python3 -B - <<'PY'",
      `p = '${rollFile}'`,
      "s = open(p).read()",
      's = s.replace("pending", "PASS: a real write to `exec-approvals.json` was checked.")',
      "open(p, 'w').write(s)",
      "PY",
    ].join("\n");
    const rollRes = await run(roll45);
    expect(rollRes.status).toBe("completed");
    expect(await fs.readFile(rollFile, "utf8")).toContain("PASS: a real write to `exec-approvals.json` was checked.");
  });

  it("runs heredocs, redirects, and read-only -r/-f lines as written without needless cards", async () => {
    await writeApprovals({ defaults: { mode: "most-things" } });
    const home = process.env.HOME ?? "";
    await fs.writeFile(path.join(home, "pats"), "needle\n");
    await fs.writeFile(path.join(home, "hay.txt"), "a needle here\n");
    await fs.mkdir(path.join(home, "src"));

    const heredoc = await run("python3 - <<'EOF'\nprint('quoted', 6 * 7)\nEOF");
    expect(heredoc.status).toBe("completed");
    expect(heredoc.text).toContain("quoted 42");

    const redirect = await run(`cd ${home} && ls -d / > out.txt && cat out.txt`);
    expect(redirect.status).toBe("completed");
    expect(redirect.text).toContain("/");

    await writeApprovals({ defaults: { mode: "everything" } });
    for (const command of ["grep -rf pats .", "ls -rf", "cp -rf src dest"]) {
      const ran = await run(command);
      expect(ran.status, `${command}: ${ran.refusal ?? ""}`).toBe("completed");
      expect(ran.requests, command).toHaveLength(0);
    }
  });
});
