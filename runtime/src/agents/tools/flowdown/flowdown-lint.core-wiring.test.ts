/**
 * Wiring pin for the flowdown_lint core tool registration (lane flowlint).
 *
 * The defect this pins, live on mai on 2026-08-31 (five hits between 11:02 and
 * 15:59, `[tools] flowdown_lint failed: Cannot read properties of undefined
 * (reading 'run')`):
 *
 * `installCoreAgentTools` builds a LOCAL recorder `api` whose `runtime` carries
 * only `subagent`, `sessionInput` and `logging`. The flowdown_lint registration
 * hands that object to `createFlowdownLintTool` as its `getRuntime`, cast
 * `as never`. The lint's semantic pass calls `runtime.preparedAgentTask.run`,
 * and `preparedAgentTask` is not on the recorder -- so the tool throws a
 * TypeError at the compile gate.
 *
 * Before chunk 23's flip (1af64c38d) the same registration read
 * `() => api.runtime` off the real `PluginApi`, whose runtime is a full
 * `PluginRuntime`. The `as never` cast is what let the missing member through
 * the type-check: this file is the behavioural half of that guard, and dropping
 * the cast is the compile-time half.
 *
 * This is a WIRING pin: it drives the real registration list, not a double.
 * Every test here fails at head with the live TypeError.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeEasyDb, setEasyDbPathForTests } from "../../../easy-db/database.js";
import {
  closeOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../../easy-db/orchestration-store.js";
import { coreToolFactories } from "../../../plugins/core-registrations.js";

// Side-effect import: the module calls `installCoreAgentTools()` at the bottom,
// which is exactly how the gateway installs these tools (server.impl.ts).
import "../../../agents/tools/core-tools-install.js";

const SOURCE = `# Flow: core-wiring-lint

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

type ToolLike = {
  name?: string;
  execute: (id: string, params: Record<string, unknown>, ctx?: unknown) => Promise<any>;
};

function registeredFlowdownLintTool(ctx: {
  workspaceDir: string;
  agentId: string;
  sessionKey: string;
}): ToolLike {
  const factories = coreToolFactories();
  expect(factories.length).toBeGreaterThan(0);
  for (const factory of factories) {
    let built: unknown;
    try {
      built = factory(ctx as unknown);
    } catch {
      continue;
    }
    if (
      built &&
      typeof built === "object" &&
      (built as { name?: unknown }).name === "flowdown_lint"
    ) {
      return built as ToolLike;
    }
  }
  throw new Error("flowdown_lint is not registered as a core tool factory");
}

let directory: string;
let workspace: string;
let flowPath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "flowdown-lint-core-wiring-"));
  workspace = join(directory, "workspace");
  flowPath = join(workspace, "flows", "core-wiring-lint", "FLOW.md");
  mkdirSync(join(workspace, "flows", "core-wiring-lint"), { recursive: true });
  writeFileSync(flowPath, SOURCE, "utf8");
  setEasyDbPathForTests(join(directory, "easy.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closeEasyDb();
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("flowdown_lint core registration wiring", () => {
  it("hands the lint a runtime that can start a prepared passthrough task", async () => {
    const ctx = {
      workspaceDir: workspace,
      agentId: "main",
      sessionKey: "agent:main:core-wiring",
    };
    const tool = registeredFlowdownLintTool(ctx);

    // At head this rejects with
    // `TypeError: Cannot read properties of undefined (reading 'run')`,
    // which is the live mai failure.
    const result = await tool.execute("lint", { path: flowPath }, ctx);
    const report = JSON.parse(result.content[0].text) as Record<string, any>;

    // Pass 1 is clean on this fixture, so the semantic pass must have been
    // reached. What matters is that the runtime was usable: the lint either
    // started the hidden task (PENDING) or refused BY NAME. It must never
    // refuse for want of the prepared-task surface, and it must never throw.
    expect(report.semanticLint?.reason).not.toBe("passthrough_prepared_task_unavailable");
    expect(report.semanticLint?.reason).not.toBe("passthrough_runtime_unavailable");
    expect(report.result).toBe("PENDING");
    expect(typeof report.semanticLint?.hiddenSessionKey).toBe("string");
  });

  it("does not leave a semantic-lint record stranded pending when the task cannot start", async () => {
    // Control for the retry that "cleared" the defect on mai: the first call
    // inserts a `pending` row and only then starts the task, so a throw between
    // the two makes every LATER call report PENDING for a lint whose task was
    // never started -- a compile gate that can never resolve.
    const ctx = {
      workspaceDir: workspace,
      agentId: "main",
      sessionKey: "agent:main:core-wiring-retry",
    };
    const tool = registeredFlowdownLintTool(ctx);

    const first = JSON.parse((await tool.execute("lint", { path: flowPath }, ctx)).content[0].text);
    const second = JSON.parse((await tool.execute("lint", { path: flowPath }, ctx)).content[0].text);

    // The second call must agree with the first about whether a task is running.
    // At head the first call throws and the second answers PENDING off the
    // orphaned row, which is the shape that made this read as "retry clears it".
    expect(second.result).toBe(first.result);
  });
});
