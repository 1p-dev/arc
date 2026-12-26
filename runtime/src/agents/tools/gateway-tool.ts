import { Type } from "@sinclair/typebox";
import { isRestartEnabled } from "../../config/commands.js";
import { getConfigValueAtPath, parseConfigPath } from "../../config/config-paths.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { parseConfigJson5, resolveConfigSnapshotHash } from "../../config/io.js";
import { applyMergePatch } from "../../config/merge-patch.js";
import { extractDeliveryInfo } from "../../config/sessions.js";
import {
  formatDoctorNonInteractiveHint,
  type RestartSentinelPayload,
  writeRestartSentinel,
} from "../../infra/restart-sentinel.js";
import { scheduleGatewaySigusr1Restart } from "../../infra/restart.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isPlainObject } from "../../utils.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import { programModelConfigChanges, programModelConfirm } from "../confirm/program-model.js";
import { stringEnum } from "../schema/typebox.js";
import { type AnyAgentTool, jsonResult, readStringParam, ToolInputError } from "./common.js";
import { configSnapshotToolResult, configValueForRead, configWriteToolResult } from "./config-tool-results.js";
import { callGatewayTool, readGatewayCallOptions } from "./gateway.js";

const log = createSubsystemLogger("gateway-tool");

const DEFAULT_UPDATE_TIMEOUT_MS = 20 * 60_000;

function resolveBaseHashFromSnapshot(snapshot: unknown): string | undefined {
  if (!snapshot || typeof snapshot !== "object") {
    return undefined;
  }
  const hashValue = (snapshot as { hash?: unknown }).hash;
  const rawValue = (snapshot as { raw?: unknown }).raw;
  const hash = resolveConfigSnapshotHash({
    hash: typeof hashValue === "string" ? hashValue : undefined,
    raw: typeof rawValue === "string" ? rawValue : undefined,
  });
  return hash ?? undefined;
}

function resolveConfigValueFromSnapshot(snapshot: unknown, requestedPath: string) {
  const parsedPath = parseConfigPath(requestedPath);
  if (!parsedPath.ok || !parsedPath.path) {
    throw new ToolInputError(parsedPath.error ?? "Invalid config path.");
  }
  if (!isPlainObject(snapshot) || !isPlainObject(snapshot.config)) {
    throw new Error("Invalid config snapshot.");
  }

  const value = getConfigValueAtPath(snapshot.config, parsedPath.path);
  const path = parsedPath.path.join(".");
  if (value === undefined) {
    throw new ToolInputError(`Config path not found: ${path}`);
  }

  const hash = resolveBaseHashFromSnapshot(snapshot);
  return {
    path,
    ...configValueForRead(value, path),
    ...(hash ? { hash } : {}),
  };
}

/**
 * What the write would set up that runs as a program here, worked out as the gateway will merge it. Text it cannot
 * read is left for the gateway to refuse. The base hash holds the write to the config read here.
 */
function programModelChangesOf(snapshot: unknown, raw: string, patch: boolean): string[] {
  const parsed = parseConfigJson5(raw);
  if (!parsed.ok) {
    return [];
  }
  const before = isPlainObject(snapshot) ? snapshot.config : undefined;
  const after = patch ? applyMergePatch(before, parsed.parsed, { mergeObjectArraysById: true }) : parsed.parsed;
  return programModelConfigChanges(before, after);
}

const GATEWAY_ACTIONS = [
  "restart",
  "config.get",
  "config.schema.lookup",
  "config.apply",
  "config.patch",
  "delivery.unpin",
  "update.run",
] as const;

// NOTE: Using a flattened object schema instead of Type.Union([Type.Object(...), ...])
// because Claude API on Vertex AI rejects nested anyOf schemas as invalid JSON Schema.
// The discriminator (action) determines which properties are relevant; runtime validates.
const GatewayToolSchema = Type.Object({
  action: stringEnum(GATEWAY_ACTIONS),
  // restart
  delayMs: Type.Optional(Type.Number()),
  // restart, and with confirm: one line on why
  reason: Type.Optional(Type.String()),
  // config.apply, config.patch
  confirm: Type.Optional(Type.String({ description: "A confirm token, when the tool asks for one." })),
  // config.get, config.schema.lookup, config.apply, update.run
  gatewayUrl: Type.Optional(Type.String()),
  gatewayToken: Type.Optional(Type.String()),
  timeoutMs: Type.Optional(Type.Number()),
  // config.get, config.schema.lookup
  path: Type.Optional(Type.String({ description: "Target config path in dot notation." })),
  // config.apply, config.patch
  raw: Type.Optional(Type.String()),
  baseHash: Type.Optional(Type.String()),
  // delivery.unpin
  chat: Type.Optional(
    Type.String({ description: "delivery.unpin: session key of the chat whose delivery link to remove." }),
  ),
  // config.apply, config.patch, update.run
  sessionKey: Type.Optional(Type.String()),
  note: Type.Optional(Type.String()),
  restartDelayMs: Type.Optional(Type.Number()),
  // [g1-patch] config.apply, config.patch, delivery.unpin (and config.set on the wire) require
  // this flag to be true. The runtime server-method refuses the call otherwise
  // and returns an error naming the skill-router (nano-config-safety ->
  // config-safety -> config-<section>) that must be loaded before retrying.
  acknowledged_skills_loaded: Type.Optional(Type.Boolean()),
});
// NOTE: We intentionally avoid top-level `allOf`/`anyOf`/`oneOf` conditionals here:
// - OpenAI rejects tool schemas that include these keywords at the *top-level*.
// - Claude/Vertex has other JSON Schema quirks.
// Conditional requirements (like `raw` for config.apply) are enforced at runtime.

export function createGatewayTool(opts?: {
  agentSessionKey?: string;
  runId?: string;
  config?: PlayerOneConfig;
}): AnyAgentTool {
  return {
    label: "Gateway",
    name: "gateway",
    ownerOnly: true,
    description:
      "Restart, inspect config, inspect a specific config schema path, apply config, or update the gateway in-place (SIGUSR1). Use config.get with a targeted dot path; without one it returns the hash, validity and an outline of the config (its keys and sizes, agent ids), and a value too large to return whole comes back as an outline the same way, so narrow the path. Use config.schema.lookup with a targeted dot path before config edits. Use config.patch for safe partial config updates (merges with existing). Use config.apply only when replacing entire config. Both answer with what changed (each key path with its value before and after, secrets redacted), the new hash for the next write, and whether a restart is scheduled; both restart after writing unless the change applies live. Use delivery.unpin with `chat` to unlink a channel from a chat it shares (a config write that drops the binding does not unlink). Always pass a human-readable completion message via the `note` parameter so the system can deliver it to the user after restart. config.patch, config.apply and delivery.unpin require `acknowledged_skills_loaded: true`; the gateway refuses the call otherwise and the error names the config-safety skill family that must be loaded first.",
    parameters: GatewayToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const action = readStringParam(params, "action", { required: true });
      if (action === "restart") {
        if (!isRestartEnabled(opts?.config)) {
          throw new Error("Gateway restart is disabled (commands.restart=false).");
        }
        const sessionKey =
          typeof params.sessionKey === "string" && params.sessionKey.trim()
            ? params.sessionKey.trim()
            : opts?.agentSessionKey?.trim() || undefined;
        const delayMs =
          typeof params.delayMs === "number" && Number.isFinite(params.delayMs)
            ? Math.floor(params.delayMs)
            : undefined;
        const reason =
          typeof params.reason === "string" && params.reason.trim() ? params.reason.trim().slice(0, 200) : undefined;
        const note = typeof params.note === "string" && params.note.trim() ? params.note.trim() : undefined;
        // Extract channel + threadId for routing after restart
        // Supports both :thread: (most channels) and :topic: (Telegram)
        const { deliveryContext, threadId } = extractDeliveryInfo(sessionKey);
        const payload: RestartSentinelPayload = {
          kind: "restart",
          status: "ok",
          ts: Date.now(),
          sessionKey,
          deliveryContext,
          threadId,
          message: note ?? reason ?? null,
          doctorHint: formatDoctorNonInteractiveHint(),
          stats: {
            mode: "gateway.restart",
            reason,
          },
        };
        try {
          await writeRestartSentinel(payload);
        } catch {
          // ignore: sentinel is best-effort
        }
        log.info(`gateway tool: restart requested (delayMs=${delayMs ?? "default"}, reason=${reason ?? "none"})`);
        const scheduled = scheduleGatewaySigusr1Restart({
          delayMs,
          reason,
        });
        return jsonResult(scheduled);
      }

      const gatewayOpts = readGatewayCallOptions(params);

      const resolveGatewayWriteMeta = (): {
        sessionKey: string | undefined;
        note: string | undefined;
        restartDelayMs: number | undefined;
      } => {
        const sessionKey =
          typeof params.sessionKey === "string" && params.sessionKey.trim()
            ? params.sessionKey.trim()
            : opts?.agentSessionKey?.trim() || undefined;
        const note = typeof params.note === "string" && params.note.trim() ? params.note.trim() : undefined;
        const restartDelayMs =
          typeof params.restartDelayMs === "number" && Number.isFinite(params.restartDelayMs)
            ? Math.floor(params.restartDelayMs)
            : undefined;
        return { sessionKey, note, restartDelayMs };
      };

      const resolveConfigWriteParams = async (): Promise<{
        raw: string;
        baseHash: string;
        sessionKey: string | undefined;
        note: string | undefined;
        restartDelayMs: number | undefined;
        acknowledged_skills_loaded: boolean;
        verdict: ReturnType<typeof programModelConfirm>;
      }> => {
        const raw = readStringParam(params, "raw", { required: true });
        const snapshot = await callGatewayTool("config.get", gatewayOpts, {});
        const baseHash = readStringParam(params, "baseHash") ?? resolveBaseHashFromSnapshot(snapshot);
        if (!baseHash) {
          throw new Error("Missing baseHash from config snapshot.");
        }
        // [g1-patch] Forward the safety acknowledgement to the runtime. The
        // runtime server-method enforces ack === true; we do not default it
        // here so an agent that omits it still hits the refusal and learns
        // about the skill router from the error message.
        const acknowledged_skills_loaded = params.acknowledged_skills_loaded === true;
        return {
          raw,
          baseHash,
          ...resolveGatewayWriteMeta(),
          acknowledged_skills_loaded,
          verdict: programModelConfirm(programModelChangesOf(snapshot, raw, action === "config.patch"), {
            confirm: toolCallConfirmOf("gateway", params),
            sessionKey: opts?.agentSessionKey,
            runId: opts?.runId,
          }),
        };
      };

      if (action === "config.get") {
        const requestedPath = Object.hasOwn(params, "path")
          ? readStringParam(params, "path", { required: true, label: "path" })
          : undefined;
        const result = await callGatewayTool("config.get", gatewayOpts, {});
        if (requestedPath) {
          return jsonResult({ ok: true, result: resolveConfigValueFromSnapshot(result, requestedPath) });
        }
        const hash = resolveBaseHashFromSnapshot(result);
        return jsonResult({
          ok: true,
          result: { ...configSnapshotToolResult(result), ...(hash ? { hash } : {}) },
        });
      }
      if (action === "config.schema.lookup") {
        const path = readStringParam(params, "path", {
          required: true,
          label: "path",
        });
        const result = await callGatewayTool("config.schema.lookup", gatewayOpts, { path });
        return jsonResult({ ok: true, result });
      }
      if (action === "config.apply") {
        const { raw, baseHash, sessionKey, note, restartDelayMs, acknowledged_skills_loaded, verdict } =
          await resolveConfigWriteParams();
        if (verdict && !verdict.ok) {
          return jsonResult({ ok: false, error: verdict.error, message: verdict.message });
        }
        const result = await callGatewayTool("config.apply", gatewayOpts, {
          raw,
          baseHash,
          sessionKey,
          note,
          restartDelayMs,
          acknowledged_skills_loaded,
        });
        verdict?.recordConfirmed();
        return jsonResult({ ok: true, result: configWriteToolResult(result) });
      }
      if (action === "config.patch") {
        const { raw, baseHash, sessionKey, note, restartDelayMs, acknowledged_skills_loaded, verdict } =
          await resolveConfigWriteParams();
        if (verdict && !verdict.ok) {
          return jsonResult({ ok: false, error: verdict.error, message: verdict.message });
        }
        const result = await callGatewayTool("config.patch", gatewayOpts, {
          raw,
          baseHash,
          sessionKey,
          note,
          restartDelayMs,
          acknowledged_skills_loaded,
        });
        verdict?.recordConfirmed();
        return jsonResult({ ok: true, result: configWriteToolResult(result) });
      }
      if (action === "delivery.unpin") {
        const chat = readStringParam(params, "chat", { required: true, label: "chat" });
        // Forwarded as given, like config.patch: an agent that omits it meets the
        // runtime's refusal, which names the skills to load.
        const result = await callGatewayTool("config.delivery.unpin", gatewayOpts, {
          sessionKey: chat,
          acknowledged_skills_loaded: params.acknowledged_skills_loaded === true,
        });
        return jsonResult({ ok: true, result });
      }
      if (action === "update.run") {
        const { sessionKey, note, restartDelayMs } = resolveGatewayWriteMeta();
        const updateTimeoutMs = gatewayOpts.timeoutMs ?? DEFAULT_UPDATE_TIMEOUT_MS;
        const updateGatewayOpts = {
          ...gatewayOpts,
          timeoutMs: updateTimeoutMs,
        };
        const result = await callGatewayTool("update.run", updateGatewayOpts, {
          sessionKey,
          note,
          restartDelayMs,
          timeoutMs: updateTimeoutMs,
        });
        return jsonResult({ ok: true, result });
      }

      throw new Error(`Unknown action: ${action}`);
    },
  };
}
