/**
 * Main-side tools for authoring dynamic tools.
 *
 * All tools in this file are owner-gated: only the `main` agent (or
 * whichever agent is designated owner) may author, update, retire, or
 * preview dynamic tools. Sandboxed agents never see these tools.
 *
 * `tool_secret_*` tools manage the persistent secret store used by the
 * dynamic-tool executor. Values never appear in responses; tools can
 * only register/list/delete by name.
 */

import { readDefinition, retireDefinition, writeDefinition } from "../dynamic-tools/storage.js";
import {
  registerOne,
  snapshotCatalogue,
  unregisterOne,
} from "../dynamic-tools/registrar.js";
import {
  executeDynamicTool,
  previewResolvedRequest,
} from "../dynamic-tools/executor.js";
import {
  deleteSecret,
  hasSecret,
  listSecretNames,
  setSecret,
} from "../dynamic-tools/secret-store.js";
import { referencedSecretNames, validateDefinition } from "../dynamic-tools/schema.js";
import type { DynamicToolDefinition } from "../dynamic-tools/schema.js";
import { isAgentSandboxed } from "../agent-sandbox.js";
import { reprovisionSandboxTargets } from "../agent-reprovision.js";
import * as fs from "fs";
import { composeAgentsIntoConfig } from "../config-write.js";
import { getConfigPath } from "../openclaw-paths.js";
import { isToolReachableBySandboxAgent } from "openclaw/plugin-sdk/sandbox";

const OWNER_AGENT = "main";

function ok(payload: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function err(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message, ...extra }) }] };
}

function ownerCheck(callerAgentId: string) {
  if (callerAgentId !== OWNER_AGENT) {
    return err("not_owner", `only '${OWNER_AGENT}' may author dynamic tools (called from '${callerAgentId}')`);
  }
  return null;
}

/**
 * Groups whose members are jailed (customer-facing / sandboxed) agents. A
 * custom tool reachable by such an agent MUST be `sandbox_`-prefixed so it
 * resolves under the sandbox tool-policy prefix rule.
 *
 * Kept as a small local set on purpose: the sandbox tool-policy layer is the
 * authoritative enforcer and fails closed, so if this misses a jailed group
 * the only consequence is the tool is created but silently unreachable (a
 * foot-gun this check exists to prevent), never a boundary breach.
 */
const SANDBOX_GROUPS = new Set(["support"]);

/**
 * Author-time guard: if a definition targets any jailed agent or sandbox
 * group, its name must start with `sandbox_` -- otherwise the sandbox boundary
 * (which only surfaces `^sandbox_` tools) can never expose it to that agent.
 * Returns an error response to short-circuit, or null when the name is fine.
 */
function sandboxPrefixCheck(def: DynamicToolDefinition) {
  if (def.name.startsWith("sandbox_")) return null;
  const jailedAgent = (def.availableToAgents ?? []).find((id) => {
    try {
      return isAgentSandboxed(id);
    } catch {
      return false;
    }
  });
  const jailedGroup = (def.availableToGroups ?? []).find((g) => SANDBOX_GROUPS.has(g));
  const target = jailedAgent ?? jailedGroup;
  if (!target) return null;
  return err(
    "sandbox_prefix_required",
    `tool '${def.name}' targets a sandboxed agent/group ('${target}') but is not sandbox_-prefixed. ` +
      `Jailed agents can only see tools named sandbox_*. Rename it to 'sandbox_${def.name}'.`,
  );
}

/** Load + compose openclaw.json into the shape the sandbox predicate reads. */
function loadComposedConfig(): unknown {
  try {
    return composeAgentsIntoConfig(JSON.parse(fs.readFileSync(getConfigPath(), "utf-8")));
  } catch {
    return undefined;
  }
}

// ── tool_create ──────────────────────────────────────────────────────

type ApiHandle = { registerTool: (factory: (ctx: unknown) => unknown) => void; logger: { info: (m: string) => void; warn: (m: string) => void } };

export function createToolCreateTool(callerAgentId: string, api: ApiHandle) {
  return {
    name: "tool_create",
    label: "Create dynamic tool",
    description:
      "Author a new HTTP-backed tool that sandboxed agents can call. You provide the URL template, headers (with {{secret:name}} refs), input schema, and response-field whitelist. The tool is registered immediately and becomes callable on the next turn for agents matched by availableToAgents / availableToGroups. Owner-only. Follow the `tool-author` skill's red-team checklist before calling.",
    parameters: {
      type: "object",
      required: ["definition"],
      properties: {
        definition: {
          type: "object",
          description: "A DynamicToolDefinition object (see the tool-author skill for the schema).",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const notOwner = ownerCheck(callerAgentId);
      if (notOwner) return notOwner;

      const raw = params.definition;
      if (!raw || typeof raw !== "object") return err("bad_input", "definition must be an object");

      const candidate = raw as Partial<DynamicToolDefinition>;
      const validation = validateDefinition({
        ...candidate,
        createdAt: candidate.createdAt ?? new Date().toISOString(),
        createdBy: candidate.createdBy ?? callerAgentId,
        version: candidate.version ?? 1,
      });
      if (!validation.valid) return err("invalid_definition", "definition failed validation", { issues: validation.issues });

      const def: DynamicToolDefinition = {
        name: candidate.name as string,
        description: candidate.description as string,
        ...(candidate.label !== undefined && { label: candidate.label }),
        input_schema: candidate.input_schema as DynamicToolDefinition["input_schema"],
        impl: candidate.impl as DynamicToolDefinition["impl"],
        response: candidate.response as DynamicToolDefinition["response"],
        ...(candidate.availableToAgents !== undefined && { availableToAgents: candidate.availableToAgents }),
        ...(candidate.availableToGroups !== undefined && { availableToGroups: candidate.availableToGroups }),
        createdAt: new Date().toISOString(),
        createdBy: callerAgentId,
        version: 1,
      };

      const badPrefix = sandboxPrefixCheck(def);
      if (badPrefix) return badPrefix;

      // Refuse to overwrite an existing tool via create (use tool_update instead).
      // Retired names stay reserved so audit history keeps resolving to a single
      // definition -- create under a new name to bring a capability back.
      const existing = await readDefinition(def.name);
      if (existing) {
        return existing.retiredAt
          ? err("name_reserved", `tool '${def.name}' is retired; its name stays reserved so audit history resolves -- create it under a new name`)
          : err("already_exists", `tool '${def.name}' already exists; use tool_update, or retire it and create under a new name`);
      }

      // Surface secret-registration warnings up front so main knows what still needs to be registered.
      const needed = referencedSecretNames(def);
      const missing = needed.filter((n) => !hasSecret(n));

      await writeDefinition(def);
      const hotRegistered = registerOne(api, def);
      // Make it live for any SANDBOXED target now, without a gateway restart:
      // a jailed agent only dispatches tools in its persisted allowlist, which
      // is recomputed here in-process (see agent-reprovision).
      const reprovisioned = await reprovisionSandboxTargets(def, api.logger);

      return ok({
        ok: true,
        name: def.name,
        version: def.version,
        hotRegistered,
        reprovisioned,
        missing_secrets: missing,
        message: hotRegistered
          ? `Tool '${def.name}' registered${reprovisioned.length ? ` and made live for ${reprovisioned.join(", ")} (no restart)` : ""}. ${missing.length ? "Register missing secrets before it can execute successfully." : "Ready to use."}`
          : `Tool '${def.name}' saved. Hot-register failed; a gateway reload will register it on next boot.`,
      });
    },
  };
}

// ── tool_update ──────────────────────────────────────────────────────

export function createToolUpdateTool(callerAgentId: string, api: ApiHandle) {
  return {
    name: "tool_update",
    label: "Update dynamic tool",
    description:
      "Replace an existing dynamic tool's definition. Version bumps automatically. The old version is not preserved on disk in v1 -- treat updates as atomic replacements. Owner-only.",
    parameters: {
      type: "object",
      required: ["name", "definition"],
      properties: {
        name: { type: "string" },
        definition: { type: "object" },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const notOwner = ownerCheck(callerAgentId);
      if (notOwner) return notOwner;

      const { name, definition: rawDef } = params as { name: string; definition: Partial<DynamicToolDefinition> };
      if (!name) return err("missing_name", "name is required");

      const existing = await readDefinition(name);
      if (!existing) return err("not_found", `tool '${name}' does not exist`);

      const merged: DynamicToolDefinition = {
        ...existing,
        ...rawDef,
        name: existing.name, // never change via update
        createdAt: existing.createdAt,
        createdBy: existing.createdBy,
        version: existing.version + 1,
      };
      const validation = validateDefinition(merged);
      if (!validation.valid) return err("invalid_definition", "definition failed validation", { issues: validation.issues });

      const badPrefix = sandboxPrefixCheck(merged);
      if (badPrefix) return badPrefix;

      await writeDefinition(merged);
      const hotRegistered = registerOne(api, merged);
      // Re-apply to sandboxed targets in-process so the updated tool (or a
      // changed availableToAgents) is dispatchable live -- no gateway restart.
      const reprovisioned = await reprovisionSandboxTargets(merged, api.logger);

      return ok({
        ok: true,
        name: merged.name,
        version: merged.version,
        hotRegistered,
        reprovisioned,
        message: hotRegistered
          ? `Tool '${merged.name}' updated to v${merged.version}${reprovisioned.length ? ` and made live for ${reprovisioned.join(", ")} (no restart)` : ""}.`
          : `Tool '${merged.name}' saved as v${merged.version}. Hot-register failed; gateway reload required.`,
      });
    },
  };
}

// ── tool_retire ──────────────────────────────────────────────────────

export function createToolRetireTool(callerAgentId: string) {
  return {
    name: "tool_retire",
    label: "Retire dynamic tool",
    description:
      "Soft-delete a dynamic tool. It stops appearing in agents' allow-lists but the definition stays on disk so audit logs still resolve. Retired tool names remain reserved (cannot be re-used).",
    parameters: {
      type: "object",
      required: ["name"],
      properties: { name: { type: "string" } },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const notOwner = ownerCheck(callerAgentId);
      if (notOwner) return notOwner;

      const { name } = params as { name: string };
      if (!name) return err("missing_name", "name is required");

      const existing = await readDefinition(name);
      if (!existing) return err("not_found", `tool '${name}' does not exist`);
      if (existing.retiredAt) return ok({ ok: true, name, alreadyRetired: true });

      await retireDefinition(name);
      unregisterOne(name);
      return ok({ ok: true, name, retired: true, message: `Tool '${name}' retired.` });
    },
  };
}

// ── tool_list ────────────────────────────────────────────────────────

export function createToolListTool() {
  return {
    name: "tool_list",
    label: "List dynamic tools",
    description:
      "Return the catalogue of dynamic tools currently registered, with their targeting, version, and creation metadata. Definitions are trimmed for readability; use tool_test for a full resolved-request preview.",
    parameters: {
      type: "object",
      properties: {
        includeRetired: { type: "boolean" },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { includeRetired = false } = params as { includeRetired?: boolean };
      const all = snapshotCatalogue();
      const rows = all
        .filter((d) => includeRetired || !d.retiredAt)
        .map((d) => ({
          name: d.name,
          label: d.label ?? d.name,
          description: d.description,
          version: d.version,
          createdAt: d.createdAt,
          createdBy: d.createdBy,
          availableToAgents: d.availableToAgents ?? [],
          availableToGroups: d.availableToGroups ?? [],
          referencedSecrets: referencedSecretNames(d),
          retiredAt: d.retiredAt ?? null,
          implKind: d.impl.kind,
        }));
      return ok({ tools: rows, count: rows.length });
    },
  };
}

// ── tool_test ────────────────────────────────────────────────────────

export function createToolTestTool(callerAgentId: string) {
  return {
    name: "tool_test",
    label: "Test dynamic tool (dry-run or live)",
    description:
      "Preview or execute a dynamic tool against sample input. Defaults to dry-run: returns the resolved URL/headers/body (secrets redacted as '<vault:name>') without hitting the upstream. Set live=true to actually call the upstream; the result is the same projection the sandboxed agent would see. Owner-only.",
    parameters: {
      type: "object",
      required: ["name", "input"],
      properties: {
        name: { type: "string" },
        input: { type: "object" },
        live: { type: "boolean" },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const notOwner = ownerCheck(callerAgentId);
      if (notOwner) return notOwner;

      const { name, input = {}, live = false } = params as {
        name: string;
        input?: Record<string, unknown>;
        live?: boolean;
      };
      if (!name) return err("missing_name", "name is required");

      const def = await readDefinition(name);
      if (!def) return err("not_found", `tool '${name}' does not exist`);

      if (!live) {
        const preview = previewResolvedRequest(def, input);
        return ok({ mode: "dry_run", preview });
      }

      const result = await executeDynamicTool({
        definition: def,
        input,
        agentId: callerAgentId,
      });
      return ok({ mode: "live", result });
    },
  };
}

// ── tool_secret_set / list / delete ──────────────────────────────────

export function createToolSecretSetTool(callerAgentId: string) {
  return {
    name: "tool_secret_set",
    label: "Register a secret for dynamic tools",
    description:
      "Store an API key / token under a named slot so dynamic tools can reference it as {{secret:<name>}}. Overwrites existing values. The value never appears in any response. Owner-only.",
    parameters: {
      type: "object",
      required: ["name", "value"],
      properties: {
        name: { type: "string", description: "Secret slot name (snake_case)." },
        value: { type: "string", description: "The secret value. Will not be logged or echoed back." },
        description: { type: "string" },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const notOwner = ownerCheck(callerAgentId);
      if (notOwner) return notOwner;

      const { name, value, description } = params as { name: string; value: string; description?: string };
      if (!name || !value) return err("missing_params", "name and value required");

      try {
        await setSecret({
          name,
          value,
          createdBy: callerAgentId,
          ...(description !== undefined && { description }),
        });
      } catch (e) {
        return err("set_failed", e instanceof Error ? e.message : String(e));
      }

      return ok({ ok: true, name, message: `Secret '${name}' registered.` });
    },
  };
}

export function createToolSecretListTool(callerAgentId: string) {
  return {
    name: "tool_secret_list",
    label: "List dynamic-tool secret names",
    description:
      "Return the list of secret slot names currently registered, with createdAt / lastUsedAt / description. Values are never returned. Owner-only.",
    parameters: { type: "object", properties: {} },
    async execute(_id: string, _params: Record<string, unknown>) {
      const notOwner = ownerCheck(callerAgentId);
      if (notOwner) return notOwner;
      return ok({ secrets: listSecretNames() });
    },
  };
}

export function createToolSecretDeleteTool(callerAgentId: string) {
  return {
    name: "tool_secret_delete",
    label: "Delete a dynamic-tool secret",
    description:
      "Remove a secret slot. Any dynamic tool referencing this secret will start failing with 'missing_secrets' until the slot is re-registered. Owner-only.",
    parameters: {
      type: "object",
      required: ["name"],
      properties: { name: { type: "string" } },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const notOwner = ownerCheck(callerAgentId);
      if (notOwner) return notOwner;

      const { name } = params as { name: string };
      if (!name) return err("missing_name", "name required");
      const removed = await deleteSecret(name);
      return ok({ ok: true, name, removed, message: removed ? `Secret '${name}' deleted.` : `Secret '${name}' was not registered.` });
    },
  };
}

// ── tool_reachable ───────────────────────────────────────────────────

export function createToolReachableTool(callerAgentId: string) {
  return {
    name: "tool_reachable",
    label: "Check tool reachability for a sandboxed agent",
    description:
      "Deterministically check whether a sandboxed agent can reach a tool right now -- composes the SAME boundary the gateway enforces (^sandbox_ + targeting + the agent's persisted allowlist, via the shared isToolReachableBySandboxAgent predicate). Use to VERIFY a dynamic tool actually landed for a jailed agent before declaring it done. Owner-only.",
    parameters: {
      type: "object",
      required: ["name", "agentId"],
      properties: {
        name: { type: "string", description: "Tool name to check (e.g. sandbox_create_ticket)." },
        agentId: { type: "string", description: "The sandboxed agent id to check against." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const notOwner = ownerCheck(callerAgentId);
      if (notOwner) return notOwner;

      const { name, agentId: targetAgentId } = params as { name: string; agentId: string };
      if (!name || !targetAgentId) return err("missing_params", "name and agentId are required");

      const cfg = loadComposedConfig();
      const reachable = isToolReachableBySandboxAgent(cfg, targetAgentId, name);
      const sandboxed = isAgentSandboxed(targetAgentId);
      const def = await readDefinition(name);

      const hints: string[] = [];
      if (sandboxed && !reachable) {
        if (!name.startsWith("sandbox_")) hints.push("name is not sandbox_-prefixed");
        if (def && !(def.availableToAgents ?? []).includes(targetAgentId) && (def.availableToGroups ?? []).length === 0) {
          hints.push("tool does not target this agent (availableToAgents / availableToGroups)");
        }
        if (!def) hints.push("no dynamic-tool definition by this name -- a built-in must be in the agent's persisted sandbox allowlist");
        hints.push("if just created: hotRegistered lands the schema, but the tool only enters the persisted allowlist when provisioning re-runs");
      }

      return ok({
        name,
        agentId: targetAgentId,
        sandboxed,
        reachable,
        ...(def
          ? {
              targeting: {
                availableToAgents: def.availableToAgents ?? [],
                availableToGroups: def.availableToGroups ?? [],
                retired: !!def.retiredAt,
              },
            }
          : {}),
        ...(hints.length ? { hints } : {}),
      });
    },
  };
}

// ── tool_sandbox_migrate ─────────────────────────────────────────────

export function createToolSandboxMigrateTool(callerAgentId: string, api: ApiHandle) {
  return {
    name: "tool_sandbox_migrate",
    label: "Migrate a jailed agent's custom tools to the sandbox_ prefix",
    description:
      "Rename a sandboxed agent's un-prefixed dynamic tools to the sandbox_ prefix so they stay reachable under the sandbox boundary. Each tool is copied to sandbox_<name> and the old name is retired (audit history preserved). Does NOT touch AGENTS.md cues or the provisioned allowlist -- re-run provisioning and update the agent's AGENTS.md afterward. Defaults to dryRun. Owner-only.",
    parameters: {
      type: "object",
      required: ["agentId"],
      properties: {
        agentId: { type: "string", description: "The sandboxed agent whose custom tools to migrate." },
        dryRun: { type: "boolean", description: "Report the plan without changing anything (default true)." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const notOwner = ownerCheck(callerAgentId);
      if (notOwner) return notOwner;

      const { agentId: targetAgentId, dryRun = true } = params as { agentId: string; dryRun?: boolean };
      if (!targetAgentId) return err("missing_name", "agentId is required");

      const targeted = snapshotCatalogue().filter(
        (d) =>
          !d.retiredAt &&
          !d.name.startsWith("sandbox_") &&
          ((d.availableToAgents ?? []).includes(targetAgentId) ||
            (d.availableToGroups ?? []).includes("support")),
      );

      if (dryRun) {
        return ok({
          dryRun: true,
          agentId: targetAgentId,
          count: targeted.length,
          plan: targeted.map((d) => ({ from: d.name, to: `sandbox_${d.name}` })),
        });
      }

      const migrated: Array<{ from: string; to: string }> = [];
      const skipped: Array<{ name: string; reason: string }> = [];
      for (const d of targeted) {
        const newName = `sandbox_${d.name}`;
        if (await readDefinition(newName)) {
          skipped.push({ name: d.name, reason: `${newName} already exists (name reserved)` });
          continue;
        }
        const newDef: DynamicToolDefinition = {
          ...d,
          name: newName,
          createdAt: new Date().toISOString(),
          createdBy: callerAgentId,
          version: 1,
        };
        await writeDefinition(newDef);
        registerOne(api, newDef);
        await retireDefinition(d.name);
        unregisterOne(d.name);
        migrated.push({ from: d.name, to: newName });
      }
      return ok({ dryRun: false, agentId: targetAgentId, migrated, skipped });
    },
  };
}
