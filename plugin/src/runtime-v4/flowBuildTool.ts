// Agent tool: flow_build.
//
// The flowdown-compiler worker needs to call flow.build to register a
// compiled artifact (smoke gate + atomic trigger registration + build
// row in flow_builds). Before this tool existed, every worker had to
// either:
//   1. Use `flowdown rpc flow.build` — which fails from worker context
//      because the CLI's auto-discovery of EASY_GATEWAY_URL +
//      OPENCLAW_GATEWAY_TOKEN doesn't fire there;
//   2. Hand-roll a WebSocket gateway client at /tmp/easy-rpc.mjs or
//      /tmp/gateway-rpc.mjs, copying the UI's Ed25519 device-pairing
//      handshake — see the worker session traces under
//      `~/.openclaw/agents/flowdown-compiler/sessions/` for the
//      multiple times this got reinvented (2026-05-15);
//   3. Call /tools/invoke with `flow_runs_start` for the smoke run and
//      then sqlite3-write a `flow_builds` row directly — bypasses
//      validation + trigger registration + the build's audit fields.
//
// All three paths added 5-12 minutes of worker exploration per compile
// and produced inconsistent results. This tool wraps the same
// `runFlowBuild` implementation the gateway RPC uses, so workers just
// call it like any other tool — no env-var dance, no hand-rolled
// WebSocket, no DB hackery.
//
// Pairs with `flow_runs_start` (fire a built flow) and `flow_runs_get`
// (status check) to give the worker the full compile-and-verify loop
// from a single tool surface.

import { runFlowBuild } from "../flowRuntimeGateway.js";

type ToolResult =
  | { status: "ok"; [k: string]: unknown }
  | { status: "error"; error: string; message: string };

function ok(data: Record<string, unknown> = {}): ToolResult {
  return { status: "ok", ...data };
}

function err(code: string, message: string): ToolResult {
  return { status: "error", error: code, message };
}

export function createFlowBuildTool() {
  return {
    name: "flow_build",
    label: "Build Flow",
    description:
      "Register a compiled flow artifact (the v4 build acceptance gate). Spawns the artifact under " +
      "FLOWDOWN_ACCEPTANCE_SMOKE=1 to verify it loads + reaches its first ask/await without crashing, " +
      "writes a flow_builds row, and atomically registers any triggerSubscriptions from the manifest. " +
      "Pass `workspaceId`, `flowName`, an absolute `flowPath` (relative paths break trigger registration), " +
      "the `artifact` spec ({command, args, cwd}), and `smokeTape` (v4 array of {for, payload} entries) " +
      "or `smokeInput` (legacy v3 object). Returns {build, acceptance, triggers}. Use this in compile " +
      "workers — never hand-roll a WebSocket gateway client.",
    parameters: {
      type: "object",
      required: ["workspaceId", "flowName", "flowPath", "artifact"],
      properties: {
        workspaceId: { type: "string", description: "Target workspace id." },
        flowName: { type: "string", description: "Flow name (matches the directory under flows/)." },
        flowPath: {
          type: "string",
          description:
            "Absolute path to the FLOW.md source. Relative paths cause empty trigger registration " +
            "because the gateway can't re-read the source during trigger setup.",
        },
        artifact: {
          type: "object",
          description: "Artifact spec: {command: string, args?: string[], cwd?: string, env?: Record<string,string>}.",
          properties: {
            command: { type: "string" },
            args: { type: "array", items: { type: "string" } },
            cwd: { type: "string" },
            env: { type: "object" },
          },
        },
        smokeTape: {
          type: "array",
          description:
            "v4 smoke contract: array of {for: string, payload: object} entries. Each entry corresponds to " +
            "an ask_*/await call in the artifact via metadata.__rt.smokeKey. Either smokeTape or smokeRuns " +
            "is required for status='built'.",
          items: { type: "object" },
        },
        smokeRuns: {
          type: "array",
          description: "Multi-branch coverage: array of {tape: [...]} for testing multiple smoke paths.",
          items: { type: "object" },
        },
        smokeInput: {
          description: "Legacy v3 input object passed to the artifact via EASY_FLOW_INPUT_JSON (one process invocation only).",
        },
        sourceText: { type: "string", description: "Optional FLOW.md content for the build's audit trail." },
        triggerSubscriptions: {
          type: "array",
          description: "Trigger subscriptions to register on acceptance.",
          items: { type: "object" },
        },
        bindings: {
          type: "object",
          description: "Bindings spec (e.g. credentials env-var declarations).",
        },
        compileReport: {
          type: "object",
          description: "Compiler-supplied report (compiled-with version, decisions, etc.) for audit.",
        },
        specHashes: {
          type: "object",
          description: "Hash map for spec change detection.",
        },
        status: {
          type: "string",
          description: "'built' (default — runs smoke) or 'failed' (records the failed-build row without smoke).",
        },
        smokeTimeoutMs: {
          type: "number",
          description: "Smoke run timeout in ms (clamped to a sane range by the runtime).",
        },
        triggerState: {
          type: "string",
          description: "Override for trigger state on acceptance: 'active' (default) or 'disabled'.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      try {
        const result = await runFlowBuild(params);
        return ok({
          build: result.build,
          acceptance: result.acceptance,
          triggers: result.triggers,
        });
      } catch (e) {
        return err("flow_build_failed", (e as Error).message);
      }
    },
  };
}
