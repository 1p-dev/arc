#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";

const DEBUG_ENABLED = process.env.FLOWDOWN_DEBUG === "1" || process.argv.includes("--debug");
const DEBUG_LOG_PATH = process.env.FLOWDOWN_DEBUG_LOG_PATH || "";
const PASSTHROUGH_AGENT_ID = "passthrough";

const haikuNumberSchema = {
  type: "object",
  required: ["items"],
  additionalProperties: false,
  properties: {
    items: {
      type: "array",
      minItems: 3,
      maxItems: 3,
      items: {
        type: "object",
        required: ["index", "randomNumber", "haiku"],
        additionalProperties: false,
        properties: {
          index: {
            type: "integer",
            minimum: 1,
            maximum: 3,
          },
          randomNumber: {
            type: "integer",
            minimum: 1,
            maximum: 100,
          },
          haiku: {
            type: "object",
            required: ["line1", "line2", "line3"],
            additionalProperties: false,
            properties: {
              line1: { type: "string" },
              line2: { type: "string" },
              line3: { type: "string" },
            },
          },
        },
      },
    },
  },
};

function readInput() {
  const raw = process.env.PLAYER_ONE_FLOW_INPUT_JSON || "{}";
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("PLAYER_ONE_FLOW_INPUT_JSON must be a JSON object");
    }
    return parsed;
  } catch (err) {
    throw new Error(`Invalid PLAYER_ONE_FLOW_INPUT_JSON: ${errorMessage(err)}`);
  }
}

function validateInput(input) {
  if (typeof input.outputDir !== "string" || !input.outputDir.trim()) {
    throw new Error("outputDir is required and must be a non-empty string");
  }
  if (input.filePrefix != null && (typeof input.filePrefix !== "string" || !input.filePrefix.trim())) {
    throw new Error("filePrefix must be a non-empty string when provided");
  }
  return {
    outputDir: resolve(input.outputDir.trim()),
    filePrefix: input.filePrefix?.trim() || "haiku-number",
  };
}

async function flowdown(command, args = [], options = {}) {
  const cliPath = process.env.FLOWDOWN_CLI_PATH;
  const spawnCommand = cliPath ? process.execPath : "flowdown";
  const spawnArgs = cliPath ? [cliPath, command, ...args] : [command, ...args];
  await debugLocal("flowdown command starting", { command, args: redactArgs(args) });
  let child;
  try {
    child = spawn(spawnCommand, spawnArgs, {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    throw new Error(`Failed to start flowdown ${command}: ${errorMessage(err)}`);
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
      throw new Error(`flowdown ${command} process error: ${errorMessage(err)}`);
    }),
  ]);

  if (outcome.code !== 0) {
    throw new Error(`${command} failed with code ${outcome.code ?? outcome.signal}: ${stderr || stdout}`);
  }

  if (options.json === false) return stdout;
  try {
    return stdout.trim() ? JSON.parse(stdout) : null;
  } catch (err) {
    throw new Error(`flowdown ${command} returned invalid JSON: ${errorMessage(err)}`);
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
  await log("debug", message, data);
  await debugLocal(message, data);
}

async function debugLocal(message, data = null) {
  if (!DEBUG_ENABLED || !DEBUG_LOG_PATH) return;
  const entry = {
    ts: new Date().toISOString(),
    level: "debug",
    message,
    data,
  };
  await appendFile(DEBUG_LOG_PATH, `${JSON.stringify(entry)}\n`, "utf8");
}

async function progress(completed, total, label) {
  const args = ["--completed", String(completed), "--total", String(total), "--label", label];
  return flowdown("progress", args);
}

async function emitEvent(type, payload = null) {
  const args = [type];
  if (payload !== null) args.push("--payload-json", JSON.stringify(payload));
  return flowdown("event", args);
}

async function rpc(method, params = {}) {
  return flowdown("rpc", [method, "--json", JSON.stringify(params)]);
}

async function heartbeat() {
  const beat = await flowdown("heartbeat");
  if (beat?.stopRequested) {
    await status(`Stopped: ${beat.reason || "requested"}`);
    process.exit(0);
  }
  return beat;
}

async function callAgentForHaikuNumbers() {
  const dir = await mkdtemp(join(tmpdir(), "flowdown-haiku-number-"));
  try {
    const promptPath = join(dir, "prompt.txt");
    const schemaPath = join(dir, "schema.json");
    await writeFile(promptPath, [
      "Return exactly three items.",
      "Each item must include a unique index from 1 to 3, one random integer between 1 and 100, and one original three-line haiku.",
      "Return ONLY strict JSON matching the provided schema.",
      "Do not include markdown or commentary.",
    ].join("\n"), "utf8");
    await writeFile(schemaPath, JSON.stringify(haikuNumberSchema, null, 2), "utf8");

    await status("Requesting haikus and random numbers from passthrough agent");
    await debugLog("Calling passthrough agent for haiku-number items", { agentId: PASSTHROUGH_AGENT_ID });
    const response = await flowdown("call-agent", [
      "--agent",
      PASSTHROUGH_AGENT_ID,
      "--prompt-file",
      promptPath,
      "--schema-file",
      schemaPath,
      "--schema-name",
      "haiku-number-items",
      "--timeout-ms",
      "120000",
      "--max-validation-attempts",
      "2",
    ]);

    if (!response || response.status !== "completed" || !response.data) {
      throw new Error(`agent did not return completed schema data: ${JSON.stringify(response)}`);
    }
    return validateHaikuNumberItems(response.data);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function validateHaikuNumberItems(data) {
  if (!data || typeof data !== "object" || !Array.isArray(data.items) || data.items.length !== 3) {
    throw new Error(`agent response must contain exactly three items: ${JSON.stringify(data)}`);
  }
  const seenIndexes = new Set();
  return data.items.map((item) => {
    if (!item || typeof item !== "object") {
      throw new Error(`agent item must be an object: ${JSON.stringify(item)}`);
    }
    if (!Number.isInteger(item.index) || item.index < 1 || item.index > 3 || seenIndexes.has(item.index)) {
      throw new Error(`agent item index must be unique integer 1..3: ${JSON.stringify(item)}`);
    }
    seenIndexes.add(item.index);
    if (!Number.isInteger(item.randomNumber) || item.randomNumber < 1 || item.randomNumber > 100) {
      throw new Error(`agent randomNumber must be integer 1..100: ${JSON.stringify(item)}`);
    }
    if (!item.haiku || typeof item.haiku !== "object") {
      throw new Error(`agent haiku must be an object: ${JSON.stringify(item)}`);
    }
    for (const key of ["line1", "line2", "line3"]) {
      if (typeof item.haiku[key] !== "string" || !item.haiku[key].trim()) {
        throw new Error(`agent haiku.${key} must be a non-empty string: ${JSON.stringify(item)}`);
      }
    }
    return {
      index: item.index,
      randomNumber: item.randomNumber,
      haiku: {
        line1: item.haiku.line1.trim(),
        line2: item.haiku.line2.trim(),
        line3: item.haiku.line3.trim(),
      },
    };
  }).sort((a, b) => a.index - b.index);
}

async function saveResult(result) {
  return flowdown("result", ["--json", JSON.stringify(result)]);
}

async function runBusinessProcess(input) {
  await log("info", "Haiku and random number file flow started", { flowName: process.env.PLAYER_ONE_FLOW_NAME || null });
  await debugLog("Debug mode enabled", {
    runId: process.env.PLAYER_ONE_RUN_ID || null,
    hasLocalDebugLog: Boolean(DEBUG_LOG_PATH),
  });

  await status("Validating input");
  const config = validateInput(input);
  await debugLog("Validated input", { outputDir: config.outputDir, filePrefix: config.filePrefix });

  await status("Preparing output directory");
  try {
    await mkdir(config.outputDir, { recursive: true });
  } catch (err) {
    throw new Error(`Failed to create output directory ${config.outputDir}: ${errorMessage(err)}`);
  }
  await log("info", "Output directory ready", { outputDir: config.outputDir });
  await emitEvent("output_prepared", { outputDir: config.outputDir });

  await heartbeat();
  const items = await callAgentForHaikuNumbers();
  await log("info", "Haikus and random numbers received", { count: items.length });
  await emitEvent("haiku_numbers_received", { count: items.length });

  const files = [];
  await status("Writing haiku and random number files");
  for (const item of items) {
    await heartbeat();
    const filePath = join(config.outputDir, `${config.filePrefix}-${item.index}.json`);
    const payload = {
      index: item.index,
      randomNumber: item.randomNumber,
      haiku: item.haiku,
      generatedAt: new Date().toISOString(),
    };
    await debugLog("Writing output file", { index: item.index, filePath });
    try {
      await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    } catch (err) {
      throw new Error(`Failed to write output file ${filePath}: ${errorMessage(err)}`);
    }
    files.push(filePath);
    await log("info", "Output file written", { index: item.index, filePath });
    await progress(item.index, 3, "files");
  }

  await rpc("flow.runtime.emitEvent", {
    type: "cli_rpc_surface_checked",
    payload: {
      commandsTouched: [
        "log",
        "status",
        "progress",
        "event",
        "call-agent",
        "result",
        "heartbeat",
        "rpc",
      ],
    },
  });

  const result = {
    items,
    outputDir: config.outputDir,
    files,
    filesWritten: files.length,
  };
  await status("Saving final result");
  await saveResult(result);
  await log("info", "Haiku and random number file flow completed", result);
  return result;
}

async function main() {
  const input = readInput();
  await runBusinessProcess(input);
}

main().catch(async (err) => {
  const message = errorMessage(err);
  try {
    await log("error", message);
  } catch {
    // Best effort only. The process still needs to fail.
  }
  process.exitCode = 1;
});

function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

function redactArgs(args) {
  return args.map((arg, index) => {
    const previous = args[index - 1];
    if (previous === "--prompt-file" || previous === "--schema-file") return "[file]";
    return arg;
  });
}
