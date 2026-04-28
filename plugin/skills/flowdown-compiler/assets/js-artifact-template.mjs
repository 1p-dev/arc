#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEBUG_ENABLED = process.env.FLOWDOWN_DEBUG === "1" || process.argv.includes("--debug");
const DEBUG_LOG_PATH = process.env.FLOWDOWN_DEBUG_LOG_PATH || "";

function readInput() {
  const raw = process.env.EASY_FLOW_INPUT_JSON || "{}";
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("EASY_FLOW_INPUT_JSON must be a JSON object");
    }
    return parsed;
  } catch (err) {
    throw new Error(`Invalid EASY_FLOW_INPUT_JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function getProviderPayload(input) {
  if (input?.payload && typeof input.payload === "object" && !Array.isArray(input.payload)) {
    return input.payload;
  }
  return {};
}

function getTriggerMetadata(input) {
  if (input?.trigger && typeof input.trigger === "object" && !Array.isArray(input.trigger)) {
    return input.trigger;
  }
  return {};
}

async function flowdown(command, args = [], options = {}) {
  const cli = process.env.FLOWDOWN_CLI_PATH || "flowdown";
  let child;
  try {
    child = spawn(process.execPath, [cli, command, ...args], {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    throw new Error(`Failed to start flowdown ${command}: ${err instanceof Error ? err.message : String(err)}`);
  }

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  const outcome = await Promise.race([
    once(child, "close").then(([code, signal]) => ({ code, signal })),
    once(child, "error").then(([err]) => {
      throw new Error(`flowdown ${command} process error: ${err instanceof Error ? err.message : String(err)}`);
    }),
  ]);
  const { code, signal } = outcome;
  if (code !== 0) {
    const error = new Error(`${command} failed with code ${code ?? signal}: ${stderr || stdout}`);
    error.code = code;
    error.stdout = stdout;
    error.stderr = stderr;
    throw error;
  }

  if (options.json === false) return stdout;
  try {
    return stdout.trim() ? JSON.parse(stdout) : null;
  } catch (err) {
    throw new Error(`flowdown ${command} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function status(message, data = null) {
  const args = [message];
  if (data !== null) args.push("--data-json", JSON.stringify(data));
  return flowdown("status", args);
}

async function log(level, message, data = null) {
  const args = ["--level", level, message];
  if (data !== null) args.push("--data-json", JSON.stringify(data));
  return flowdown("log", args);
}

async function debugLog(message, data = null) {
  if (!DEBUG_ENABLED) return;
  const entry = {
    ts: new Date().toISOString(),
    level: "debug",
    message,
    data,
  };
  await log("debug", message, data);
  if (DEBUG_LOG_PATH) {
    await appendFile(DEBUG_LOG_PATH, `${JSON.stringify(entry)}\n`, "utf8");
  }
}

async function progress(completed, total = null, label = null) {
  const args = ["--completed", String(completed)];
  if (total !== null) args.push("--total", String(total));
  if (label !== null) args.push("--label", label);
  return flowdown("progress", args);
}

async function heartbeat() {
  const beat = await flowdown("heartbeat");
  if (beat?.stopRequested) {
    await status(`Stopped: ${beat.reason || "requested"}`);
    process.exit(0);
  }
  return beat;
}

async function callAgent({ prompt, schema, schemaName, agentId, timeoutMs = 300000 }) {
  const dir = await mkdtemp(join(tmpdir(), "flowdown-agent-"));
  try {
    const promptPath = join(dir, "prompt.txt");
    await writeFile(promptPath, prompt, "utf8");
    const args = ["--prompt-file", promptPath, "--timeout-ms", String(timeoutMs)];

    if (agentId) args.push("--agent", agentId);
    if (schema) {
      const schemaPath = join(dir, "schema.json");
      await writeFile(schemaPath, JSON.stringify(schema, null, 2), "utf8");
      args.push("--schema-file", schemaPath);
      if (schemaName) args.push("--schema-name", schemaName);
    }

    return await flowdown("call-agent", args);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function saveResult(result) {
  return flowdown("result", ["--json", JSON.stringify(result)]);
}

async function runBusinessProcess(input) {
  const trigger = getTriggerMetadata(input);
  const payload = getProviderPayload(input);
  await log("info", "Flow artifact started", { flowName: process.env.EASY_FLOW_NAME || null });
  await debugLog("Debug mode enabled", {
    runId: process.env.EASY_RUN_ID || null,
    flowName: process.env.EASY_FLOW_NAME || null,
    hasLocalDebugLog: Boolean(DEBUG_LOG_PATH),
    triggerKind: typeof trigger.kind === "string" ? trigger.kind : null,
    hasProviderPayload: Object.keys(payload).length > 0,
  });
  await status("Starting");

  // Replace this with implementation compiled from the Flowdown specification.
  // Do not guess missing business rules. Stop compilation until the source is clarified.
  await heartbeat();
  await debugLog("Heartbeat completed before placeholder process step");
  await progress(1, 1, "steps");

  return {
    status: "completed",
    input,
    summary: "Replace this placeholder with the compiled flow result.",
  };
}

async function main() {
  const input = readInput();
  const result = await runBusinessProcess(input);
  await saveResult(result);
}

main().catch(async (err) => {
  const message = err instanceof Error ? err.message : String(err);
  try {
    await log("error", message);
  } catch {
    // Best effort only. The process still needs to fail.
  }
  process.exitCode = 1;
});
