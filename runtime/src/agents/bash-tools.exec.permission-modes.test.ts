/**
 * The exec gate under a permission mode (planning/exec-approvals/
 * agent-permission-modes.md, decided 2026-09-24).
 *
 * Every case runs a real command through the exec tool with the gateway's
 * approval RPCs mocked, the way a chat turn meets them. The first case is the
 * promise that makes the rest safe to ship: with no mode stored (an instance
 * the migration has not reached), nothing changes.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache } from "../config/config.js";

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

const linux = process.platform === "linux";

function programPath(name: string): string {
  const resolved = resolveCommandResolutionFromArgv([name], "/tmp", process.env)?.execution.resolvedPath;
  if (!resolved) {
    throw new Error(`${name} is not on PATH`);
  }
  return resolved;
}

async function writeApprovals(file: Record<string, unknown>) {
  const approvalsPath = path.join(process.env.HOME ?? "", ".openclaw", "exec-approvals.json");
  await fs.mkdir(path.dirname(approvalsPath), { recursive: true });
  await fs.writeFile(approvalsPath, JSON.stringify({ version: 1, ...file }, null, 2));
}

async function readAllowlist(agentId = "main") {
  const raw = await fs.readFile(path.join(process.env.HOME ?? "", ".openclaw", "exec-approvals.json"), "utf8");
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

/** Run one command as a live chat turn would, naming no host unless asked. */
async function run(command: string, options: { decision?: string; host?: "gateway" } = {}): Promise<Run> {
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
  const tool = createExecTool({ attended: true, approvalRunningNoticeMs: 0, sessionKey: "agent:main:main" });
  try {
    const result = await tool.execute("call-pm", {
      command,
      workdir: process.cwd(),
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

  beforeEach(async () => {
    previousHome = process.env.HOME;
    process.env.HOME = await fs.mkdtemp(path.join(os.tmpdir(), "easy-permission-modes-"));
    sessionInputMocks.deliver.mockClear();
    obfuscation.detected = false;
    vi.resetModules();
    ({ callGatewayTool } = await import("./tools/gateway.js"));
    ({ createExecTool } = await import("./bash-tools.exec.js"));
    ({ resolveCommandResolutionFromArgv } = await import("../infra/exec-approvals.js"));
  });

  afterEach(() => {
    vi.resetAllMocks();
    clearConfigCache();
    process.env.HOME = previousHome;
  });

  it("changes nothing before the migration has stamped a mode", async () => {
    await writeApprovals({ agents: { main: {} } });

    const hostless = await run("true");

    expect(hostless.status).toBe("completed");
    expect(hostless.requests).toHaveLength(0);
  });

  it("goes back to the old gate when an older image has rewritten the file and dropped the site default", async () => {
    // A rollback: the older image keeps agents and entries but not
    // `defaults.mode`, and the migration's marker stops a re-stamp.
    await writeApprovals({ defaults: {}, agents: { main: { allowlist: [{ pattern: "python3" }] } } });

    const hostless = await run("true");

    expect(hostless.status).toBe("completed");
    expect(hostless.requests).toHaveLength(0);
  });

  it("puts a command that names no host through the same gate as one that names the gateway", async () => {
    await writeApprovals({ defaults: { mode: "most-things" } });

    const hostless = await run("true");
    const gateway = await run("true", { host: "gateway" });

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

    expect((await run("true")).status).toBe("completed");
  });

  it("asks about a recursive forced delete in every mode, wherever it sits, and never offers Always", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });

    const direct = await run("rm -rf /tmp/easy-permission-modes-probe-that-does-not-exist");
    expect(direct.status).toBe("approval-pending");
    expect(direct.requests[0]?.alwaysAllowPersists).toBe(false);

    sessionInputMocks.deliver.mockClear();
    const wrapped = await run("sh -c 'rm -fr /tmp/easy-permission-modes-probe-that-does-not-exist'");
    expect(wrapped.status).toBe("approval-pending");
  });

  it("tells the run's own chat what the card asks: the programs, or the delete and its targets", async () => {
    await writeApprovals({ defaults: { mode: "most-things" } });

    const python = await run("python3 --version && rsync --version");
    expect(python.details).toMatchObject({ agentId: "main", programs: ["rsync"], alwaysAllowPersists: true });

    sessionInputMocks.deliver.mockClear();
    const deletion = await run("rm -rf /tmp/easy-permission-modes-probe-that-does-not-exist");
    expect(deletion.details).toMatchObject({
      recursiveForceDelete: true,
      deleteTargets: ["/tmp/easy-permission-modes-probe-that-does-not-exist"],
      alwaysAllowPersists: false,
    });
  });

  // mai, 2026-09-28: the card for `cd dir && weasyprint a.html a.pdf 2>&1 |
  // tail -5; pdfinfo a.pdf | grep ...; pdftoppm ... && ls` asked about `cd`
  // alone and offered Once only. The same shape, with programs off the list.
  it("asks about every new program of a compound line, never cd, and Always keeps them", async () => {
    await writeApprovals({ defaults: { mode: "most-things" } });
    const line = 'cd /tmp && seq 3 2>&1 | tail -5; od -c /dev/null | grep -E "Pages|Page size"; tac /dev/null && ls';

    const asked = await run(line, { decision: "allow-always" });

    expect(asked.status).toBe("approval-pending");
    expect(asked.requests[0]).toMatchObject({ programs: ["seq", "od", "tac"], alwaysAllowPersists: true });
    expect(asked.details).toMatchObject({ programs: ["seq", "od", "tac"], alwaysAllowPersists: true });
    expect(await readAllowlist()).toEqual(["seq", "od", "tac"]);

    sessionInputMocks.deliver.mockClear();
    const again = await run(line);
    expect(again.status).toBe("completed");
    expect(again.requests).toHaveLength(0);

    // mai: `command -v gws; gws --version; command -v pdfinfo` asked about `command`.
    sessionInputMocks.deliver.mockClear();
    const lookedUp = await run("command -v nl; nl /dev/null; type tail");
    expect(lookedUp.requests[0]).toMatchObject({ programs: ["nl"], alwaysAllowPersists: true });
  });

  it("runs cd, and a line of everyday programs, without asking", async () => {
    await writeApprovals({ defaults: { mode: "conservative" } });
    expect((await run("cd /tmp")).status).toBe("completed");

    await writeApprovals({ defaults: { mode: "most-things" } });
    const listed = await run("cd /tmp && ls -d / 2>&1 | grep -c / >/dev/null");
    expect(listed.status).toBe("completed");
    expect(listed.requests).toHaveLength(0);
  });

  it("offers no Always for a line it cannot stand behind: a substitution, inline code or a heredoc", async () => {
    await writeApprovals({ defaults: { mode: "most-things" } });
    const substituted = await run("cd /tmp && seq $(echo 3)");
    expect(substituted.status).toBe("approval-pending");
    expect(substituted.requests[0]?.alwaysAllowPersists).toBe(false);

    await writeApprovals({
      defaults: { mode: "conservative" },
      agents: { main: { allowlist: [{ pattern: programPath("python3") }] } },
    });
    sessionInputMocks.deliver.mockClear();
    const inline = await run("cd /tmp && python3 -c 'print(1)'");
    expect(inline.requests[0]?.alwaysAllowPersists).toBe(false);

    sessionInputMocks.deliver.mockClear();
    const heredoc = await run("cd /tmp && cat <<'EOF'\nx\nEOF");
    expect(heredoc.status).toBe("approval-pending");
    expect(heredoc.requests[0]?.alwaysAllowPersists).toBe(false);
  });

  it("saves an interpreter for good, by name, when the answer is Always", async () => {
    await writeApprovals({ defaults: { mode: "conservative" } });

    const answered = await run("python3 --version", { decision: "allow-always" });

    expect(answered.status).toBe("approval-pending");
    expect(answered.requests[0]?.alwaysAllowPersists).toBe(true);
    // Stored by program name, since PATH finds it (the operator's ruling).
    expect(await readAllowlist()).toEqual(["python3"]);
  });

  it("asks for inline code under Conservative even for an allowed program, and not under Most things", async () => {
    await writeApprovals({
      defaults: { mode: "conservative" },
      agents: { main: { allowlist: [{ pattern: programPath("python3") }] } },
    });
    expect((await run("python3 -c 'print(1)'")).status).toBe("approval-pending");

    sessionInputMocks.deliver.mockClear();
    await writeApprovals({ defaults: { mode: "most-things" } });
    expect((await run("python3 -c 'print(1)'")).status).toBe("completed");
  });

  it("asks about a disguised command only under Conservative", async () => {
    obfuscation.detected = true;
    await writeApprovals({ defaults: { mode: "everything" } });
    expect((await run("true")).status).toBe("completed");

    await writeApprovals({
      defaults: { mode: "conservative" },
      agents: { main: { allowlist: [{ pattern: programPath("true") }] } },
    });
    expect((await run("true")).status).toBe("approval-pending");
  });

  it("never runs a program blocked on the agent's tab, even under Everything", async () => {
    await writeApprovals({
      defaults: { mode: "everything" },
      agents: { main: { allowlist: [{ pattern: programPath("true"), blocked: true }] } },
    });

    const blocked = await run("true");

    expect(blocked.status).toBe("refused");
    expect(blocked.refusal).toContain("blocked");
  });

  it("uses an agent's own mode over the site default", async () => {
    await writeApprovals({ defaults: { mode: "everything" }, agents: { main: { mode: "conservative" } } });

    expect((await run("true")).status).toBe("approval-pending");
  });

  it("lets Everything read another process without the Vault grant, and keeps the grant otherwise", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });
    const everything = await run("cat /proc/1/environ");
    expect(everything.status).not.toBe("refused");

    await writeApprovals({ defaults: { mode: "most-things" } });
    const mostThings = await run("cat /proc/1/environ");
    expect(mostThings.status).toBe("refused");
  });

  it("refuses a shell command that writes a permission file, in every mode", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });
    const approvalsFile = path.join(process.env.HOME ?? "", ".openclaw", "exec-approvals.json");

    for (const command of [
      `echo '{}' > ${approvalsFile}`,
      `cp /dev/null ${approvalsFile}`,
      `sed -i s/everything/x/ ${approvalsFile}`,
      `python3 -c "open('${approvalsFile}', 'w')"`,
      "easy config set tools.exec.security full",
    ]) {
      const written = await run(command);
      expect(written.status, command).toBe("refused");
      expect(written.refusal, command).toContain("permission");
    }
    // Reading one is not a change, whichever program reads it (mai,
    // 2026-09-28: a `python3 -c` that only loaded the config was refused).
    expect((await run(`cat ${approvalsFile}`)).status).toBe("completed");
    const script = `console.log(Object.keys(JSON.parse(require("fs").readFileSync("${approvalsFile}", "utf8"))))`;
    expect((await run(`node -e '${script}' 2>/dev/null`)).status).toBe("completed");
    expect(await readAllowlist()).toEqual([]);
  });

  it("does not narrate the approval to the agent", async () => {
    await writeApprovals({ defaults: { mode: "most-things" } });

    const answered = await run("true", { decision: "allow-once" });

    expect(answered.text).toBe(
      "Waiting for the operator's answer. The question is in front of them, so do not ask them about it.",
    );
    expect(answered.followup).toContain("Allowed once.");
    expect(answered.followup.trim().endsWith("Continue the task.")).toBe(true);
    expect(answered.followup).not.toContain("Briefly tell the operator");
  });

  // mai, 2026-09-27: the operator ran `nproc` twice and answered Once each
  // time, and the agent read the command's `[#hash]` (the same for the same
  // command) as "the earlier approval ID" and doubted the second run was
  // fresh. The notice names the approval this run answered, says the result
  // is that run's, and leaves the hash out.
  it("names the approval each run answered, so two runs of one command read as two", async () => {
    await writeApprovals({ defaults: { mode: "most-things" } });

    const first = await run("true", { decision: "allow-once" });
    sessionInputMocks.deliver.mockClear();
    const second = await run("true", { decision: "allow-once" });

    const idOf = (value: unknown): string => (typeof value === "string" ? value : "");
    const firstId = idOf(first.details?.approvalId);
    const secondId = idOf(second.details?.approvalId);
    expect(firstId).not.toBe("");
    expect(secondId).not.toBe(firstId);
    expect(first.followup).toContain(`Your command ran just now (approval ${firstId.slice(0, 8)}) and has finished.`);
    expect(second.followup).toContain(`Your command ran just now (approval ${secondId.slice(0, 8)}) and has finished.`);
    expect(second.followup).toContain("This is the result of that run; do not run it again.");
    expect(second.followup).toContain("Command: true\n");
    expect(second.followup).not.toContain("[#");
  });
});
