import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagedRun, RunExit, SpawnInput } from "../process/supervisor/types.js";

/**
 * Stored values in what a command's output becomes outside a tool result: the live view while it runs, the wake when it
 * ends in the background, and the follow-up of an approved command.
 */

const { spawnMock, followupMock, VALUE, PEM } = vi.hoisted(() => ({
  spawnMock: vi.fn<(input: SpawnInput) => Promise<ManagedRun>>(),
  followupMock: vi.fn(async (_params: unknown) => true),
  // Made up, stored nowhere.
  VALUE: ["made", "up", "value", "0123456789"].join("-"),
  PEM: ["-----BEGIN SAMPLE-----", "q7Lm".repeat(16), "-----END SAMPLE-----"].join("\n"),
}));

vi.mock("./tool-result-mask/secrets.js", () => ({
  vaultAnswered: () => true,
  maskableSecrets: async () => [
    { name: "Sample key", value: PEM },
    { name: "Sample value", value: VALUE },
  ],
}));

// The agent's own chat, whose output is kept as it was written.
vi.mock("./tools/policy/inside-session.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tools/policy/inside-session.js")>()),
  insideSessionPassesOn: () => true,
}));
vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/local-resource-principal.js")>()),
  readAgentJailStatus: () => "not_jailed",
}));

vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({
    spawn: (input: SpawnInput) => spawnMock(input),
    cancel: vi.fn(),
    cancelScope: vi.fn(),
    cancelAll: vi.fn(),
    stopScopedRuns: vi.fn(async () => []),
    reconcileOrphans: vi.fn(async () => undefined),
    getRecord: vi.fn(),
    listRecords: vi.fn(() => []),
  }),
}));

// Where the follow-up is handed to the session. Its own module is in an import circle, so a stand-in for it is missed.
vi.mock("../plugins/runtime/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/runtime/index.js")>()),
  createPluginRuntime: () => ({ sessionInput: { deliver: followupMock } }),
}));

import { type ProcessSession, resetProcessRegistryForTests } from "./bash-process-registry.js";
import { renderApprovedRunOutput } from "./bash-tools.exec-approval-followup.js";
import { sendExecApprovalFollowupResult } from "./bash-tools.exec-host-shared.js";
import { openExecOutputFile } from "./bash-tools.exec-output-file.js";
import {
  buildExecRuntimeErrorOutcome,
  registerExecCompletionCallback,
  resetExecWakeBudgetsForTests,
  runExecProcess,
} from "./bash-tools.exec-runtime.js";
import { resetDurableWakeLedgerForTests, setDurableWakeLedgerPathForTests } from "./durable-wake-ledger.js";
import { withResultCheck } from "./tool-result-mask/as-written.js";

const LINK_VALUE = ["Zq7Wx9Pk", "2Lm4Nb6V", "c8Xa1Sd3"].join("");

let ledgerDir = "";

beforeEach(() => {
  ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "exec-stored-values-"));
  resetDurableWakeLedgerForTests();
  setDurableWakeLedgerPathForTests(path.join(ledgerDir, "wake-ledger.json"));
  resetExecWakeBudgetsForTests();
  resetProcessRegistryForTests();
  spawnMock.mockReset();
  followupMock.mockClear();
});

afterEach(() => {
  resetProcessRegistryForTests();
  resetDurableWakeLedgerForTests();
  fs.rmSync(ledgerDir, { recursive: true, force: true });
});

describe("the live view of a running command", () => {
  it("never shows a stored value, whole or in part, and shows the rest as it comes", async () => {
    const exit: RunExit = {
      reason: "exit",
      exitCode: 0,
      exitSignal: null,
      durationMs: 1,
      stdout: "",
      stderr: "",
      timedOut: false,
      noOutputTimedOut: false,
    };
    spawnMock.mockImplementation(async (input) => {
      input.onStdout?.(`DB_PASSWORD_FILE ${VALUE.slice(0, 11)}`);
      input.onStdout?.(`${VALUE.slice(11)} read\n`);
      input.onStdout?.("Ready.\n");
      return { runId: "run-1", pid: 4242, startedAtMs: Date.now(), wait: async () => exit, cancel: vi.fn() };
    });
    const shown: string[] = [];
    const run = await runExecProcess({
      command: "sample",
      workdir: process.cwd(),
      env: {},
      usePty: false,
      warnings: [],
      maxOutput: 100_000,
      pendingMaxOutput: 30_000,
      notifyOnExit: false,
      timeoutSec: null,
      onUpdate: (partial) => {
        shown.push(JSON.stringify(partial));
      },
    });
    const outcome = await run.promise;

    expect(shown.length).toBeGreaterThan(0);
    for (const partial of shown) {
      expect(partial).not.toContain(VALUE.slice(0, 8));
      expect(partial).not.toContain(VALUE.slice(-8));
    }
    expect(shown.at(-1)).toContain("DB_PASSWORD_FILE [masked] read\\nReady.");
    // The kept output is whole: the check of the finished result finds the value and can give it back.
    expect(outcome.aggregated).toContain(VALUE);
  });
});

describe("a command's output in an agent's own chat", () => {
  const sandbox = {
    containerName: "sample-box",
    workspaceDir: process.cwd(),
    containerWorkdir: "/work",
    buildExecSpec: async () => ({ argv: ["sample"], env: {}, stdinMode: "pipe-closed" as const }),
  };

  it.each([
    ["is kept as it was written outside a sandbox", undefined, true],
    ["loses what looks like a key in a sandbox", sandbox, false],
  ])("%s", async (_what, place, kept) => {
    const line = `https://app.example.test/cb?token=${LINK_VALUE}`;
    spawnMock.mockImplementation(async (input) => {
      input.onStdout?.(`${line}\n`);
      return {
        runId: "run-2",
        pid: 4243,
        startedAtMs: Date.now(),
        wait: async () => ({
          reason: "exit" as const,
          exitCode: 0,
          exitSignal: null,
          durationMs: 1,
          stdout: "",
          stderr: "",
          timedOut: false,
          noOutputTimedOut: false,
        }),
        cancel: vi.fn(),
      };
    });

    const run = await withResultCheck(true, () =>
      runExecProcess({
        command: "sample",
        workdir: process.cwd(),
        env: {},
        ...(place ? { sandbox: place } : {}),
        usePty: false,
        warnings: [],
        maxOutput: 100_000,
        pendingMaxOutput: 30_000,
        notifyOnExit: false,
        timeoutSec: null,
        sessionKey: "agent:ops:main",
        origin: "operator",
      }),
    );
    const outcome = await run.promise;

    expect(spawnMock).toHaveBeenCalledOnce();
    expect(outcome.aggregated.includes(LINK_VALUE)).toBe(kept);
  });
});

describe("the wake of a background command", () => {
  const deliver = vi.fn(async (_params: unknown) => ({ deliveryId: "delivery-1", status: "queued" as const }));
  const session = (id: string, asWritten = false) =>
    ({
      asWritten,
      id,
      command: "sample",
      sessionKey: "agent:ops:main",
      notifyOnExit: true,
      startedAt: 1,
      maxOutputChars: 200_000,
      totalOutputChars: 0,
      pendingStdout: [],
      pendingStderr: [],
      pendingStdoutChars: 0,
      pendingStderrChars: 0,
      aggregated: "",
      tail: "",
      exited: false,
      truncated: false,
      backgrounded: true,
    }) as ProcessSession;

  async function wakeText(
    id: string,
    outcome: Parameters<typeof registerExecCompletionCallback>[0]["completion"],
    asWritten = false,
  ) {
    deliver.mockClear();
    registerExecCompletionCallback({ session: session(id, asWritten), completion: outcome, deliver: deliver as never });
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
    const [call] = deliver.mock.calls[0] as [{ input: { text: string } }];
    // The entry's data and its line in a summary as well as its text.
    expect(JSON.stringify(call)).not.toContain(VALUE);
    return call.input.text;
  }
  const completed = (aggregated: string) =>
    Promise.resolve({
      status: "completed" as const,
      exitCode: 0,
      exitSignal: null,
      durationMs: 1,
      aggregated,
      timedOut: false as const,
    });

  it("hides a stored value over several lines, though the wake joins the lines", async () => {
    const text = await wakeText("lines", completed(`key:\n${PEM}\ndone`));
    expect(text).toContain("key: [masked] done");
    expect(text).not.toContain("q7Lmq7Lm");
  });

  it("hides a stored value the wake's cut falls in", async () => {
    // The wake shows the last 400 characters: this puts its start in the middle of the value.
    const text = await wakeText("cut", completed(`${VALUE}${" a".repeat(195)}`));
    expect(text).not.toContain(VALUE.slice(-8));
  });

  it("gives a link with a token whole where the output is kept as written, and hides the token elsewhere", async () => {
    const link = `https://app.example.test/cb?client_id=app-1&token=${LINK_VALUE}`;
    const kept = await wakeText("kept", completed(`Open ${link} not ${VALUE}`), true);
    expect(kept).toContain(`Open ${link} not [masked]`);
    expect(await wakeText("guessed", completed(`Open ${link}`))).not.toContain(LINK_VALUE);
  });

  it("hides a stored value in the reason of a command that failed, which holds its output", async () => {
    const outcome = buildExecRuntimeErrorOutcome({ error: "stopped", aggregated: `read ${VALUE}`, durationMs: 1 });
    const text = await wakeText("failed", Promise.resolve(outcome));
    expect(text).toContain("read [masked]");
    expect(text).toContain("stopped");
    expect(text).not.toContain(VALUE);
  });
});

describe("the preview of a file a command's output went to", () => {
  it.each([
    ["a value its end runs through", 190, VALUE],
    ["a value longer than what is read for it", 150, "q7Lm".repeat(300)],
  ])("leaves out %s", async (_what, before, value) => {
    const sink = openExecOutputFile(path.join(ledgerDir, "answer.txt"), [value]);
    sink.write(Buffer.from(`${"a".repeat(before)}${value} more`));
    expect((await sink.close()).preview).toBe("a".repeat(before));
  });
});

describe("the follow-up of an approved command", () => {
  it("hides a stored value the follow-up's cut falls in", async () => {
    const text = `${"a".repeat(30)} ${VALUE} and more`;
    await sendExecApprovalFollowupResult(
      { approvalId: "approval-1", command: "sample", host: "gateway", sessionKey: "agent:ops:main" },
      { status: "completed", output: text, exitCode: 0 },
      (whole) => renderApprovedRunOutput({ text: whole }, 40),
    );
    const sent = JSON.stringify(followupMock.mock.calls[0]?.[0]);
    expect(sent).toContain(`${"a".repeat(30)} [masked]`);
    expect(sent).not.toContain(VALUE.slice(0, 8));
  });

  it("gives a link with a token whole where the output is kept as written, and hides the token elsewhere", async () => {
    const link = `https://app.example.test/cb?client_id=app-1&token=${LINK_VALUE}`;
    const target = {
      approvalId: "approval-2",
      command: "sample",
      host: "gateway",
      sessionKey: "agent:ops:main",
    } as const;
    const result = { status: "completed", output: `Open ${link} not ${VALUE}`, exitCode: 0 } as const;
    await sendExecApprovalFollowupResult({ ...target, asWritten: true }, result);
    await sendExecApprovalFollowupResult(target, result);
    // A key with a known beginning as well as a labelled one.
    const line = `line ${["ek", "live", "0".repeat(22)].join("_")}`;
    await sendExecApprovalFollowupResult({ ...target, asWritten: true }, { ...result, output: line });
    await sendExecApprovalFollowupResult(target, { ...result, output: line });
    const shown = followupMock.mock.calls.slice(2).map(([params]) => JSON.stringify(params).includes(line));
    expect(shown).toEqual([true, false]);
    const [kept, guessed] = followupMock.mock.calls.map(([params]) => JSON.stringify(params));
    expect(kept).toContain(`Open ${link} not [masked]`);
    expect(guessed).not.toContain(LINK_VALUE);
    expect(guessed).not.toContain(VALUE);
  });
});
