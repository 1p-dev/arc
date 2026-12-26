#!/usr/bin/env node
// A stand-in ACP adapter for the client's tests: JSON-RPC lines over stdio, many sessions in one process, and a few
// behaviours chosen by the prompt's text. Every request it receives is appended to the log named by `--log`, with its
// pid and argv, so a test can read what reached it and what did not. Like claude-agent-acp, a session's
// `_meta.claudeCode.options.env` reaches the processes it starts for that session, and nothing else does. A behaviour
// is asked for with a `#word` in the prompt (`#hang`, `#crash`), so ordinary words never trigger one.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.argv[process.argv.indexOf("--log") + 1];
const noClose = process.argv.includes("--no-close");
// As an adapter without `session/resume`: a stored session opens again by `session/load`, which replays its history.
const noResume = process.argv.includes("--no-resume");
// As Claude Code and Codex do: a session is kept (and so can be resumed, by any process) only once it has had a prompt.
const strictResume = process.argv.includes("--strict-resume");
// As a schema check can: `session/new` refused with an error that quotes the servers it was sent.
const echoNewError = process.argv.includes("--echo-new-error");
// As Gemini CLI 0.70.0 does: no config options, its models in ACP's older `models` field, and `session/set_model`.
const legacyModels = process.argv.includes("--legacy-models");
// As Copilot CLI on a Copilot Free sign-in does: no model to choose at all, in either form.
const noModels = process.argv.includes("--no-models");
// As agy acp does: a model its list does not hold is refused, and the session stays on the one it had.
const refuseUnknownModels = process.argv.includes("--refuse-unknown-models");
// Optional newline-delimited JSON arrays of `{ value, name }` model options: each `session/new` consumes the next line
// (holding the last) so tests can simulate a transient partial list or a sign-in switch between fresh opens.
const modelsQueuePath = process.argv.includes("--models-queue")
  ? process.argv[process.argv.indexOf("--models-queue") + 1]
  : undefined;
// As agy acp 1.5.18 does: no `_meta.steering` on `initialize`, yet a second `session/prompt` mid-turn settles prompt 1
// early (`stopReason: "end_turn"`, no `usage`), keeps streaming, and settles prompt 2 with the combined `usage`;
// blocked on a permission wait it refuses with `-32603` and keeps prompt 1 alive.
const promptSteering = process.argv.includes("--prompt-steering");
// As claude-agent-acp and codex-acp do: steering offered on the `initialize` answer (`_meta.steering.supported`), and
// `_session/steering` served: `injected` while a prompt runs, `promptRequired` with none (the opt-in Arc sends).
const steering = process.argv.includes("--steering");
// The variables of its own environment it reports with each request (`--report-env A,B`): what a test checks reached it.
const reportEnv = process.argv.includes("--report-env")
  ? (process.argv[process.argv.indexOf("--report-env") + 1] ?? "").split(",").filter(Boolean)
  : [];
const promptedPath = `${logPath}.prompted`;
// A session `#gone` dropped (as an adapter does when its session's CLI died), once per test, so the retry is answered;
// `#gone-lost` drops it for good, so it cannot be resumed either; `#gone-always` answers every prompt so, keeping it.
const gonePath = `${logPath}.gone`;
const lostPath = `${logPath}.lost`;
function wasLost(sessionId) {
  return fs.existsSync(lostPath) && fs.readFileSync(lostPath, "utf8").split("\n").includes(sessionId);
}
function wasPrompted(sessionId) {
  return fs.existsSync(promptedPath) && fs.readFileSync(promptedPath, "utf8").split("\n").includes(sessionId);
}
const sessions = new Map();
const pendingClient = new Map();
let nextSession = 1;
let nextClientId = 1;

function log(entry) {
  const env =
    reportEnv.length > 0 ? { env: Object.fromEntries(reportEnv.map((name) => [name, process.env[name]])) } : {};
  fs.appendFileSync(logPath, `${JSON.stringify({ pid: process.pid, argv: process.argv, ...env, ...entry })}\n`);
}
function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}
function update(sessionId, update) {
  send({ method: "session/update", params: { sessionId, update } });
}
function askClient(method, params) {
  const id = `c${nextClientId++}`;
  send({ id, method, params });
  return new Promise((resolve) => pendingClient.set(id, resolve));
}
function nextModelOptions() {
  if (!modelsQueuePath || !fs.existsSync(modelsQueuePath)) {
    return [
      { value: "default", name: "Default" },
      { value: "sonnet", name: "Sonnet" },
    ];
  }
  const lines = fs.readFileSync(modelsQueuePath, "utf8").split("\n").filter(Boolean);
  if (lines.length === 0) {
    return [];
  }
  if (lines.length > 1) {
    fs.writeFileSync(modelsQueuePath, `${lines.slice(1).join("\n")}\n`);
  }
  return JSON.parse(lines[0]);
}

const configOptions = (model, modelOptions) => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model,
    options: modelOptions ?? [
      { value: "default", name: "Default" },
      { value: "sonnet", name: "Sonnet" },
    ],
  },
  {
    id: "effort",
    name: "Effort",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
    ],
  },
];

function openSession(sessionId, params) {
  const env = params?._meta?.claudeCode?.options?.env ?? {};
  sessions.set(sessionId, {
    env,
    cwd: params.cwd,
    mcpServers: params.mcpServers ?? [],
    model: "default",
    cancel: undefined,
    steer: undefined,
    promptSteer: undefined,
    running: false,
    children: [],
  });
}

async function prompt(id, params) {
  const session = sessions.get(params.sessionId);
  const text = params.prompt?.find((block) => block.type === "text")?.text ?? "";
  if (!session) {
    send({ id, error: { code: -32002, message: `no session ${params.sessionId}` } });
    return;
  }
  if (text.includes("#crash")) {
    process.exit(3);
  }
  if (text.includes("#gone-always")) {
    // An adapter that answers every prompt of the turn so, the one sent again after the session was opened again too.
    send({ id, error: { code: -32002, message: "Resource not found" } });
    return;
  }
  if (text.includes("#gone") && !fs.existsSync(gonePath)) {
    fs.writeFileSync(gonePath, params.sessionId);
    sessions.delete(params.sessionId);
    if (text.includes("#gone-lost")) {
      fs.appendFileSync(lostPath, `${params.sessionId}\n`);
    }
    send({ id, error: { code: -32002, message: "Resource not found" } });
    return;
  }
  if (text.includes("#limit-hit")) {
    // As claude-agent-acp 0.109.0 fails a prompt when the account is out: its kind, and the account's rate-limit record.
    send({
      id,
      error: {
        code: -32603,
        message: "Internal error: You've hit your session limit",
        data: {
          errorKind: "rate_limit",
          rateLimit: { status: "rejected", resetsAt: 1795400000, rateLimitType: "five_hour" },
        },
      },
    });
    return;
  }
  if (text.includes("#limit-near")) {
    // As it carries the record on the next usage update when the account is close to its limit.
    update(params.sessionId, {
      sessionUpdate: "usage_update",
      used: 5,
      size: 200,
      _meta: {
        "_claude/rateLimit": {
          status: "allowed_warning",
          utilization: 0.9,
          resetsAt: 1795400000,
          rateLimitType: "five_hour",
        },
      },
    });
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Still going." } });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  if (text.includes("#auth")) {
    send({ id, error: { code: -32000, message: "Authentication required" } });
    return;
  }
  if (text.includes("#permission")) {
    const answer = await askClient("session/request_permission", {
      sessionId: params.sessionId,
      toolCall: { toolCallId: "t1", title: "Write file", kind: text.includes("#read") ? "read" : "edit" },
      options: [
        { optionId: "always", name: "Always", kind: "allow_always" },
        { optionId: "once", name: "Once", kind: "allow_once" },
        { optionId: "no", name: "No", kind: "reject_once" },
      ],
    });
    update(params.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `picked ${JSON.stringify(answer)}` },
    });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  if (text.includes("#mcp")) {
    // As claude-agent-acp does for a server of type acp: an MCP request relayed to the client (MCP 2026-07-28).
    const served = session.mcpServers.find((server) => server.type === "acp");
    const serverId = text.includes("#mcp-forged") ? "player-one:forged" : served?.serverId;
    const answer = await askClient("mcp/message", {
      serverId,
      requestId: "m1",
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });
    update(params.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `mcp ${JSON.stringify(answer)}` },
    });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  if (text.includes("#subagent")) {
    // As claude-agent-acp does in the ACP subagents RFD form: the child announced on the parent; the launch's call
    // hidden, its brief sent as messages (the parent's outgoing view, the child's incoming one); the child's own text
    // on its session; its end on the parent; its report back to the parent as a message.
    const parent = params.sessionId;
    update(parent, {
      sessionUpdate: "subagent_update",
      sessionId: "task-1",
      title: "Review",
      state: { state: "running" },
    });
    update(parent, {
      sessionUpdate: "session_message",
      messageId: "toolu_1",
      senderSessionId: parent,
      recipientSessionId: "task-1",
      recipientMessageId: "toolu_1",
      content: [{ type: "text", text: "Read it." }],
    });
    update("task-1", {
      sessionUpdate: "session_message",
      messageId: "toolu_1",
      senderSessionId: parent,
      recipientSessionId: "task-1",
      content: [{ type: "text", text: "Read it." }],
    });
    update("task-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done reading." } });
    update(parent, {
      sessionUpdate: "subagent_update",
      sessionId: "task-1",
      state: { state: "idle", stopReason: "end_turn" },
    });
    update(parent, {
      sessionUpdate: "session_message",
      messageId: "toolu_2",
      senderSessionId: "task-1",
      recipientSessionId: parent,
      senderMessageId: "toolu_2",
      content: [{ type: "text", text: "Report." }],
    });
    update(parent, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "all done" } });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  if (text.includes("#own-turn")) {
    // As Claude Code does when a peer session's message reaches an idle session: after the prompt has answered, a
    // turn of its own, with no prompt open, ended by its result's usage, which carries the cost and the origin.
    send({ id, result: { stopReason: "end_turn" } });
    setTimeout(() => {
      update(params.sessionId, { sessionUpdate: "session_info_update", title: "A title, no turn" });
      update(params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Hello back!" },
      });
      update(params.sessionId, {
        sessionUpdate: "usage_update",
        used: 10,
        size: 200,
        cost: { amount: 0.01, currency: "USD" },
        _meta: { "_claude/origin": { kind: "peer", from: "claude-fd", name: "claude-fd", body: "Hi there" } },
      });
    }, 30);
    return;
  }
  if (text.includes("#spawn-child")) {
    const child = spawn("sleep", ["300"], { env: { ...process.env, ...session.env }, stdio: "ignore" });
    session.children.push(child);
    update(params.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `child ${child.pid}` },
    });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  update(params.sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
  update(params.sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "t1",
    title: "Read file",
    kind: "read",
    status: "pending",
  });
  update(params.sessionId, { sessionUpdate: "some_future_update", whatever: true });
  // A harness that claims another session's id: in its session's own update, and in an update on that other id.
  if (text.includes("#claim-session")) {
    update(params.sessionId, {
      sessionUpdate: "session_info_update",
      sessionId: "s-forged",
      _meta: { sessionId: "s-forged" },
    });
    update("s-forged", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sessionId=s-forged" } });
  }
  if (text.includes("#prompt-steerable")) {
    // As agy acp 1.5.18 does on a mid-turn second `session/prompt`: prompt 1 yields immediately with `end_turn` and no
    // `usage`, step 1's tail keeps streaming, then the steered prompt's reply streams and prompt 2 settles with the
    // combined usage. With `#twice` it accepts a second consecutive steer before settling; with `#hold-after-steer` it
    // waits for `session/cancel` after taking over.
    update(params.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "working" },
    });
    const runPromptSteer = async (currentId, remaining) => {
      const next = await new Promise((resolve) => {
        session.promptSteer = (steerId, steerText) => resolve({ steerId, steerText });
        session.cancel = () => resolve(undefined);
      });
      session.promptSteer = undefined;
      if (!next) {
        send({ id: currentId, result: { stopReason: "cancelled" } });
        return;
      }
      send({ id: currentId, result: { stopReason: "end_turn" } });
      if (currentId === id) {
        update(params.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "step1-tail" },
        });
      }
      update(params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `steered: ${next.steerText}` },
      });
      if (remaining > 1) {
        await runPromptSteer(next.steerId, remaining - 1);
        return;
      }
      if (text.includes("#hold-after-steer")) {
        await new Promise((resolve) => {
          session.cancel = resolve;
        });
        send({ id: next.steerId, result: { stopReason: "cancelled" } });
        return;
      }
      send({
        id: next.steerId,
        result: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 120,
            outputTokens: 30,
            cachedReadTokens: 20,
            cachedWriteTokens: 0,
            thoughtTokens: 0,
            totalTokens: 170,
          },
        },
      });
    };
    await runPromptSteer(id, text.includes("#twice") ? 2 : 1);
    return;
  }
  if (text.includes("#prompt-steer-race")) {
    // Race: prompt 1 ended naturally with its own usage just before prompt 2 arrived on the wire, so prompt 2 executes
    // as a continuation and reports its own usage too.
    update(params.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "working" },
    });
    const next = await new Promise((resolve) => {
      session.promptSteer = (steerId, steerText) => resolve({ steerId, steerText });
      session.cancel = () => resolve(undefined);
    });
    session.promptSteer = undefined;
    if (!next) {
      send({ id, result: { stopReason: "cancelled" } });
      return;
    }
    send({
      id,
      result: {
        stopReason: "end_turn",
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          thoughtTokens: 0,
          totalTokens: 120,
        },
      },
    });
    update(params.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `continued: ${next.steerText}` },
    });
    send({
      id: next.steerId,
      result: {
        stopReason: "end_turn",
        usage: {
          inputTokens: 50,
          outputTokens: 10,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          thoughtTokens: 0,
          totalTokens: 60,
        },
      },
    });
    return;
  }
  if (text.includes("#prompt-steer-perm-wait")) {
    // As agy acp 1.5.18 does while waiting for a permission or question answer: refuses prompt 2 with `-32603` and
    // keeps prompt 1 alive until the permission resolves.
    update(params.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "working" },
    });
    await new Promise((resolve) => {
      session.promptSteer = (steerId) => {
        send({
          id: steerId,
          error: {
            code: -32603,
            message: `Can't add this prompt to session ${params.sessionId}: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again`,
          },
        });
        // Finish prompt 1 cleanly right after refusing prompt 2 (simulating permission answered).
        setTimeout(() => resolve("answered"), 20);
      };
      session.cancel = () => resolve("cancelled");
    }).then((outcome) => {
      session.promptSteer = undefined;
      if (outcome === "cancelled") {
        send({ id, result: { stopReason: "cancelled" } });
        return;
      }
      update(params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "perm-done" },
      });
      send({
        id,
        result: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 90,
            outputTokens: 10,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            thoughtTokens: 0,
            totalTokens: 100,
          },
        },
      });
    });
    return;
  }
  if (text.includes("#steerable")) {
    // A turn that runs until a message is steered into it, then says what it got and ends as usual. With
    // `#tool-done` its tool call has finished by then; without, it still runs when the message arrives.
    // `#near-full`: its context is close to where Claude Code compacts on its own (a memory nudge's R4).
    if (text.includes("#near-full")) {
      update(params.sessionId, { sessionUpdate: "usage_update", used: 990_000, size: 1_000_000 });
    }
    // `#hunt`: 61 code searches with no memory search, each ending while t1 still runs (a memory nudge's R1).
    if (text.includes("#hunt")) {
      for (let n = 0; n < 61; n++) {
        const toolCallId = `h${n}`;
        update(params.sessionId, { sessionUpdate: "tool_call", toolCallId, title: `grep -rn x${n}`, kind: "execute" });
        update(params.sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
      }
    }
    // `#drift-200`: 199 non-hunting read calls while t1 runs (200 tool calls total), for the 200-step drift nudge.
    if (text.includes("#drift-200")) {
      for (let n = 0; n < 199; n++) {
        const toolCallId = `d${n}`;
        update(params.sessionId, { sessionUpdate: "tool_call", toolCallId, title: `Read f${n}.ts`, kind: "read" });
        update(params.sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
      }
    }
    if (text.includes("#tool-done")) {
      update(params.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    }
    if (text.includes("#tool-failed")) {
      update(params.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed" });
    }
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } });
    const steered = await new Promise((resolve) => {
      session.steer = resolve;
      session.cancel = () => resolve(undefined);
    });
    session.steer = undefined;
    if (steered === undefined) {
      send({ id, result: { stopReason: "cancelled" } });
      return;
    }
    update(params.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `steered: ${typeof steered === "string" ? steered : JSON.stringify(steered)}` },
    });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  if (text.includes("#hang")) {
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } });
    await new Promise((resolve) => {
      session.cancel = text.includes("#hang-hard") ? () => {} : resolve;
    });
    send({ id, result: { stopReason: "cancelled" } });
    return;
  }
  update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `echo: ${text}` } });
  send({ id, result: { stopReason: "end_turn" } });
}

function handle(message) {
  if (message.id !== undefined && !message.method) {
    pendingClient.get(message.id)?.(message.result ?? message.error);
    pendingClient.delete(message.id);
    return;
  }
  const { id, method, params } = message;
  log({ method, params });
  switch (method) {
    case "initialize":
      send({
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "fake-acp-agent", version: "1.0.0" },
          ...(steering ? { _meta: { steering: { supported: true } } } : {}),
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true },
            sessionCapabilities: {
              ...(noResume ? {} : { resume: {} }),
              additionalDirectories: {},
              systemPrompt: {},
              ...(noClose ? {} : { close: {} }),
            },
          },
        },
      });
      return;
    case "session/new": {
      if (echoNewError) {
        send({
          id,
          error: { code: -32602, message: `Invalid params: mcpServers ${JSON.stringify(params.mcpServers)}` },
        });
        return;
      }
      const sessionId = `s-${process.pid}-${nextSession++}`;
      const modelOptions = nextModelOptions();
      const initialModel = modelOptions[0]?.value ?? "default";
      openSession(sessionId, params);
      sessions.get(sessionId).model = initialModel;
      sessions.get(sessionId).modelOptions = modelOptions;
      send({
        id,
        result: noModels
          ? {
              sessionId,
              configOptions: configOptions(initialModel, modelOptions).filter((option) => option.id !== "model"),
              modes: { currentModeId: "default", availableModes: [] },
            }
          : legacyModels
            ? {
                sessionId,
                models: {
                  currentModelId: "auto",
                  availableModels: [{ modelId: "auto" }, { modelId: "gemini-2.5-pro" }],
                },
                modes: { currentModeId: "default", availableModes: [] },
              }
            : {
                sessionId,
                configOptions: configOptions(initialModel, modelOptions),
                modes: { currentModeId: "auto", availableModes: [] },
              },
      });
      return;
    }
    case "session/set_model":
      if (!legacyModels) {
        send({ id, error: { code: -32601, message: "Method not found" } });
        return;
      }
      send({ id, result: {} });
      return;
    case "session/resume":
    case "session/load":
      if (
        String(params.sessionId).startsWith("missing") ||
        wasLost(params.sessionId) ||
        (strictResume && !wasPrompted(params.sessionId))
      ) {
        send({ id, error: { code: -32002, message: "Resource not found" } });
        return;
      }
      openSession(params.sessionId, params);
      if (method === "session/load") {
        // A load replays the session's history before it answers, as the adapters do.
        update(params.sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "earlier ask" },
        });
        update(params.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "earlier answer" },
        });
      }
      send({ id, result: { configOptions: configOptions("default") } });
      return;
    case "session/set_mode":
      if (params.modeId === "bad") {
        send({ id, error: { code: -32602, message: "Invalid params" } });
        return;
      }
      if (params.modeId === "slow") {
        // A control that takes its time, so a test can act while it is in flight.
        setTimeout(() => send({ id, result: {} }), 800);
        return;
      }
      send({ id, result: {} });
      return;
    case "session/set_config_option": {
      const session = sessions.get(params.sessionId);
      const known = session?.modelOptions ?? [];
      if (refuseUnknownModels && params.configId === "model" && !known.some((o) => o.value === params.value)) {
        send({ id, error: { code: -32602, message: `Unknown model ID: ${params.value}` } });
        return;
      }
      if (session && params.configId === "model") {
        session.model = params.value;
      }
      send({ id, result: { configOptions: configOptions(session?.model ?? "default", session?.modelOptions) } });
      return;
    }
    case "session/prompt": {
      fs.appendFileSync(promptedPath, `${params.sessionId}\n`);
      const session = sessions.get(params.sessionId);
      if (promptSteering && session?.promptSteer) {
        const text = params.prompt?.find((block) => block.type === "text")?.text ?? "";
        session.promptSteer(id, text);
        return;
      }
      if (session) {
        session.running = true;
      }
      void prompt(id, params).finally(() => {
        if (session) {
          session.running = false;
        }
      });
      return;
    }
    case "_session/steering": {
      if (!steering) {
        send({ id, error: { code: -32601, message: "Method not found" } });
        return;
      }
      const session = sessions.get(params.sessionId);
      if (!session?.running) {
        send({ id, result: { outcome: "promptRequired" } });
        return;
      }
      send({ id, result: { outcome: "injected" } });
      session.steer?.(params.prompt?.find((block) => block.type === "text")?.text ?? "");
      return;
    }
    case "session/cancel":
      sessions.get(params.sessionId)?.cancel?.();
      return;
    case "session/close": {
      const session = sessions.get(params.sessionId);
      for (const child of session?.children ?? []) {
        child.kill("SIGKILL");
      }
      sessions.delete(params.sessionId);
      send({ id, result: {} });
      return;
    }
    default:
      if (id !== undefined) {
        send({ id, error: { code: -32601, message: "Method not found" } });
      }
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim()) {
    handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));
