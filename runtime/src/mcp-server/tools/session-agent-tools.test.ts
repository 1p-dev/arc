/**
 * The agent's own tools on a coding harness's session MCP
 * (`session-agent-tools.ts`): which door they come through and with what, how
 * each is served, and the cases that must never be served or run: a denied
 * tool, a session that no longer stands, a door that refuses, a schema that
 * will not convert, and a refusal or fault inside the tool.
 */

import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  holdHarnessTurnOrigin,
  readHarnessTurnOrigin,
  resetHarnessTurnOriginsForTests,
} from "../../acp/control-plane/harness-turn-origin.js";
import { HARNESS_SESSION_MCP_TOOL_DENY } from "../../agents/harness-permissions/index.js";
import { helperInheritsOwnerAuthority } from "../../agents/helper-owner-authority.js";
import { applyOwnerOnlyToolPolicy } from "../../agents/tool-policy.js";
import { harnessSecretValues } from "../../agents/tool-result-mask/harness-secrets.js";
import { scrubHarnessText } from "../../agents/tool-result-mask/harness-text.js";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import { errorResult, ToolInputError } from "../../agents/tools/common.js";
import { createLockTool } from "../../agents/tools/lock-tool.js";
import { createOperatorAnswerTool } from "../../agents/tools/operator/answer.js";
import { jsonToolResultWithBlocks } from "../../agents/tools/registry/tool-result.js";
import { createRunNoticeTool, RUN_NOTICE_TOOL_NAME } from "../../agents/tools/run-notice-tool.js";
import { currentTurnUseScope, effectiveTurnUseContext, runInTurnUseScope } from "../../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { invokeAgentDoorTool } from "../../gateway/agent-tool-door-invoke.js";
import type { AgentToolDoorInput } from "../../gateway/agent-tool-door.js";
import type { WebhookEndpoint } from "../../infra/webhook-endpoints.js";
import { buildFileToolContent } from "../../plugin-sdk/tool-file-content.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import type { McpSessionActor } from "../session-actor.js";
import { McpToolError } from "../tool-definition.js";
import { runMcpSessionTool } from "../tool-runner.js";
import { buildSessionAgentTools, type SessionAgentToolDeps } from "./session-agent-tools.js";

// The session's own turn for the accounts its tools' keys may use (T-1207): read from the harness session, never the call.
const sessionTurn = vi.hoisted(() => ({ value: { unattended: false, outside: false } }));
const sessionTurnUseContext = vi.hoisted(() => vi.fn((_sessionKey: string) => sessionTurn.value));
vi.mock("../../gateway/harness-pool/key-turn-context.js", () => ({ sessionTurnUseContext }));

const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const cfg = { agents: { list: [{ id: "claude", tools: { allow: ["*"] } }] } } as unknown as PlayerOneConfig;

function agentTool(name: string, extra: Partial<AnyAgentTool> = {}): AnyAgentTool {
  return {
    name,
    label: name,
    description: `the ${name} tool`,
    parameters: { type: "object", properties: { note: { type: "string" } }, required: ["note"] },
    execute: async () => ({ content: [{ type: "text", text: `${name} ran` }], details: { status: "ok" } }),
    ...extra,
  } as AnyAgentTool;
}

function actorFor(turn: ReturnType<McpSessionActor["turn"]>, stands = true): McpSessionActor {
  return {
    logId: "credential=hs_test",
    sessionKey: HARNESS,
    starterSessionKey: "agent:main:main",
    agentId: "main",
    speakerKey: HARNESS,
    requireStanding: (refusal) => {
      if (!stands) {
        throw new McpToolError("unavailable", refusal);
      }
      return "lc-harness";
    },
    turn: () => turn,
  };
}

const operatorTurn = { runId: "run-1", origin: { origin: "operator" as const, passedOn: false } };

function depsWith(tools: AnyAgentTool[], overrides: Partial<SessionAgentToolDeps> = {}) {
  const doors: AgentToolDoorInput[] = [];
  const deps: SessionAgentToolDeps = {
    loadConfig: () => cfg,
    openDoor: (input) => {
      doors.push(input);
      return { ok: true, agentId: "claude", tools };
    },
    invoke: async (call) => ({ ok: true, result: await call.tool.execute(call.toolCallId, call.args) }),
    sandboxed: () => false,
    chainOf: () => undefined,
    halted: () => false,
    vaultTool: () => null,
    harnessOf: () => ({ readOnly: false }),
    secretValues: async () => [],
    ...overrides,
  };
  return { deps, doors };
}

const RESERVED = new Set(["manager_respond", "journal", "lock", "context_search"]);

async function callTool(
  tools: ReturnType<typeof buildSessionAgentTools>,
  name: string,
  args: Record<string, unknown>,
  actor: McpSessionActor,
) {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) {
    throw new Error(`${name} is not served`);
  }
  const parsed = z.object(tool.inputSchema).safeParse(args);
  if (!parsed.success) {
    return { refusedArguments: parsed.error.message };
  }
  return await runMcpSessionTool({ tool, actor, args: parsed.data });
}
describe("the agent tools a harness session is served", () => {
  it("come through the agent tool door for its own session, with the fixed deny list and its session tools' names held back", () => {
    const { deps, doors } = depsWith([agentTool("agents_list")]);
    buildSessionAgentTools(actorFor(operatorTurn), RESERVED, deps);

    expect(doors).toHaveLength(1);
    const door = doors[0];
    expect(door.sessionKey).toBe(HARNESS);
    expect(door.clampToAgentAllowlist).toBe(true);
    for (const name of [...HARNESS_SESSION_MCP_TOOL_DENY, ...RESERVED]) {
      expect(door.deny).toContain(name);
    }
  });

  it("deny what the harness does itself and what would let it act outside its work", () => {
    for (const name of ["web_fetch", "web_search", "browser", "sessions_spawn", "cron", "gateway", "site_admin"]) {
      expect(HARNESS_SESSION_MCP_TOOL_DENY).toContain(name);
    }
    for (const name of ["read", "write", "edit", "apply_patch", "exec", "process"]) {
      expect(HARNESS_SESSION_MCP_TOOL_DENY).toContain(name);
    }
  });

  it("act in the turn the harness is in: its run, its origin stated, never the owner", () => {
    const { deps, doors } = depsWith([], { chainOf: () => ({ id: "chain-1", hop: 3 }) });
    buildSessionAgentTools(actorFor(operatorTurn), RESERVED, deps);

    expect(doors[0].turn).toEqual({
      runId: "run-1",
      operatorDeviceTurn: { sessionKey: HARNESS, runId: "run-1", origin: operatorTurn.origin },
      sandboxed: false,
      senderIsOwner: false,
      teamChatChain: { id: "chain-1", hop: 3 },
      useContext: { unattended: false, outside: false },
    });
  });

  // T-1207 (Roll 89): a tool a harness calls between turns acts in its session's own turn, read from the session the
  // actor is (held turn, else the row's origin), so a key it asks for is judged by that turn, not as an unknown one.
  it("open the door and run each tool in the session's own turn, read from the actor's session", async () => {
    for (const turn of [
      { unattended: false, outside: false },
      { unattended: false, outside: true },
    ]) {
      sessionTurn.value = turn;
      sessionTurnUseContext.mockClear();
      const calls: unknown[] = [];
      const actor = actorFor({ origin: { origin: undefined } } as unknown as ReturnType<McpSessionActor["turn"]>);
      const { deps, doors } = depsWith([agentTool("agents_list")], {
        invoke: async (call) => {
          calls.push(call.useContext);
          return { ok: true, result: await call.tool.execute(call.toolCallId, call.args) };
        },
      });
      const tools = buildSessionAgentTools(actor, RESERVED, deps);
      await callTool(tools, "agents_list", { note: "hi" }, actor);
      expect(sessionTurnUseContext).toHaveBeenCalledWith(HARNESS);
      expect(doors.every((door) => door.turn?.useContext === turn)).toBe(true);
      expect(calls).toEqual([turn]);
    }
    sessionTurn.value = { unattended: false, outside: false };
  });

  // T-1208: runMcpSessionTool's outer scope must not clobber session-agent-tools' inside useContext between turns.
  it("keeps an operator harness session's inside scope unclobbered during a between-turns side call", async () => {
    const seen: Array<{ scope: unknown; effective: unknown }> = [];
    const probeTool = agentTool("agents_list", {
      execute: async () => {
        seen.push({ scope: currentTurnUseScope(), effective: effectiveTurnUseContext(undefined) });
        return { content: [{ type: "text", text: "ok" }], details: { status: "ok" } };
      },
    });
    const actor = actorFor({ origin: { passedOn: true } });

    try {
      for (const turn of [
        { unattended: false, outside: false },
        { unattended: false, outside: true },
      ]) {
        seen.length = 0;
        sessionTurn.value = turn;
        const { deps } = depsWith([probeTool], {
          invoke: async (call) => {
            const run = async () => ({
              ok: true as const,
              result: await call.tool.execute(call.toolCallId, call.args),
            });
            return call.useContext ? runInTurnUseScope(call.useContext, run) : run();
          },
        });
        const tools = buildSessionAgentTools(actor, RESERVED, deps);
        await callTool(tools, "agents_list", { note: "side call" }, actor);
        expect(seen).toEqual([{ scope: turn, effective: turn }]);
      }
    } finally {
      sessionTurn.value = { unattended: false, outside: false };
    }
  });

  // The review of lane G, G3: with lane J's auto reply gone, a harness answers a teammate with `teammate`
  // on this door, in the turn the chain registry counts; that turn's scheduled jobs go with its origin.
  it("state the scheduled jobs of the turn the harness is in beside its origin, with the turn's chain", () => {
    const { deps, doors } = depsWith([], { chainOf: () => ({ id: "chain-1", hop: 3 }) });
    const scheduledTurn = {
      runId: "run-1",
      origin: { origin: "operator" as const, passedOn: false, scheduledJobs: ["job-w"] },
    };
    buildSessionAgentTools(actorFor(scheduledTurn), RESERVED, deps);

    expect(doors[0].turn?.operatorDeviceTurn?.origin).toEqual({
      origin: "operator",
      passedOn: false,
      scheduledJobs: ["job-w"],
    });
    expect(doors[0].turn?.teamChatChain).toEqual({ id: "chain-1", hop: 3 });
  });

  it("state an outside origin between turns, so nothing falls back to the session row's", () => {
    const { deps, doors } = depsWith([]);
    buildSessionAgentTools(actorFor({ origin: { passedOn: true } }), RESERVED, deps);

    expect(doors[0].turn?.operatorDeviceTurn).toEqual({ sessionKey: HARNESS, origin: { passedOn: true } });
    expect(doors[0].turn?.runId).toBeUndefined();
  });

  it("read the session's sandbox from its agent, never assume it is off", () => {
    const { deps, doors } = depsWith([], { sandboxed: () => true });
    buildSessionAgentTools(actorFor(operatorTurn), RESERVED, deps);
    expect(doors[0].turn?.sandboxed).toBe(true);
  });

  it("are none when the door refuses the session", () => {
    const { deps } = depsWith([], {
      openDoor: () => ({ ok: false, status: 403, error: { type: "agent_boundary", message: "no" } }),
    });
    expect(buildSessionAgentTools(actorFor(operatorTurn), RESERVED, deps)).toEqual([]);
  });

  it("leave out a tool whose schema does not convert, rather than serve it unchecked", () => {
    const { deps } = depsWith([
      agentTool("odd", { parameters: { anyOf: [{ type: "string" }] } as never }),
      agentTool("agents_list"),
    ]);
    expect(buildSessionAgentTools(actorFor(operatorTurn), RESERVED, deps).map((tool) => tool.name)).toEqual([
      "agents_list",
    ]);
  });

  it("serve the harness's own Vault in place of the agent's, and none when it has none", () => {
    const own = agentTool("oc_vault", { description: "the harness's own vault" });
    const served = buildSessionAgentTools(
      actorFor(operatorTurn),
      RESERVED,
      depsWith([agentTool("oc_vault")], { vaultTool: () => own }).deps,
    );
    expect(served.map((tool) => tool.description)).toEqual(["the harness's own vault"]);

    const none = buildSessionAgentTools(actorFor(operatorTurn), RESERVED, depsWith([agentTool("oc_vault")]).deps);
    expect(none).toEqual([]);
  });
});

// Security review of arc/ha-int, M6 and M4; updated under B2 option b so worker harnesses list teammate_send up front
// and can load full teammate on demand via tools_load.
describe("its messaging tools", () => {
  it("serves both teammate and teammate_send when policy permits both, so teammate loads on demand", () => {
    const { deps } = depsWith([agentTool("teammate"), agentTool("teammate_send"), agentTool("agents_list")]);
    const names = buildSessionAgentTools(actorFor(operatorTurn), RESERVED, deps).map((tool) => tool.name);

    expect(names).toEqual(["teammate", "teammate_send", "agents_list"]);
  });

  it("serves teammate_send alone for an agent whose policy holds it in teammate's place", () => {
    const { deps } = depsWith([agentTool("teammate_send")]);
    const names = buildSessionAgentTools(actorFor(operatorTurn), RESERVED, deps).map((tool) => tool.name);

    expect(names).toEqual(["teammate_send"]);
  });
});

describe("the policy and the read-only setting a harness session is served by", () => {
  it("serves nothing, and opens no door, for a session whose agent is no harness agent", () => {
    // An ordinary agent that took a harness's name (the seed was skipped) lends no policy.
    const { deps, doors } = depsWith([agentTool("agents_list")], { harnessOf: () => undefined });
    expect(buildSessionAgentTools(actorFor(operatorTurn), RESERVED, deps)).toEqual([]);
    expect(doors).toEqual([]);
  });

  it("serves a read-only agent only reads, under any spelling, and nothing that writes, starts or sends", () => {
    const { deps } = depsWith(
      [
        agentTool("workspace_read_file"),
        agentTool("oc_sessions_list"),
        agentTool("workspace_write_file"),
        agentTool("workspace_delete_file"),
        agentTool("teammate"),
        agentTool("apps"),
        agentTool("tool_create"),
        agentTool("oc_sessions_delete"),
      ],
      { harnessOf: () => ({ readOnly: true }) },
    );
    expect(buildSessionAgentTools(actorFor(operatorTurn), RESERVED, deps).map((tool) => tool.name)).toEqual([
      "workspace_read_file",
      "oc_sessions_list",
    ]);
  });
});

describe("a call to one of them", () => {
  it("runs the agent tool itself and answers with its text and details", async () => {
    const actor = actorFor(operatorTurn);
    const tools = buildSessionAgentTools(actor, RESERVED, depsWith([agentTool("agents_list")]).deps);
    const result = await callTool(tools, "agents_list", { note: "hi" }, actor);
    expect(result).toMatchObject({
      content: [{ type: "text", text: "agents_list ran" }],
      structuredContent: { status: "ok" },
    });
  });

  it("masks the prose it sends another session of the stored secrets the harness may have read", async () => {
    // A harness's model has seen what its key files held and can quote it in a `teammate` message (security re-read of
    // lane J, G3): it reaches the other session masked, as the harness's reply does.
    const STORED = "plainStoredSecretNoShape0123456789"; // secret-scan-ok: a fixture, stored nowhere
    const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "sent" }], details: {} }));
    const teammate = agentTool("teammate", {
      parameters: {
        type: "object",
        properties: { message: { type: "string" }, sessionKey: { type: "string" } },
        required: ["message"],
      },
      execute,
    });
    const actor = actorFor(operatorTurn);
    const tools = buildSessionAgentTools(
      actor,
      RESERVED,
      depsWith([teammate], { secretValues: async (key) => (key === HARNESS ? [STORED] : []) }).deps,
    );
    await callTool(tools, "teammate", { message: `The key is ${STORED}.`, sessionKey: "agent:main:main" }, actor);
    expect(execute).toHaveBeenCalledWith(expect.any(String), {
      message: "The key is [masked].",
      sessionKey: "agent:main:main",
    });

    // A link stays whole, also one that carries a token: only the exact stored value is hidden.
    const link = `https://app.example.test/callback?token=${"z9Y8x7".repeat(6)}&state=${"aB3dE5gH7".repeat(5)}`;
    await callTool(
      tools,
      "teammate",
      { message: `Open ${link}, not ${STORED}.`, sessionKey: "agent:main:main" },
      actor,
    );
    expect(execute).toHaveBeenLastCalledWith(expect.any(String), {
      message: `Open ${link}, not [masked].`,
      sessionKey: "agent:main:main",
    });
  });

  it("is checked against the tool's own schema before it runs", async () => {
    const execute = vi.fn();
    const actor = actorFor(operatorTurn);
    const tools = buildSessionAgentTools(actor, RESERVED, depsWith([agentTool("agents_list", { execute })]).deps);
    const result = await callTool(tools, "agents_list", {}, actor);
    expect(result).toHaveProperty("refusedArguments");
    expect(execute).not.toHaveBeenCalled();
  });

  it("is refused, and nothing runs, when the session no longer stands", async () => {
    const execute = vi.fn();
    const actor = actorFor(operatorTurn, false);
    const tools = buildSessionAgentTools(actor, RESERVED, depsWith([agentTool("agents_list", { execute })]).deps);
    const result = await callTool(tools, "agents_list", { note: "hi" }, actor);
    expect(result).toMatchObject({ isError: true, structuredContent: { code: "unavailable" } });
    expect(execute).not.toHaveBeenCalled();
  });

  it("is refused, and nothing runs, while a manager's halt stands on the session", async () => {
    // A halted harness can still run a turn of its own (a peer's message wakes Claude Code); it sends nothing in it.
    const execute = vi.fn();
    const actor = actorFor(operatorTurn);
    const tools = buildSessionAgentTools(
      actor,
      RESERVED,
      depsWith([agentTool("teammate", { execute })], { halted: (key) => key === HARNESS }).deps,
    );
    const result = await callTool(tools, "teammate", { note: "hi" }, actor);
    expect(result).toMatchObject({ isError: true, structuredContent: { code: "unavailable" } });
    expect(execute).not.toHaveBeenCalled();
  });

  it("answers a refusal by the door's own sentence and a fault without its internals", async () => {
    const actor = actorFor(operatorTurn);
    const refusing = depsWith([agentTool("teammate")], {
      invoke: async () => ({
        ok: false,
        status: 403,
        error: { type: "tool_refused", message: "Refused: not from inside." },
      }),
    });
    const refused = await callTool(
      buildSessionAgentTools(actor, RESERVED, refusing.deps),
      "teammate",
      { note: "x" },
      actor,
    );
    expect(refused).toMatchObject({ isError: true, content: [{ text: "Refused: not from inside." }] });

    const failing = depsWith([agentTool("teammate")], {
      invoke: async () => ({
        ok: false,
        status: 500,
        error: { type: "tool_error", message: "stack trace with secrets" },
      }),
    });
    const failed = await callTool(
      buildSessionAgentTools(actor, RESERVED, failing.deps),
      "teammate",
      { note: "x" },
      actor,
    );
    expect(JSON.stringify(failed)).not.toContain("stack trace");
    expect(failed).toMatchObject({ isError: true, structuredContent: { code: "unavailable" } });
  });

  it("answers a tool's own error answer as an error, in its words", async () => {
    const actor = actorFor(operatorTurn);
    const tools = buildSessionAgentTools(
      actor,
      RESERVED,
      depsWith([
        agentTool("teammate", {
          execute: async () => ({
            content: [{ type: "text", text: "{}" }],
            details: { status: "error", error: "Target agent is sandboxed and cannot receive team chat." },
          }),
        }),
      ]).deps,
    );
    const result = await callTool(tools, "teammate", { note: "x" }, actor);
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: "Target agent is sandboxed and cannot receive team chat." }],
    });
  });

  it("asks the door to answer a deliberate refusal by its sentence, and names its run", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const actor = actorFor(operatorTurn);
    const tools = buildSessionAgentTools(
      actor,
      RESERVED,
      depsWith([agentTool("agents_list")], {
        invoke: async (call) => {
          calls.push(call as never);
          return { ok: true, result: { content: [{ type: "text", text: "ok" }] } };
        },
      }).deps,
    );
    await callTool(tools, "agents_list", { note: "hi" }, actor);
    expect(calls[0]).toMatchObject({
      refusalsBySentence: true,
      runId: "run-1",
      sessionKey: HARNESS,
      agentId: "claude",
      sandboxed: false,
    });
    expect(calls[0].turnOrigin).toBeUndefined();
  });

  it("forwards actor.betweenTurnsOrigin and sandboxed to invoke between turns (no runId)", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const actor: McpSessionActor = {
      ...actorFor({ origin: { passedOn: true } }),
      betweenTurnsOrigin: () => ({ origin: "api", passedOn: true }),
    };
    const tools = buildSessionAgentTools(
      actor,
      RESERVED,
      depsWith([agentTool("agents_list")], {
        sandboxed: () => true,
        invoke: async (call) => {
          calls.push(call as never);
          return { ok: true, result: { content: [{ type: "text", text: "ok" }] } };
        },
      }).deps,
    );
    await callTool(tools, "agents_list", { note: "between turns" }, actor);
    expect(calls[0]).toMatchObject({
      refusalsBySentence: true,
      sessionKey: HARNESS,
      agentId: "claude",
      sandboxed: true,
      turnOrigin: { origin: "api", passedOn: true },
    });
    expect(calls[0].runId).toBeUndefined();
  });

  it("gives a coding harness calling run_notice over MCP the file's path, never the URL, and scrubs the URL from later prose", async () => {
    const syntheticToken = "rn_HarnessMcpSynth01234567"; // secret-scan-ok: synthetic fixture
    const syntheticUrl = `https://arc.example.com/webhooks/${syntheticToken}`;
    const actor = actorFor(operatorTurn);
    const runNotice = createRunNoticeTool(
      { sessionKey: HARNESS },
      {
        now: () => 1_764_000_000_000,
        publicBaseUrl: () => "https://arc.example.com",
        create: (input) =>
          ({ ...(input as object), id: "whk_mcp", name: syntheticToken }) as unknown as WebhookEndpoint,
        writeUrlFile: (id) => `/state/run-notices/${id}.url`,
        revoke: () => {},
      },
    ) as unknown as AnyAgentTool;

    const tools = buildSessionAgentTools(actor, RESERVED, depsWith([runNotice]).deps);
    const result = await callTool(tools, RUN_NOTICE_TOOL_NAME, { expires_minutes: 30 }, actor);

    // The harness gets the path to hand its run, and never the URL.
    if ("refusedArguments" in result) {
      throw new Error(`unexpected refusedArguments: ${result.refusedArguments}`);
    }
    expect(result.isError).toBeUndefined();
    const validated = CallToolResultSchema.parse(result);
    const first = validated.content.find((part) => part.type === "text");
    const text = first?.type === "text" ? first.text : "";
    expect(text).not.toContain(syntheticToken);
    expect(JSON.parse(text)).toMatchObject({ status: "ok", path: "/state/run-notices/whk_mcp.url" });
    expect(validated.structuredContent).not.toHaveProperty("url");
    expect(Object.getOwnPropertySymbols(validated.structuredContent ?? {})).toEqual([]);

    // Should it read the file anyway, harness transcript/prose scrubbing knows the minted URL and redacts it.
    const secrets = await harnessSecretValues(HARNESS, { stored: async () => [] });
    expect(secrets).toContain(syntheticUrl);
    const scrubbed = scrubHarnessText(`RUN_ON_NOTIFY_URL=${syntheticUrl} bash scripts/runners/run-on.sh`, secrets);
    expect(scrubbed).not.toContain(syntheticToken);
    expect(scrubbed).not.toContain(syntheticUrl);
  });

  it("delivers real buildFileToolContent image blocks over MCP and never claims visibility when omitted", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const pngBytes = Buffer.from(pngBase64, "base64");
    const actor = actorFor(operatorTurn);
    const readFileTool = agentTool("workspace_read_file", {
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      execute: async (_id, args) => {
        const filePath = (args as { path: string }).path;
        const fileContent = await buildFileToolContent({
          bytes: filePath === "empty.png" ? Buffer.alloc(0) : pngBytes,
          mimeType: "image/png",
          fileName: filePath,
          label: filePath,
        });
        const response = {
          fileName: filePath,
          mimeType: fileContent.mimeType,
          encoding: fileContent.encoding,
          content: fileContent.payloadText,
        };
        return fileContent.blocks.length > 0
          ? ({ ...jsonToolResultWithBlocks(response, fileContent.blocks), details: undefined } as ReturnType<
              typeof errorResult
            >)
          : { content: [{ type: "text", text: JSON.stringify(response, null, 2) }], details: undefined };
      },
    });

    const tools = buildSessionAgentTools(actor, RESERVED, depsWith([readFileTool]).deps);
    const pngResult = await callTool(tools, "workspace_read_file", { path: "shot.png" }, actor);
    if ("refusedArguments" in pngResult) {
      throw new Error(`unexpected refusedArguments: ${pngResult.refusedArguments}`);
    }
    const validatedPng = CallToolResultSchema.parse(pngResult);
    expect(validatedPng.isError).toBeUndefined();
    expect(validatedPng.content).toHaveLength(2);
    expect(validatedPng.content[0]?.type).toBe("text");
    expect(validatedPng.content[1]).toEqual({
      type: "image",
      data: pngBase64,
      mimeType: "image/png",
    });

    const emptyResult = await callTool(tools, "workspace_read_file", { path: "empty.png" }, actor);
    if ("refusedArguments" in emptyResult) {
      throw new Error(`unexpected refusedArguments: ${emptyResult.refusedArguments}`);
    }
    const validatedEmpty = CallToolResultSchema.parse(emptyResult);
    expect(validatedEmpty.content).toHaveLength(1);
    const emptyText = validatedEmpty.content[0]?.type === "text" ? validatedEmpty.content[0].text : "";
    expect(emptyText).not.toMatch(/visible in this result/i);
    expect(JSON.parse(emptyText)).toMatchObject({ encoding: "omitted" });
  });

  it("surfaces real oc_image multi-image failures through invokeAgentDoorTool instead of opaque 500s", async () => {
    const actor: McpSessionActor = {
      ...actorFor({ origin: { origin: "operator", passedOn: false } }),
      betweenTurnsOrigin: () => ({ origin: "operator", passedOn: false }),
    };
    const failingImageTool = agentTool("oc_image", {
      parameters: {
        type: "object",
        properties: {
          images: { type: "array", items: { type: "string" } },
          mode: { type: "string" },
        },
      },
      execute: async (_id, args) => {
        const mode = (args as { mode?: string }).mode;
        if (mode === "missing") {
          throw new ToolInputError("image required");
        }
        return errorResult({
          message: "All image models failed (1): google/gemini-3-pro-preview: Image model timed out after 135s.",
          kind: "transient",
          retriable: true,
          tool: "image",
          details: { code: "image_analysis_failed", imageCount: 8 },
        });
      },
    });

    const tools = buildSessionAgentTools(
      actor,
      RESERVED,
      depsWith([failingImageTool], { invoke: invokeAgentDoorTool }).deps,
    );

    const timeoutResult = await callTool(tools, "oc_image", { images: ["a.png", "b.png"], mode: "timeout" }, actor);
    if ("refusedArguments" in timeoutResult) {
      throw new Error(`unexpected refusedArguments: ${timeoutResult.refusedArguments}`);
    }
    expect(timeoutResult.isError).toBe(true);
    expect(timeoutResult.structuredContent).toMatchObject({
      code: "unavailable",
      reason: "image_analysis_failed",
      message: expect.stringContaining("Image model timed out after 135s"),
    });
    expect(timeoutResult.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("Image model timed out after 135s"),
    });

    const missingResult = await callTool(tools, "oc_image", { mode: "missing" }, actor);
    if ("refusedArguments" in missingResult) {
      throw new Error(`unexpected refusedArguments: ${missingResult.refusedArguments}`);
    }
    expect(missingResult.isError).toBe(true);
    expect(missingResult.structuredContent).toMatchObject({
      code: "invalid_argument",
      message: "image required",
    });
  });

  it("withholds owner authority during a harness-notice turn on an ordinary trusted agent's own harness chat, then restores it on the next ordinary turn", async () => {
    resetHarnessTurnOriginsForTests();
    const ordinarySessionKey = "agent:planner:chat:cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const targetResult = createSessionTarget({
      sessionKey: ordinarySessionKey,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1,
    });
    expect(targetResult.ok).toBe(true);
    if (!targetResult.ok) {
      return;
    }
    const ordinaryCfg = {
      agents: {
        list: [{ id: "planner", tools: { allow: ["*"] } }],
      },
      acp: {
        enabled: true,
        backend: "arc",
        allowedAgents: ["claude"],
      },
    } as unknown as PlayerOneConfig;
    const ownerEntry: SessionEntry = {
      sessionId: "s-ordinary-lead",
      updatedAt: 1,
      ownerAuthority: true,
      acp: {
        backend: "arc",
        agent: "claude",
        runtimeSessionName: "run-ordinary-lead",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      sessionTarget: targetResult.target,
    };

    const capturedDoors: AgentToolDoorInput[] = [];
    const doorDeps: SessionAgentToolDeps = {
      loadConfig: () => ordinaryCfg,
      readSessionEntry: () => ownerEntry,
      openDoor: (input) => {
        capturedDoors.push(input);
        const ownerFlag = input.turn?.senderIsOwner === true;
        const rawTools: AnyAgentTool[] = [
          agentTool("cron", { ownerOnly: true }),
          agentTool("gateway", { ownerOnly: true }),
          agentTool("nodes", { ownerOnly: true }),
          agentTool("harness_setup", { ownerOnly: true }),
          agentTool("trash", { ownerOnly: true }),
          agentTool("teammate"),
          agentTool("oc_subagents"),
          createOperatorAnswerTool(ordinarySessionKey, { senderIsOwner: ownerFlag }) as unknown as AnyAgentTool,
          createLockTool({
            sessionKey: ordinarySessionKey,
            sandboxed: false,
            senderIsOwner: ownerFlag,
          }) as unknown as AnyAgentTool,
        ];
        return {
          ok: true,
          agentId: "planner",
          tools: applyOwnerOnlyToolPolicy(rawTools, ownerFlag),
        };
      },
      invoke: async (call) => ({ ok: true, result: await call.tool.execute(call.toolCallId, call.args) }),
      sandboxed: () => false,
      chainOf: () => undefined,
      halted: () => false,
      vaultTool: () => null,
      secretValues: async () => [],
    };
    const ordinaryActor: McpSessionActor = {
      logId: "log-ordinary-lead",
      sessionKey: ordinarySessionKey,
      starterSessionKey: "agent:main:main",
      agentId: "planner",
      speakerKey: ordinarySessionKey,
      requireStanding: () => "planner",
      turn: () => readHarnessTurnOrigin(ordinarySessionKey),
    };

    // 1. Active harness-notice turn: inside origin, but ownerAuthorityWithheld=true.
    const releaseNotice = holdHarnessTurnOrigin({
      sessionKey: ordinarySessionKey,
      runId: "run-notice-wake",
      origin: { origin: "operator", passedOn: true, ownerAuthorityWithheld: true },
    });
    try {
      const noticeTools = buildSessionAgentTools(ordinaryActor, new Set(["journal"]), doorDeps);
      expect(capturedDoors).toHaveLength(1);
      expect(capturedDoors[0]?.turn?.senderIsOwner).toBe(false);
      expect(capturedDoors[0]?.turn?.operatorDeviceTurn?.origin?.ownerAuthorityWithheld).toBe(true);

      const listedNames = noticeTools.map((tool) => tool.name);
      for (const ownerTool of ["cron", "gateway", "nodes", "harness_setup", "trash"]) {
        expect(listedNames).not.toContain(ownerTool);
      }
      expect(listedNames).toContain("teammate");
      expect(listedNames).toContain("oc_subagents");

      // Direct single-tool call for an owner-only tool is not served either.
      const directCron = buildSessionAgentTools(ordinaryActor, new Set(["journal"]), doorDeps, {
        onlyToolNames: new Set(["cron"]),
      });
      expect(directCron).toEqual([]);

      // operator_answer refuses as non-operator, lock break refuses as non-operator, helper gets no stamp.
      const answerRes = await callTool(
        noticeTools,
        "operator_answer",
        { requestId: "req-1", answer: "yes" },
        ordinaryActor,
      );
      expect(answerRes).toMatchObject({ isError: true });
      expect(JSON.stringify(answerRes)).toContain("Only the operator can answer operator questions.");

      const breakRes = await callTool(
        noticeTools,
        "lock",
        { action: "break", resource: "pc-tests-1p", reason: "force release" },
        ordinaryActor,
      );
      expect(breakRes).toMatchObject({ isError: true });
      expect(JSON.stringify(breakRes)).toContain("wait for the holder's claim to time out");

      expect(
        helperInheritsOwnerAuthority({
          senderIsOwner: capturedDoors[0]?.turn?.senderIsOwner,
          ownerAuthoritySource: capturedDoors[0]?.turn?.senderIsOwner ? "session-stamp" : "none",
          origin: readHarnessTurnOrigin(ordinarySessionKey).origin,
        }),
      ).toBe(false);

      // Ordinary inside tools work in the notice turn.
      const teammateRes = await callTool(noticeTools, "teammate", { note: "resume coder" }, ordinaryActor);
      expect(JSON.stringify(teammateRes)).toContain("teammate ran");
    } finally {
      releaseNotice();
    }

    // 2. Next ordinary turn on the SAME session: ownerAuthority stayed true and owner rights return.
    capturedDoors.length = 0;
    const releaseOrdinary = holdHarnessTurnOrigin({
      sessionKey: ordinarySessionKey,
      runId: "run-ordinary-next",
      origin: { origin: "operator", passedOn: false },
    });
    try {
      const ordinaryTools = buildSessionAgentTools(ordinaryActor, new Set(["journal"]), doorDeps);
      expect(capturedDoors).toHaveLength(1);
      expect(capturedDoors[0]?.turn?.senderIsOwner).toBe(true);
      const listedNames = ordinaryTools.map((tool) => tool.name);
      expect(listedNames).toContain("cron");
      expect(listedNames).toContain("gateway");
      expect(listedNames).toContain("nodes");
    } finally {
      releaseOrdinary();
    }
    resetHarnessTurnOriginsForTests();
  });
});
