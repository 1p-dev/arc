import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  completeFlowdownSemanticLint,
  inspectCurrentFlowdownSemanticLint,
  startFlowdownSemanticLint,
} from "../../runtime/src/flowdown/builds/semantic-lint-registry.js";
import { inspectFlowdownOperatorPreflight } from "../../runtime/src/flowdown/builds/operator-preflight.js";
import { FLOWDOWN_LINT_ROUTING_SCOPE } from "../../runtime/src/agents/routing/needs.js";
import { createFlowdownLintTool } from "../../runtime/src/agents/tools/flowdown/flowdown-lint.js";
import {
  buildPass2SystemPrompt,
  parsePass2Response,
  resolvePass2SkillCandidates,
} from "../../runtime/src/flowdown/lib/pass2.js";
import { pass2LintSkillCandidates } from "../../runtime/src/flowdown/runtime/shipped-paths.js";

const SOURCE = `# Flow: semantic-lint-test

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

const SEMANTIC_RULES = [
  "D2", "E5", "L2", "L5", "L6", "L7", "L9", "L13",
  "C4", "C5", "C8", "Q1", "Y2", "K2",
];

function semanticResponse(overrides: Record<string, string> = {}): string {
  return SEMANTIC_RULES.map((rule) => overrides[rule] ?? `PASS ${rule}`).join("\n");
}

function preparedRuntime(challengeText = semanticResponse(), challengeError?: string) {
  const start = vi.fn((params: { taskId?: string }) => ({
    taskId: params.taskId!,
    hiddenSessionKey: `agent:passthrough:prepared-task:${params.taskId!}`,
  }));
  const run = vi.fn(async (params: any) => {
    if (challengeError) {
      await params.prepareError?.({ taskId: params.taskId, error: new Error(challengeError) });
      return {
        taskId: params.taskId,
        hiddenSessionKey: `agent:passthrough:prepared-task:${params.taskId}`,
        status: "failed",
      };
    }
    await params.prepareResult?.({ taskId: params.taskId, text: challengeText });
    return {
      taskId: params.taskId,
      hiddenSessionKey: `agent:passthrough:prepared-task:${params.taskId}`,
      status: "complete",
    };
  });
  return { start, run, get: () => ({ preparedAgentTask: { start, run } }) as any };
}

let directory: string;
let workspace: string;
let flowPath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "flowdown-semantic-lint-"));
  workspace = join(directory, "workspace");
  flowPath = join(workspace, "flows", "semantic-lint-test", "FLOW.md");
  mkdirSync(join(workspace, "flows", "semantic-lint-test"), { recursive: true });
  writeFileSync(flowPath, SOURCE, "utf8");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "plugin.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("Flowdown semantic lint", () => {
  it("keeps the Flowdown authoring skill frontmatter valid", () => {
    const authoringSkill = readFileSync(
      new URL("../../runtime/assets/skills/flowdown/SKILL.md", import.meta.url),
      "utf8",
    );

    expect(authoringSkill).toMatch(/^---\nname: flowdown\n/);
  });

  it("keeps canonical Flowdown headings out of the sentence-case warning", () => {
    const { systemPrompt, misconfigured } = buildPass2SystemPrompt([]);

    expect(misconfigured).toBe(false);
    expect(systemPrompt).toContain("Never apply this rule to the fixed Flowdown headings");
    expect(systemPrompt).toContain("`## What This Process Needs`");
    expect(systemPrompt).toContain("`## On Flow Error`");
  });

  it("parses a named semantic finding without leaking its separator into the message", () => {
    const results = parsePass2Response(
      semanticResponse({ Y2: "WARN Y2 ## Description: prose uses title case." }),
    );

    expect(results).toContainEqual(expect.objectContaining({
      rule: "Y2",
      status: "warning",
      step: "## Description",
      message: "prose uses title case.",
    }));
  });

  it("treats a semantic finding without a location as incomplete linter output", () => {
    const results = parsePass2Response(
      semanticResponse({ Y2: "WARN Y2: section headings use title case." }),
    );

    expect(results).toContainEqual(expect.objectContaining({
      rule: "Y2",
      status: "skip",
      step: null,
      message: expect.stringContaining("must name the exact step or section"),
    }));
  });

  it("does not authorise compilation from a semantic finding without a location", async () => {
    const runtime = preparedRuntime();
    const tool = createFlowdownLintTool(
      workspace,
      "main",
      "agent:main:test",
      { agentId: "main", sessionKey: "agent:main:test" },
      runtime.get,
    );

    const result = await tool.execute("lint", { path: flowPath });
    const report = JSON.parse(result.content[0].text) as Record<string, any>;
    const prepared = runtime.start.mock.calls[0]![0] as any;
    const delivered = await prepared.prepareResult({
      taskId: report.semanticLint.id,
      text: semanticResponse({ Y2: "WARN Y2: section headings use title case." }),
    });

    expect(delivered).toMatchObject({
      severity: "warn",
      data: { semanticStatus: "incomplete" },
    });
  });

  /**
   * mai, and the reason pass-2 lint was dead there (verify-66 D2). The
   * compiler library moved into the runtime package, so `__dirname` became
   * `.../player-one/dist/plugin-sdk`, and the ladder must reach the package's
   * own shipped skill from that anchor -- since ruling R4 that is
   * `<package root>/assets/skill-data/flowdown-lint/SKILL.md`, the two-up
   * rung. Pinned from an anchor two levels inside dist with nothing else
   * near it.
   */
  it("finds the packaged lint skill from a module two levels inside dist", () => {
    const packageRoot = join(directory, "player-one");
    const installed = join(
      packageRoot,
      "assets",
      "skill-data",
      "flowdown-lint",
      "SKILL.md",
    );

    const candidates = pass2LintSkillCandidates({
      moduleDir: join(packageRoot, "dist", "plugin-sdk"),
      home: join(directory, "operator-home"),
      cwd: join(directory, "elsewhere"),
    });

    expect(candidates).toContain(installed);
    // ...and it is the answer, not merely present: nothing nearer exists.
    mkdirSync(dirname(installed), { recursive: true });
    writeFileSync(installed, "---\nname: flowdown-lint\n---\n\nrules\n");
    expect(candidates.find((c) => existsSync(c))).toBe(installed);
  });

  it("finds the packaged lint skill from a module at the dist root", () => {
    const packageRoot = join(directory, "pkg-flat");
    const candidates = resolvePass2SkillCandidates(join(packageRoot, "dist"));

    expect(candidates).toContain(
      join(packageRoot, "assets", "skill-data", "flowdown-lint", "SKILL.md"),
    );
  });

  it("returns pending, delegates through the prepared task service, and stores a source-bound failure", async () => {
    const runtime = preparedRuntime();
    const tool = createFlowdownLintTool(
      workspace,
      "main",
      "agent:main:test",
      { agentId: "main", sessionKey: "agent:main:test" },
      runtime.get,
    );

    const result = await tool.execute("lint", { path: flowPath });
    const report = JSON.parse(result.content[0].text) as Record<string, any>;

    expect(report).toMatchObject({
      result: "PENDING",
      semanticLint: {
        status: "pending",
        id: expect.any(String),
        hiddenSessionKey: expect.stringMatching(/^agent:passthrough:prepared-task:/),
      },
      message: expect.stringContaining("start the lint again from scratch"),
    });
    expect(runtime.start).toHaveBeenCalledOnce();
    expect(runtime.run).toHaveBeenCalledOnce();
    // Both passes run under the lint's own routing scope, so an operator rule can route them and, with none, they
    // stay on the default chain instead of the scope the passthrough route role would give them.
    expect(runtime.run.mock.calls[0]![0]).toMatchObject({
      suppressResultDelivery: true,
      agentId: "passthrough",
      routingScope: FLOWDOWN_LINT_ROUTING_SCOPE,
    });
    expect(runtime.run.mock.calls[0]![0].prompt).toContain("reverse order");
    const prepared = runtime.start.mock.calls[0]![0] as any;
    expect(prepared).toMatchObject({
      targetSessionKey: "agent:main:test",
      sourceTool: "flowdown_lint",
      agentId: "passthrough",
      routingScope: FLOWDOWN_LINT_ROUTING_SCOPE,
    });
    expect(prepared.prompt).toContain("L13");
    expect(prepared.prompt).toContain("listed order");
    expect(prepared.attachments.map((attachment: { name: string }) => attachment.name)).toEqual([
      "FLOW.md",
      "REVIEW.md",
      "PASS-1.json",
    ]);

    const delivered = await prepared.prepareResult({
      taskId: report.semanticLint.id,
      text: "FAIL L13 Step 1: the branching rules contradict the stated cumulative behaviour.",
    });
    expect(delivered).toMatchObject({
      severity: "error",
      data: { semanticStatus: "fail" },
    });

    const preflight = inspectFlowdownOperatorPreflight(flowPath, SOURCE);
    const stored = inspectCurrentFlowdownSemanticLint({
      sourceHash: preflight.sourceHash,
      reviewHash: preflight.reviewHash,
      flowPath,
      workspaceId: "",
    });
    expect(stored).toMatchObject({
      id: report.semanticLint.id,
      status: "fail",
    });
    expect(stored.results).toContainEqual(
      expect.objectContaining({ rule: "L13", status: "error" }),
    );
  });

  it("marks a semantic lint interrupted by a gateway restart as incomplete", () => {
    const preflight = inspectFlowdownOperatorPreflight(flowPath, SOURCE);
    const pending = startFlowdownSemanticLint({
      sourceHash: preflight.sourceHash,
      reviewHash: preflight.reviewHash,
      flowPath,
      workspaceId: "",
    });

    closeDb();

    const restored = inspectCurrentFlowdownSemanticLint({
      sourceHash: preflight.sourceHash,
      reviewHash: preflight.reviewHash,
      flowPath,
      workspaceId: "",
    });
    expect(restored).toMatchObject({
      id: pending.id,
      status: "incomplete",
      error: "Semantic lint was interrupted before completion.",
    });
  });

  it("classifies linter configuration errors as an incomplete process, not a flow failure", async () => {
    const runtime = preparedRuntime();
    const tool = createFlowdownLintTool(
      workspace,
      "main",
      "agent:main:test",
      { agentId: "main", sessionKey: "agent:main:test" },
      runtime.get,
    );

    const result = await tool.execute("lint", { path: flowPath });
    const report = JSON.parse(result.content[0].text) as Record<string, any>;
    const prepared = runtime.start.mock.calls[0]![0] as any;
    const delivered = await prepared.prepareResult({
      taskId: report.semanticLint.id,
      text: "FAIL Z1: canonical lint skill is unavailable.",
    });

    expect(delivered).toMatchObject({
      severity: "warn",
      data: { semanticStatus: "incomplete" },
    });
    expect(inspectCurrentFlowdownSemanticLint({
      sourceHash: report.semanticLint.sourceHash,
      reviewHash: report.semanticLint.reviewHash,
      flowPath,
      workspaceId: "",
    })).toMatchObject({ status: "incomplete" });
  });

  it("passes complete healthy lint output without requiring a Z1 verdict", async () => {
    const runtime = preparedRuntime();
    const tool = createFlowdownLintTool(
      workspace,
      "main",
      "agent:main:test",
      { agentId: "main", sessionKey: "agent:main:test" },
      runtime.get,
    );

    const result = await tool.execute("lint", { path: flowPath });
    const report = JSON.parse(result.content[0].text) as Record<string, any>;
    const prepared = runtime.start.mock.calls[0]![0] as any;
    const delivered = await prepared.prepareResult({
      taskId: report.semanticLint.id,
      text: semanticResponse(),
    });

    expect(delivered).toMatchObject({
      severity: "info",
      data: { semanticStatus: "pass" },
    });
    expect(inspectCurrentFlowdownSemanticLint({
      sourceHash: report.semanticLint.sourceHash,
      reviewHash: report.semanticLint.reviewHash,
      flowPath,
      workspaceId: "",
    })).toMatchObject({ status: "pass" });
  });

  it("keeps legitimate findings when an independent review disagrees with a clean result", async () => {
    const runtime = preparedRuntime(semanticResponse({
      L13: "FAIL L13 Return: the stated outcome contradicts the decision branch.",
      Q1: "WARN Q1 Return: define which result should be returned.",
      D2: "WARN D2 ## Description: description omits the failure outcome.",
    }));
    const tool = createFlowdownLintTool(
      workspace,
      "main",
      "agent:main:test",
      { agentId: "main", sessionKey: "agent:main:test" },
      runtime.get,
    );

    const result = await tool.execute("lint", { path: flowPath });
    const report = JSON.parse(result.content[0].text) as Record<string, any>;
    const prepared = runtime.start.mock.calls[0]![0] as any;
    const delivered = await prepared.prepareResult({
      taskId: report.semanticLint.id,
      text: semanticResponse(),
    });

    expect(delivered).toMatchObject({
      severity: "error",
      data: { semanticStatus: "fail" },
    });
    const stored = inspectCurrentFlowdownSemanticLint({
      sourceHash: report.semanticLint.sourceHash,
      reviewHash: report.semanticLint.reviewHash,
      flowPath,
      workspaceId: "",
    });
    expect(stored.status).toBe("fail");
    expect(stored.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: "L13", status: "error" }),
      expect.objectContaining({ rule: "Q1", status: "warning" }),
      expect.objectContaining({ rule: "D2", status: "warning" }),
    ]));
  });

  it("does not authorise compilation when the independent review cannot complete", async () => {
    const runtime = preparedRuntime(semanticResponse(), "challenge unavailable");
    const tool = createFlowdownLintTool(
      workspace,
      "main",
      "agent:main:test",
      { agentId: "main", sessionKey: "agent:main:test" },
      runtime.get,
    );

    const result = await tool.execute("lint", { path: flowPath });
    const report = JSON.parse(result.content[0].text) as Record<string, any>;
    const prepared = runtime.start.mock.calls[0]![0] as any;
    const delivered = await prepared.prepareResult({
      taskId: report.semanticLint.id,
      text: semanticResponse(),
    });

    expect(delivered).toMatchObject({
      severity: "warn",
      data: { semanticStatus: "incomplete" },
    });
    expect(inspectCurrentFlowdownSemanticLint({
      sourceHash: report.semanticLint.sourceHash,
      reviewHash: report.semanticLint.reviewHash,
      flowPath,
      workspaceId: "",
    })).toMatchObject({ status: "incomplete", error: "challenge unavailable" });
  });

  it("never treats an empty or damaged stored pass as compilation authority", () => {
    const preflight = inspectFlowdownOperatorPreflight(flowPath, SOURCE);
    const empty = startFlowdownSemanticLint({
      sourceHash: preflight.sourceHash,
      reviewHash: preflight.reviewHash,
      flowPath,
      workspaceId: "",
    });
    completeFlowdownSemanticLint({ id: empty.id, status: "pass", results: [] });

    let stored = inspectCurrentFlowdownSemanticLint({
      sourceHash: preflight.sourceHash,
      reviewHash: preflight.reviewHash,
      flowPath,
      workspaceId: "",
    });
    expect(stored.status).toBe("incomplete");

    getDb()
      .prepare("UPDATE flow_semantic_lint_results SET status = 'pass', results = '{' WHERE id = ?")
      .run(empty.id);
    stored = inspectCurrentFlowdownSemanticLint({
      sourceHash: preflight.sourceHash,
      reviewHash: preflight.reviewHash,
      flowPath,
      workspaceId: "",
    });
    expect(stored.status).toBe("incomplete");
  });
});
