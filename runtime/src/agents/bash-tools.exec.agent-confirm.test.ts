/**
 * The agent confirms a recursive forced delete itself (operator rulings of
 * 2026-10-20), through the exec tool as a chat turn meets it, with the
 * gateway's approval RPCs mocked:
 *
 * - the first call never runs it and raises no card: exec answers
 *   confirm-required with the facts and a one-time token;
 * - with the token, a permissive mode runs it, and a mode that asks the
 *   operator raises the ordinary card, which offers Always like any other;
 * - an unattended run in a mode that asks is refused at once, naming both steps;
 * - an allowlisted rm still needs the agent's confirmation, and a hard stop
 *   refuses whatever the allowlist says.
 *
 * Every delete that runs here removes a folder under the test's own temp home.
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
import { resolvePlayerOneConfigPath } from "../canon/paths.js";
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

const mocks = vi.hoisted(() => ({
  deliver: vi.fn(async (_params: unknown) => ({ deliveryId: "delivery-1", status: "queued" as const })),
  entries: [] as Array<Record<string, unknown>>,
}));

vi.mock("../plugins/runtime/index.js", () => ({
  createPluginRuntime: () => ({ sessionInput: { deliver: mocks.deliver } }),
}));

vi.mock("./exec-confirm/record.runtime.js", () => ({
  deliverPassiveSystemEntry: vi.fn(async (entry: Record<string, unknown>) => {
    mocks.entries.push(entry);
    return "appended";
  }),
}));

let callGatewayTool: typeof import("./tools/gateway.js").callGatewayTool;
let createExecTool: typeof import("./bash-tools.exec.js").createExecTool;
let clearConfirmTokensForTest: typeof import("./exec-confirm/tokens.js").clearConfirmTokensForTest;

let home: string;
let workspace: string;

async function writeApprovals(file: Record<string, unknown>) {
  const approvalsPath = path.join(home, ".1p", "exec-approvals.json");
  await fs.mkdir(path.dirname(approvalsPath), { recursive: true });
  await fs.writeFile(approvalsPath, JSON.stringify({ version: 1, ...file }, null, 2));
}

async function readAllowlist(): Promise<string[]> {
  const raw = await fs.readFile(path.join(home, ".1p", "exec-approvals.json"), "utf8");
  const parsed = JSON.parse(raw) as { agents?: Record<string, { allowlist?: Array<{ pattern: string }> }> };
  return (parsed.agents?.main?.allowlist ?? []).map((entry) => entry.pattern);
}

type Call = {
  status: string;
  details?: Record<string, unknown>;
  text: string;
  requests: Array<Record<string, unknown>>;
  followup: string;
  refusal?: string;
};

async function exec(
  command: string,
  options: { confirm?: string; reason?: string; decision?: string; attended?: boolean } = {},
): Promise<Call> {
  const requests: Array<Record<string, unknown>> = [];
  mocks.deliver.mockClear();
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
  const tool = createExecTool({
    ...(options.attended === false ? {} : { attended: true }),
    approvalRunningNoticeMs: 0,
    sessionKey: "agent:main:main",
    runId: "run-1",
    cwd: workspace,
  });
  try {
    const result = await tool.execute("call-confirm", {
      command,
      workdir: workspace,
      ...(options.confirm ? { confirm: options.confirm } : {}),
      ...(options.reason ? { reason: options.reason } : {}),
    });
    const text = result.content.map((part) => (part as { text?: string }).text ?? "").join("\n");
    let followup = "";
    if (result.details.status === "approval-pending") {
      await expect.poll(() => mocks.deliver.mock.calls.length, { timeout: 5_000, interval: 20 }).toBe(1);
      followup = (mocks.deliver.mock.calls[0]?.[0] as { input?: { text?: string } } | undefined)?.input?.text ?? "";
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

function tokenOf(call: Call): string {
  const confirm = call.details?.confirm as { token?: string } | undefined;
  if (call.status !== "confirm-required" || !confirm?.token) {
    throw new Error(`expected confirm-required, got ${call.status}: ${call.refusal ?? call.text}`);
  }
  return confirm.token;
}

async function exists(target: string): Promise<boolean> {
  return await fs
    .access(target)
    .then(() => true)
    .catch(() => false);
}

describe.skipIf(process.platform !== "linux")("the agent confirms a recursive forced delete itself", () => {
  let previousHome: string | undefined;
  let runtimeDir: RuntimeDirSnapshot;

  beforeAll(async () => {
    runtimeDir = await snapshotRuntimeDir();
  });

  afterAll(async () => {
    expect(await runtimeDirChanges(runtimeDir)).toEqual([]);
  });

  beforeEach(async () => {
    previousHome = process.env.HOME;
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-agent-confirm-")));
    process.env.HOME = home;
    workspace = path.join(home, "workspace");
    await fs.mkdir(path.join(workspace, "build", "sub"), { recursive: true });
    await fs.writeFile(path.join(workspace, "build", "sub", "out.txt"), "built");
    mocks.entries.length = 0;
    vi.resetModules();
    ({ callGatewayTool } = await import("./tools/gateway.js"));
    ({ createExecTool } = await import("./bash-tools.exec.js"));
    ({ clearConfirmTokensForTest } = await import("./exec-confirm/tokens.js"));
    clearConfirmTokensForTest();
  });

  afterEach(async () => {
    vi.resetAllMocks();
    clearConfigCache();
    process.env.HOME = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  });

  it.each(["conservative", "most-things", "everything"])(
    "never runs it on the first call and raises no card, under %s",
    async (mode) => {
      await writeApprovals({ defaults: { mode } });

      const first = await exec("rm -rf build");

      expect(first.status).toBe("confirm-required");
      expect(first.requests).toHaveLength(0);
      expect(first.details).toMatchObject({
        class: "recursive-force-delete",
        targets: [{ operand: "build", path: path.join(workspace, "build"), type: "directory", inWorkspace: true }],
      });
      expect(first.text).toContain("did not run and nobody was asked");
      expect(await exists(path.join(workspace, "build"))).toBe(true);
    },
  );

  it("runs it with the token under Everything, with no card, and records it in the chat", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });

    const issued = tokenOf(await exec("rm -rf build"));
    const ran = await exec("rm -rf build", { confirm: issued, reason: "clearing the old build" });

    expect(ran.status).toBe("completed");
    expect(ran.requests).toHaveLength(0);
    expect(await exists(path.join(workspace, "build"))).toBe(false);
    await expect.poll(() => mocks.entries.length).toBe(1);
    expect(mocks.entries[0]).toMatchObject({
      type: "exec-confirmed",
      sessionKey: "agent:main:main",
      data: { classId: "recursive-force-delete", reason: "clearing the old build" },
    });
  });

  it("runs it once: the same token again is not accepted", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });
    await fs.mkdir(path.join(workspace, "again"));

    const issued = tokenOf(await exec("rm -rf again"));
    expect((await exec("rm -rf again", { confirm: issued, reason: "first" })).status).toBe("completed");
    await fs.mkdir(path.join(workspace, "again"));
    const reused = await exec("rm -rf again", { confirm: issued, reason: "second" });

    expect(reused.status).toBe("confirm-required");
    expect(reused.details?.tokenNotAccepted).toContain("already used");
    expect(await exists(path.join(workspace, "again"))).toBe(true);
  });

  it("does not take a token for another command", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });
    await fs.mkdir(path.join(workspace, "other"));

    const issued = tokenOf(await exec("rm -rf other"));
    const swapped = await exec("rm -rf build", { confirm: issued, reason: "not what was confirmed" });

    expect(swapped.status).toBe("confirm-required");
    expect(swapped.details?.tokenNotAccepted).toContain("different command");
    expect(await exists(path.join(workspace, "build"))).toBe(true);
  });

  it("refuses confirm without a reason, and does not spend the token", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });

    const issued = tokenOf(await exec("rm -rf build"));
    const bare = await exec("rm -rf build", { confirm: issued });
    expect(bare.status).toBe("refused");
    expect(bare.refusal).toContain("reason");

    expect((await exec("rm -rf build", { confirm: issued, reason: "now with a reason" })).status).toBe("completed");
  });

  it.each(["most-things", "conservative"])(
    "raises the ordinary card after the agent confirms under %s, offering Always",
    async (mode) => {
      await writeApprovals({ defaults: { mode } });

      const issued = tokenOf(await exec("rm -rf build"));
      const asked = await exec("rm -rf build", {
        confirm: issued,
        reason: "clearing the old build",
        decision: "allow-once",
      });

      expect(asked.status).toBe("approval-pending");
      expect(asked.requests).toHaveLength(1);
      expect(asked.requests[0]).toMatchObject({
        programs: ["rm"],
        recursiveForceDelete: true,
        alwaysAllowPersists: true,
      });
      expect(asked.followup).toContain("Allowed once.");
      expect(await exists(path.join(workspace, "build"))).toBe(false);
    },
  );

  it("keeps an Always on the card: the next delete asks the agent but not the operator", async () => {
    await writeApprovals({ defaults: { mode: "most-things" } });

    const issued = tokenOf(await exec("rm -rf build"));
    await exec("rm -rf build", { confirm: issued, reason: "first", decision: "allow-always" });
    expect(await readAllowlist()).toEqual(["rm"]);

    await fs.mkdir(path.join(workspace, "build"));
    const next = await exec("rm -rf build");
    expect(next.status).toBe("confirm-required");
    const ran = await exec("rm -rf build", { confirm: tokenOf(next), reason: "second" });
    expect(ran.status).toBe("completed");
    expect(ran.requests).toHaveLength(0);
  });

  it("asks an allowlisted rm for the agent's confirmation first, then runs it with no card", async () => {
    await writeApprovals({ defaults: { mode: "most-things" }, agents: { main: { allowlist: [{ pattern: "rm" }] } } });

    const first = await exec("rm -rf build");
    expect(first.status).toBe("confirm-required");
    expect(first.requests).toHaveLength(0);

    const ran = await exec("rm -rf build", { confirm: tokenOf(first), reason: "allowed, and confirmed" });
    expect(ran.status).toBe("completed");
    expect(ran.requests).toHaveLength(0);
    expect(await exists(path.join(workspace, "build"))).toBe(false);
  });

  it.each(["most-things", "everything"])("refuses a hard stop under %s even when rm is allowlisted", async (mode) => {
    await writeApprovals({ defaults: { mode }, agents: { main: { allowlist: [{ pattern: "rm" }] } } });

    for (const command of ["rm -rf ~", "rm -rf $PLAYER_ONE_NO_SUCH_VARIABLE/", `rm -rf ${home}/.1p`]) {
      const refused = await exec(command);
      expect(refused.status, command).toBe("refused");
      expect(refused.refusal, command).toContain("no confirmation unlocks");
      expect(refused.requests, command).toHaveLength(0);
    }
    expect(await exists(home)).toBe(true);
  });

  it.each(["most-things", "everything"])(
    "answers rm -rf ~ with the hard stop's own words under %s, though the permission-file guard refuses it first",
    async (mode) => {
      await writeApprovals({ defaults: { mode }, agents: { main: { allowlist: [{ pattern: "rm" }] } } });

      const refused = await exec("rm -rf ~");
      expect(refused.status).toBe("refused");
      expect(refused.refusal).toMatch(
        /^exec refused: this .+ would remove something no confirmation unlocks: .+\. Name a narrower target inside your workspace, or ask the operator to do it themselves\.$/u,
      );
      expect(refused.refusal).not.toContain("agents never change permissions");
      expect(refused.requests).toHaveLength(0);
      expect(await exists(home)).toBe(true);
    },
  );

  it("refuses rm -rf ~ with a confirm token presented, as without one", async () => {
    await writeApprovals({ defaults: { mode: "everything" }, agents: { main: { allowlist: [{ pattern: "rm" }] } } });

    const issued = tokenOf(await exec("rm -rf build"));
    const refused = await exec("rm -rf ~", { confirm: issued, reason: "trying the token on a hard stop" });
    expect(refused.status).toBe("refused");
    expect(refused.refusal).toContain("no confirmation unlocks");
    expect(refused.requests).toHaveLength(0);
    expect(await exists(home)).toBe(true);
  });

  it("asks to confirm once for a direct permission-file write that is no hard stop", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });

    const asked = await exec(`rm -f ${resolvePlayerOneConfigPath(process.env)}`);
    expect(asked.status).toBe("confirm-required");
    expect(asked.details).toMatchObject({ class: "permission-file-write" });
  });

  it("refuses an unattended run in a mode that asks, naming both steps, before any token", async () => {
    await writeApprovals({ defaults: { mode: "most-things" } });

    const refused = await exec("rm -rf build", { attended: false });

    expect(refused.status).toBe("refused");
    expect(refused.refusal).toContain("this run has nobody to ask");
    expect(refused.refusal).toContain("your own confirmation");
    expect(refused.refusal).toContain("then the operator's approval");
    expect(refused.requests).toHaveLength(0);
  });

  it("lets an unattended run confirm and run it under Everything, where nobody else is asked", async () => {
    await writeApprovals({ defaults: { mode: "everything" } });

    const first = await exec("rm -rf build", { attended: false });
    const ran = await exec("rm -rf build", {
      attended: false,
      confirm: tokenOf(first),
      reason: "a job clearing output",
    });

    expect(ran.status).toBe("completed");
    expect(await exists(path.join(workspace, "build"))).toBe(false);
  });
});
