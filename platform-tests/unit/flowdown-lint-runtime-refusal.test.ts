/**
 * flowdown_lint must refuse BY NAME when its passthrough runtime cannot start a
 * prepared task, and must never leave a semantic-lint record stranded pending
 * (lane flowlint, defect reproduced live on mai 2026-08-31).
 *
 * Head behaviour, both defects:
 *   - the tool guards `!runtime` but not `!runtime.preparedAgentTask`, so a
 *     runtime missing that member throws
 *     `TypeError: Cannot read properties of undefined (reading 'run')`;
 *   - `startFlowdownSemanticLint` inserts a `pending` row BEFORE the task
 *     starts, so any throw in between leaves a record that every later call
 *     reports as PENDING for a task that was never started. That is what made
 *     the defect read as "intermittent, retry clears it": the retry does not
 *     clear it, it hides it behind a gate that can never resolve.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { createFlowdownLintTool } from "../../runtime/src/agents/tools/flowdown/flowdown-lint.js";
import { inspectFlowdownOperatorPreflight } from "../../runtime/src/flowdown/builds/operator-preflight.js";
import { inspectCurrentFlowdownSemanticLint } from "../../runtime/src/flowdown/builds/semantic-lint-registry.js";
import { readFileSync } from "node:fs";

const SOURCE = `# Flow: lint-runtime-refusal

> Return a supplied message without changing external state.

## Shape

\`state-machine\`

## Description

This verification flow returns a supplied message. It has no external side effects.

## Entry Point

Called with:

- \`message\` (string, required) -- the message to return.

## Healing

### Safe to fix

- Generated artifact defects that preserve the returned message.

### Warn operator

- Any proposed change to the input or returned result.

### Notes

Keep this direct-callable flow read-only.

## Steps

### Return

Return the supplied message.

## On Flow Error

Return a failure result without exposing internal details, then **STOP**.
`;

let directory: string;
let workspace: string;
let flowPath: string;

const SESSION_KEY = "agent:main:lint-runtime-refusal";

function lintTool(getRuntime?: () => any) {
  return createFlowdownLintTool(
    workspace,
    "main",
    SESSION_KEY,
    { agentId: "main", sessionKey: SESSION_KEY },
    getRuntime as never,
  );
}

function report(result: { content: { text: string }[] }): Record<string, any> {
  return JSON.parse(result.content[0]!.text) as Record<string, any>;
}

function storedStatus(): string {
  const preflight = inspectFlowdownOperatorPreflight(flowPath, readFileSync(flowPath, "utf8"));
  return inspectCurrentFlowdownSemanticLint({
    sourceHash: preflight.sourceHash,
    reviewHash: preflight.reviewHash,
    flowPath,
    workspaceId: "",
  }).status;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "flowdown-lint-refusal-"));
  workspace = join(directory, "workspace");
  flowPath = join(workspace, "flows", "lint-runtime-refusal", "FLOW.md");
  mkdirSync(join(workspace, "flows", "lint-runtime-refusal"), { recursive: true });
  writeFileSync(flowPath, SOURCE, "utf8");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("flowdown_lint passthrough runtime refusals", () => {
  it("refuses by name when the runtime carries no prepared-task surface", async () => {
    // The exact shape the core-tools recorder had: subagent + sessionInput +
    // logging, no preparedAgentTask. At head this throws the live TypeError.
    const recorderShapedRuntime = { subagent: {}, sessionInput: {}, logging: {} };

    const result = await lintTool(() => recorderShapedRuntime).execute("lint", { path: flowPath });
    const output = report(result);

    expect(output.result).toBe("INCOMPLETE");
    expect(output.semanticLint.reason).toBe("passthrough_prepared_task_unavailable");
    expect(String(output.semanticLint.message)).toMatch(/prepared/i);
  });

  it("writes no semantic-lint record when it refuses for want of a runtime", async () => {
    await lintTool(() => ({ subagent: {}, sessionInput: {}, logging: {} })).execute("lint", {
      path: flowPath,
    });

    expect(storedStatus()).toBe("missing");
  });

  it("control: a runtime with a prepared-task surface does start the hidden task", async () => {
    // The positive control on the same fixture, so "refuses" above cannot pass
    // against an inert fixture: the same flow, the same tool, a usable runtime.
    const start = vi.fn((params: { taskId?: string }) => ({
      taskId: params.taskId!,
      hiddenSessionKey: `agent:passthrough:prepared-task:${params.taskId!}`,
    }));
    const run = vi.fn(async () => ({ status: "complete" }));

    const output = report(
      await lintTool(() => ({ preparedAgentTask: { start, run } })).execute("lint", {
        path: flowPath,
      }),
    );

    expect(output.result).toBe("PENDING");
    expect(start).toHaveBeenCalledTimes(1);
    expect(storedStatus()).toBe("pending");
  });

  it("completes the record as incomplete when starting the prepared task throws", async () => {
    // A throw between the `pending` INSERT and the task start must not strand
    // the record: at head it does, and every later call then answers PENDING
    // for a task that was never started.
    const throwingRuntime = {
      preparedAgentTask: {
        run: vi.fn(async () => ({ status: "complete" })),
        start: vi.fn(() => {
          throw new Error("subagent_slot_unbound");
        }),
      },
    };

    const first = report(
      await lintTool(() => throwingRuntime).execute("lint", { path: flowPath }),
    );
    expect(first.result).toBe("INCOMPLETE");
    expect(String(first.semanticLint.error)).toContain("subagent_slot_unbound");
    expect(storedStatus()).not.toBe("pending");

    // The retry must agree with the first call rather than reporting a phantom
    // PENDING off the orphaned row.
    const second = report(
      await lintTool(() => throwingRuntime).execute("lint", { path: flowPath }),
    );
    expect(second.result).toBe("INCOMPLETE");
  });
});

describe("recovering a semantic-lint record stranded pending", () => {
  // RECOVERY pin, not a defect pin: it passes with the fix reverted, and it is
  // here because nothing pinned the path the deploy depends on. mai carries
  // three rows stuck `pending` from the TypeError (latest 2026-08-31 13:59:54
  // UTC), and the question that decides whether the first post-fix lint works
  // is whether a stranded row is reaped and re-lintable rather than answered
  // off. `resetInterruptedSemanticLints` runs on every store OPEN, so the
  // restart that carries a deploy is the reaper.
  it("reaps the stranded row on the next store open and starts a fresh lint", async () => {
    const start = vi.fn((params: { taskId?: string }) => ({
      taskId: params.taskId!,
      hiddenSessionKey: `agent:passthrough:prepared-task:${params.taskId!}`,
    }));
    const run = vi.fn(async () => ({ status: "complete" }));
    const runtime = () => ({ preparedAgentTask: { start, run } });

    const first = report(await lintTool(runtime).execute("lint", { path: flowPath }));
    expect(first.result).toBe("PENDING");
    expect(storedStatus()).toBe("pending");

    // The runtime restarts. Dropping the connection makes the next read reopen
    // the store, which is where the interrupted-lint repair runs.
    closeDb();
    expect(storedStatus()).toBe("incomplete");

    // The next lint must dispatch NEW work rather than report the dead record.
    const second = report(await lintTool(runtime).execute("lint", { path: flowPath }));
    expect(second.result).toBe("PENDING");
    expect(second.semanticLint.id).not.toBe(first.semanticLint.id);
    expect(start).toHaveBeenCalledTimes(2);
  });
});
