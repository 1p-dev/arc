// REFERENCE ARTIFACT (v5) — cli-inspect (local-CLI-interaction shape).
//
// Demonstrates the LOCAL-CLI-INTERACTION shape: on a human-written trigger,
// the artifact runs one or two whitelisted local command-line tools,
// captures their output, funnels that output to an LLM to interpret, then
// notifies the operator and returns a structured result.
//
// Built by COPYING approval-request. Same separation of concerns:
//
//   artifact.mjs        orchestration: route -> run CLI(s) -> interpret -> notify
//   business-logic.mjs  PURE rules (allowlist gate, prompt + message shaping)
//   cli.mjs             external IO: the ONLY place that runs a child process
//   scenarios.test.mjs  behavioural contract (runs in flow_build gate)
//   business-logic.test.mjs  unit tests for the pure rules
//
// Patterns shown:
//   - normaliseInbound       read the trigger, address bits only
//   - AgentConversation      FIRST move: classify intent via the LLM (router)
//   - AgentConversation      SECOND LLM use: interpret captured tool output
//   - allowlist safety        operator text can NEVER become a shell command
//   - external IO isolated    cli.mjs, guarded for test mode (execFile, no shell)
//   - loadFlowConfig          every tunable (incl. the allowlist) in config
//   - dense logging           every wake, branch, run, side effect, terminal
//   - skills: config.skills   threaded to every LLM call
//
// Imports are bare specifiers — the compile worker symlinks flowdown-runtime
// into the flow's node_modules. Local files use ./ paths.

import { FlowdownRuntime } from "flowdown-runtime";
import { loadFlowConfig, runArtifact } from "flowdown-runtime/helpers";
import { normaliseInbound } from "flowdown-runtime/inbound";
import { AgentConversation, HumanConversation } from "flowdown-runtime/conversation";
import { useState } from "flowdown-runtime/state";
import {
  resolveTool,
  allowedToolNames,
  isEmptyOutput,
  buildInterpretPrompt,
  formatOperatorMessage,
  formatRefusal,
  formatEmptyNote,
} from "./business-logic.mjs";
import { runTool } from "./cli.mjs";

// --- defaultConfig: every operator-tunable knob lives here ---------------
// The allowlist IS config. Each entry is { bin, args, label }. To permit a
// new check, an operator edits bindings.json — they never touch code. The
// edit takes effect once a new build is accepted. The args are a FIXED
// array; nothing the operator types is ever appended.

export const defaultConfig = {
  logLevel: "info",
  skills: [],
  reasoningAgentId: "",
  operatorUrgency: "normal",
  allowedTools: {
    disk_usage: { bin: "df", args: ["-h"], label: "disk usage on the build box" },
    git_status: { bin: "git", args: ["status", "--porcelain"], label: "git status of the repo" },
    // A quiet uptime probe. Its smoke fixture is intentionally empty so the
    // graceful "tool ran but said nothing" path can be exercised in tests.
    uptime_quiet: { bin: "uptime", args: ["-p"], label: "system uptime" },
  },
  cliTimeoutMs: 15000,
  cliMaxBytes: 65536,
  cliCwd: null,
  refusalNote: "",                 // reserved; formatRefusal builds the text
  // Email subject for every reply to the operator. Replies thread on the
  // operator's original request ("Re: <their subject>"); this is the fallback
  // when their message had no subject. Never an empty subject.
  replyFallbackSubject: "Your system check",
  agentTimeoutMs: 180000,
};

// Reply subject that threads on the operator's original email ("Re: <subject>",
// no double-prefix), falling back when the original had no subject.
const reSubject = (original, fallback) => {
  const s = (original ?? "").trim();
  if (!s) return fallback;
  return /^re:/i.test(s) ? s : `Re: ${s}`;
};

// --- schemas (structure stays in code; the enum is filled from config) ----

// The router returns which allowed tool the operator wants, OR "none" when
// the request maps to nothing we run. The enum is built per-invocation from
// the configured allowlist so the LLM can only ever name a known tool.
function routeSchema(toolNames) {
  return {
    type: "object", additionalProperties: false, required: ["tool"],
    properties: {
      tool: { enum: [...toolNames, "none"] },
      reason: { type: "string" },
    },
  };
}

const INTERPRET_SCHEMA = {
  type: "object", additionalProperties: false, required: ["summary"],
  properties: { summary: { type: "string" } },
};

// --- main: one entry point, dispatches on rt.reason ----------------------

export async function main(rtOverride) {
  const rt = rtOverride ?? FlowdownRuntime.fromEnv();
  const config = loadFlowConfig(defaultConfig);
  const debug = config.logLevel === "debug";
  const store = useState(rt, "jobs");

  await rt.log("info", "cli_inspect_woke", { reason: rt.reason });
  if (debug) await rt.log("debug", "config_loaded", { agent: config.reasoningAgentId, tools: allowedToolNames(config.allowedTools) });

  try {
    // This flow completes in a single wake (the interpret LLM call resolves
    // in-process; the operator is notified fire-and-forget). The resume
    // branch is here for the canonical shape and future human-in-the-loop
    // extensions.
    if (rt.reason === "resume") {
      await rt.log("warn", "unexpected_resume", { note: "cli-inspect completes in one wake" });
      return rt.result({ ok: true, routeKind: "noop", note: "no pending suspension" });
    }
    return await handleInbound(rt, config, store, debug);
  } catch (err) {
    await rt.log("error", "cli_inspect_failed", { caughtFrom: "main", message: err?.message, stack: err?.stack });
    return rt.result({ ok: false, code: "FLOW_ERROR", reason: err?.message ?? "unknown" });
  }
}

// --- trigger: a human-written inbound arrived ----------------------------

async function handleInbound(rt, config, store, debug) {
  const inbound = normaliseInbound(rt);
  if (!inbound.ok) {
    await rt.log("error", "malformed_trigger", { reason: inbound.reason });
    return rt.result({ ok: false, code: "MALFORMED_TRIGGER", reason: inbound.reason });
  }
  await rt.log("info", "inbound_received", { channel: inbound.channel, sender: inbound.senderId });

  const operator = new HumanConversation(rt, {
    id: "operator",
    target: { kind: "operator" },
    skills: config.skills,
    // Every reply (refusal, error, empty, interpreted result) threads on the
    // operator's original request subject. Set once so all sends carry it.
    subject: reSubject(inbound.subject, config.replyFallbackSubject),
  });
  const toolNames = allowedToolNames(config.allowedTools);

  // FIRST move is interpretation, NOT a regex / payload-shape branch. The
  // router picks WHICH allowlisted tool the operator wants (or "none"). The
  // operator's text is the prompt; it is never turned into a command.
  const router = new AgentConversation(rt, {
    id: "router",
    ...(config.reasoningAgentId ? { agentId: config.reasoningAgentId } : {}),
    skills: config.skills,
  });
  await rt.log("info", "routing_inbound", { agent: config.reasoningAgentId, choices: toolNames });
  const route = await router.ask(
    "route",
    `An operator sent the message below. We can run exactly these read-only `
      + `local checks: ${toolNames.join(", ")}. Which one are they asking for? `
      + `Answer "none" if the request does not map to one of these.\n\n${inbound.text}`,
    routeSchema(toolNames), { timeoutMs: config.agentTimeoutMs },
  );
  if (debug) await rt.log("debug", "route_decided", { tool: route.tool, reason: route.reason });

  // SAFETY GATE (pure): map the chosen name to an allowlist entry, or
  // refuse. A request for a disallowed/unknown tool stops HERE — cli.mjs is
  // never called, so nothing is executed.
  const resolved = resolveTool(route.tool, config.allowedTools);
  if (!resolved.ok) {
    await rt.log("warn", "tool_refused", { requested: route.tool, reason: resolved.reason });
    const job = openJob(store, inbound, { toolName: route.tool ?? "none", label: route.tool ?? "none", status: "refused" });
    await operator.send(formatRefusal(resolved.reason), { urgency: config.operatorUrgency });
    return rt.result({ ok: true, routeKind: "refused", ref: job.ref, requested: route.tool ?? null, reason: resolved.reason });
  }

  await rt.log("info", "branch_run_tool", { toolName: resolved.toolName, label: resolved.label });
  const job = openJob(store, inbound, { toolName: resolved.toolName, label: resolved.label, status: "running" });

  // Run the allowlisted tool. cli.mjs is the ONLY place a child process
  // runs; the bin+args come entirely from the allowlist entry, never the
  // operator text. Idempotent: a duplicate wake won't re-run.
  const led = store.ledger(job.ref);
  let captured = led.get("tool_ran");
  if (!captured) {
    await rt.log("info", "running_cli", { ref: job.ref, toolName: resolved.toolName });
    const result = await runTool(resolved.toolName, {
      allowedTools: config.allowedTools,
      timeoutMs: config.cliTimeoutMs,
      maxBytes: config.cliMaxBytes,
      cwd: config.cliCwd ?? undefined,
    });
    if (!result.ok) {
      // execFile refused (NOT_ALLOWED — should not happen post-gate) or the
      // spawn failed (EXEC_FAILED). Either way, no interpretation to do.
      await rt.log("error", "cli_failed", { ref: job.ref, code: result.code, error: result.error });
      await operator.send(`Couldn't run "${resolved.label}": ${result.error}.`, { urgency: config.operatorUrgency });
      return rt.result({ ok: false, code: result.code, ref: job.ref, reason: result.error });
    }
    captured = { stdout: result.stdout, stderr: result.stderr, code: result.code };
    led.mark("tool_ran", captured);
    store.append(job, "tool_ran", { code: result.code, bytes: (result.stdout?.length ?? 0) + (result.stderr?.length ?? 0) });
    await rt.log("info", "cli_captured", { ref: job.ref, exitCode: result.code, stdoutBytes: result.stdout?.length ?? 0 });
  }

  // Graceful empty handling: an allowed tool that produced nothing is not an
  // error and is not worth an LLM round-trip.
  if (isEmptyOutput(captured)) {
    job.status = "empty";
    store.append(job, "empty_output", {});
    await rt.log("info", "empty_output", { ref: job.ref, toolName: resolved.toolName });
    if (!led.has("notice_sent")) {
      await operator.send(formatEmptyNote(resolved.label), { urgency: config.operatorUrgency });
      led.mark("notice_sent", { at: Date.now() });
    }
    return rt.result({ ok: true, routeKind: "empty", ref: job.ref, toolName: resolved.toolName });
  }

  // SECOND LLM use: funnel the captured output to the interpreter. The
  // prompt carries the tool LABEL + captured output — not the operator text.
  await rt.log("info", "interpreting_output", { ref: job.ref, agent: config.reasoningAgentId });
  const interpreter = new AgentConversation(rt, {
    id: "interpreter",
    ...(config.reasoningAgentId ? { agentId: config.reasoningAgentId } : {}),
    skills: config.skills,
  });
  const interpreted = await interpreter.ask(
    "interpret",
    buildInterpretPrompt(resolved.label, captured),
    INTERPRET_SCHEMA, { timeoutMs: config.agentTimeoutMs },
  );

  job.status = "interpreted";
  store.append(job, "interpreted", {});
  await rt.log("info", "interpreted", { ref: job.ref });

  // Notify the operator (idempotent on duplicate wakes).
  if (!led.has("notice_sent")) {
    await rt.log("info", "notifying_operator", { ref: job.ref });
    await operator.send(formatOperatorMessage(resolved.label, interpreted.summary), { urgency: config.operatorUrgency });
    led.mark("notice_sent", { at: Date.now() });
  }

  return rt.result({ ok: true, routeKind: "interpreted", ref: job.ref, toolName: resolved.toolName, summary: interpreted.summary });
}

// --- helpers -------------------------------------------------------------

function openJob(store, inbound, fields) {
  const job = {
    ref: `JOB-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    operatorId: inbound.senderId, channel: inbound.channel,
    ...fields,
  };
  store.append(job, "job_opened", { toolName: fields.toolName, status: fields.status });
  return job;
}

// Run only when executed directly (node artifact.mjs / smoke / production).
// The scenario runner imports { main } — this guard prevents auto-run so the
// runner can drive main(mockRt) itself.
if (import.meta.url === `file://${process.argv[1]}`) runArtifact(main);
