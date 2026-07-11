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
import { ensureEntityLinked, flowProjectEntityId } from "../projects.js";
import { resolveCreationProjectIds } from "../tools/project-context.js";

type ToolResult =
  | { status: "ok"; [k: string]: unknown }
  | { status: "error"; error: string; message: string };

function ok(data: Record<string, unknown> = {}): ToolResult {
  return { status: "ok", ...data };
}

function err(code: string, message: string): ToolResult {
  return { status: "error", error: code, message };
}

export function createFlowBuildTool(sessionKey?: string) {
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
      "workers — never hand-roll a WebSocket gateway client. For an AGENT-shape flow (`shape: agent` in " +
      "the FLOW.md) OMIT `artifact`: the build instantiates the shared concierge backbone for you (no codegen).",
    parameters: {
      type: "object",
      required: ["workspaceId", "flowName", "flowPath"],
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
          description: "Artifact spec: {command, args?, cwd?, env?}. Required for state-machine flows; OMIT for agent flows (auto-instantiated from the backbone).",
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
          // MUST declare `type: "object"`. Without it the harness arg-sanitiser
          // strips this property before the tool runs, so a top-level smokeInput
          // silently vanishes and the build fails "either smokeTape ... or
          // smokeInput ... is required" — even though the caller passed it. Every
          // other object-shaped param here (artifact, compileReport, bindings)
          // carries an explicit type for the same reason; smokeInput was the lone
          // untyped one. A bare `type: "object"` (no `properties`) still passes
          // arbitrary nested content through, matching `compileReport`.
          type: "object",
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
        project_id: {
          type: "string",
          description: "Optional project id or name. Defaults to the current chat's project.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      // Guard against the LLM-misfire pattern where the worker emits
      // flow_build when it meant flow_triggers_list / flowdown_scan_scripts.
      // Symptom: artifact.command is a no-op shell ("true", "false",
      // "echo", ":") OR the workspaceId / flowName / flowPath look
      // like placeholder values ("bad", "x", "/x"). These calls
      // would otherwise insert real failed-build rows in flow_builds
      // and pollute the audit trail. Reject WITHOUT recording.
      const artifact = params.artifact as { command?: unknown } | undefined;
      const command = typeof artifact?.command === "string" ? artifact.command.trim() : "";
      const NOOP_COMMANDS = new Set(["true", "false", "echo", ":", "noop"]);
      if (NOOP_COMMANDS.has(command)) {
        return err(
          "rejected_placeholder_artifact",
          `flow_build rejected: artifact.command="${command}" is a no-op shell, which indicates an accidental call. ` +
          `If you meant to list triggers, call flow_triggers_list. If you meant to scan helper scripts, call ` +
          `flowdown_scan_scripts. Note: stale trigger rows clean themselves on the next accepted flow_build — you do NOT ` +
          `need a pre-build cleanup. Re-check your tool name and arguments before retrying. No flow_builds row was written.`,
        );
      }
      const ws = typeof params.workspaceId === "string" ? params.workspaceId : "";
      const flowName = typeof params.flowName === "string" ? params.flowName : "";
      const flowPath = typeof params.flowPath === "string" ? params.flowPath : "";
      if (
        ws === "bad" || ws === "x" || ws.length < 8 ||
        flowName === "x" || flowName === "test" || flowName.length < 2 ||
        flowPath === "/x" || flowPath.length < 8
      ) {
        return err(
          "rejected_placeholder_artifact",
          `flow_build rejected: workspaceId/flowName/flowPath look like placeholder values ` +
          `(ws="${ws}", flowName="${flowName}", flowPath="${flowPath}"). ` +
          `Re-check your tool name and arguments before retrying. No flow_builds row was written.`,
        );
      }

      try {
        const projectIds = resolveCreationProjectIds({
          projectId: params.project_id,
          sessionKey,
        });
        const result = await runFlowBuild(params);
        ensureEntityLinked("flow", flowProjectEntityId(ws, flowName), projectIds);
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
