import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it } from "vitest";
import { formatR2NudgeText } from "../acp/harness-nudge/rules.js";
import { createExecTool } from "./bash-tools.exec.js";
import { notifyNativeExecRepoCompaction, resetNativeExecRepoNudgeStateForTests } from "./exec-repo-nudge-state.js";
import { createNativeExecRepoNudgeHook } from "./exec-repo-nudge.js";
import { createEmbeddedRunQueueHandle } from "./pi-embedded-runner/run/queue-handle.js";
import { __testing, clearActiveEmbeddedRun, setActiveEmbeddedRun } from "./pi-embedded-runner/runs.js";
import { splitSdkTools } from "./pi-embedded-runner/tool-split.js";
import { __testingArmedSteers } from "./steering-armed.js";
import { __testingPendingSteers } from "./steering-pending.js";
import { createTestModelRuntime } from "./test-helpers/pi-test-model-runtime.js";
import type { AnyAgentTool } from "./tools/common.js";
import { resetRunTurnOriginsForTest } from "./turn-origin.js";

/**
 * Integration proof through the real embedded Pi runner path:
 * real `createAgentSession` + real `createExecTool` + `splitSdkTools` (`toToolDefinitions`)
 * + real `createEmbeddedRunQueueHandle` / `setActiveEmbeddedRun` + real `steerSystemEntryIntoActiveRun`
 * against a real temp clone-root directory (`repos/widget` and `repos/billing`).
 */

const SESSION_ID = "session-r2-real-pi";
const SESSION_KEY = "agent:dev-worker:subagent:a2a-real-pi-r2";

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model: Model<"openai-completions"> = {
  id: "test-model",
  name: "Test model",
  api: "openai-completions",
  provider: "test-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    stopReason,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    timestamp: Date.now(),
  };
}

function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => (block && typeof block === "object" && "text" in block ? String(block.text) : ""))
    .join("\n");
}

const sessions: AgentSession[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  resetNativeExecRepoNudgeStateForTests();
  resetRunTurnOriginsForTest();
  __testingArmedSteers.reset();
  __testingPendingSteers.reset();
  __testing.resetActiveEmbeddedRuns();
  for (const session of sessions.splice(0)) {
    session.dispose();
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("Arc-native exec R2 nudge through the real embedded Pi runner", () => {
  it("steers R2 once on an unsearched temp clone-root exec read, stays silent on repeats and after context_search, and re-arms after compaction", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "arc-r2-real-pi-"));
    tempDirs.push(tempRoot);
    await fs.mkdir(path.join(tempRoot, "repos", "widget", "src"), { recursive: true });
    await fs.writeFile(path.join(tempRoot, "repos", "widget", "src", "app.ts"), "export const WIDGET_TOKEN = 42;\n");
    await fs.mkdir(path.join(tempRoot, "repos", "billing", "src"), { recursive: true });
    await fs.writeFile(
      path.join(tempRoot, "repos", "billing", "src", "invoice.ts"),
      "export const INVOICE_OK = true;\n",
    );

    const sessionManager = SessionManager.inMemory("r2-real-pi");
    const hook = createNativeExecRepoNudgeHook({
      agentId: "dev-worker",
      sessionKey: SESSION_KEY,
      sessionId: SESSION_ID,
      sandboxed: false,
      agentProfile: "coding",
      isOpenPublicSession: false,
      contextSearchReachable: true,
      getBranchEntries: () => sessionManager.getBranch(),
      deps: {
        readSearchedRepos: () => [],
        readConnectedRepos: () => ["acme/widget", "acme/billing"],
      },
    });
    expect(hook).toBeDefined();

    const execTool = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      cwd: tempRoot,
      sessionKey: SESSION_KEY,
    });
    const contextSearchTool: AnyAgentTool = {
      name: "context_search",
      label: "context_search",
      description: "Search repository memory",
      parameters: Type.Object({
        query: Type.String(),
        repos: Type.Optional(Type.Array(Type.String())),
      }),
      execute: async () => ({
        content: [{ type: "text", text: "Repos:\n- acme/billing: searched (1 hit)" }],
        details: {},
      }),
    };

    const { customTools } = splitSdkTools({
      tools: [execTool as unknown as AnyAgentTool, contextSearchTool],
      sandboxEnabled: false,
      onToolExecuted: hook!.onToolExecuted,
    });

    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({
      cwd: tempRoot,
      agentDir: tempRoot,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
    });
    const { session } = await createAgentSession({
      cwd: tempRoot,
      modelRuntime: (await createTestModelRuntime(model)).runtime,
      model,
      noTools: "builtin",
      customTools,
      resourceLoader,
      sessionManager,
      settingsManager,
    });
    session.agent.steeringMode = "all";
    sessions.push(session);

    const calls: string[][] = [];
    const scriptedResponses: AssistantMessage[] = [
      // Turn 1 call 1: read code in unsearched repos/widget -> should steer R2 once.
      assistant(
        [
          {
            type: "toolCall",
            id: "exec-1",
            name: "exec",
            arguments: { command: "cd repos/widget && cat src/app.ts" },
          },
        ],
        "toolUse",
      ),
      // Turn 1 call 2: read code in repos/widget again -> should NOT steer a second R2.
      assistant(
        [
          {
            type: "toolCall",
            id: "exec-2",
            name: "exec",
            arguments: { command: "cat repos/widget/src/app.ts" },
          },
        ],
        "toolUse",
      ),
      // Turn 1 call 3: search acme/billing first.
      assistant(
        [
          {
            type: "toolCall",
            id: "search-billing",
            name: "context_search",
            arguments: { query: "invoice", repos: ["acme/billing"] },
          },
        ],
        "toolUse",
      ),
      // Turn 1 call 4: read code in searched repos/billing -> should stay silent.
      assistant(
        [
          {
            type: "toolCall",
            id: "exec-billing",
            name: "exec",
            arguments: { command: "cd repos/billing && cat src/invoice.ts" },
          },
        ],
        "toolUse",
      ),
      // Turn 1 call 5: finish turn 1.
      assistant([{ type: "text", text: "TURN_1_DONE" }], "stop"),
      // Turn 2 (post-compaction) call 6: read repos/widget again -> R2 re-arms and steers once.
      assistant(
        [
          {
            type: "toolCall",
            id: "exec-post-compact",
            name: "exec",
            arguments: { command: "cd repos/widget && cat src/app.ts" },
          },
        ],
        "toolUse",
      ),
      // Turn 2 call 7: finish turn 2.
      assistant([{ type: "text", text: "TURN_2_DONE" }], "stop"),
    ];

    const streamFn: StreamFn = (_model, context) => {
      const idx = calls.length;
      calls.push(context.messages.map(messageText));
      const message = scriptedResponses[idx] ?? assistant([{ type: "text", text: "DONE" }], "stop");
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
      stream.end();
      return stream;
    };
    session.agent.streamFunction = streamFn;

    const runAbort = new AbortController();
    const handle = createEmbeddedRunQueueHandle({
      session,
      isCompacting: () => false,
      abort: () => runAbort.abort(),
      origin: { provider: "webchat" },
      runAbortSignal: runAbort.signal,
    });
    setActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);

    try {
      await session.prompt("Inspect widget and billing.");

      const widgetNudge = formatR2NudgeText("acme/widget");
      const billingNudge = formatR2NudgeText("acme/billing");

      expect(calls).toHaveLength(5);
      // Real exec output reached the model.
      expect(calls[1]?.some((text) => text.includes("WIDGET_TOKEN = 42"))).toBe(true);
      // Steer landed immediately before call 2 with exact approved R2 text.
      expect(calls[1]?.filter((text) => text.includes(widgetNudge))).toHaveLength(1);
      // Second read of repos/widget produced no duplicate steer (count stays 1 across remaining calls).
      expect(calls[2]?.filter((text) => text.includes(widgetNudge))).toHaveLength(1);
      // Reading repos/billing after searching acme/billing produced zero billing nudges.
      expect(calls[4]?.some((text) => text.includes("INVOICE_OK = true"))).toBe(true);
      expect(calls[4]?.filter((text) => text.includes(billingNudge))).toHaveLength(0);

      // Compaction re-arms R2 on the next turn.
      notifyNativeExecRepoCompaction(SESSION_KEY);
      await session.prompt("Inspect widget again after compaction.");

      expect(calls).toHaveLength(7);
      expect(calls[6]?.filter((text) => text.includes(widgetNudge))).toHaveLength(2);
    } finally {
      clearActiveEmbeddedRun(SESSION_ID, handle, SESSION_KEY);
    }
  });
});
