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

import * as fs from "fs";
import { resolvePlayerOneConfigPath } from "../../../canon/paths.js";
import { composeAgentsIntoConfig } from "../../../config/mutate.js";
import type { PlayerOneConfig } from "../../../config/types.js";
import { isAgentJailed } from "../../policy/local-resource-principal.js";
import { RESERVED_SANDBOX_TOOL_NAMES } from "../../sandbox/jail-floor.js";
import { isToolReachableBySandboxAgent } from "../../sandbox/reachability.js";
import { normalizeToolName } from "../../tool-policy-shared.js";
import { operatorToolClaim } from "../policy/operator-tool-claims.js";
import { aliasTargetRejectionReason } from "./alias-targets.js";
import { executeDynamicTool, previewResolvedRequest } from "./executor.js";
import { registerOne, snapshotCatalogue, unregisterOne } from "./registrar.js";
import { reprovisionSandboxTargets } from "./reprovision.js";
import type { DynamicToolDefinition } from "./schema.js";
import { referencedSecretNames, validateDefinition } from "./schema.js";
import { deleteSecret, hasSecret, listSecretNames, setSecretFromVaultRef } from "./secret-store.js";
import { readDefinition, retireDefinition, writeDefinition } from "./storage.js";

const OWNER_AGENT = "main";

function ok(payload: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function err(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message, ...extra }) }] };
}

/**
 * The tools that change what the dynamic catalogue holds or grants (author,
 * update, retire, verify, migrate, and the secrets an HTTP tool spends) are
 * owner-only as well as main-only: the jail's ceiling is the floor plus what
 * the catalogue grants a jailed agent, so a turn somebody other than the
 * operator drives on one of main's channels must not be able to widen it
 * (review of the jail floor trim follow-ups, 2026-10-20, should-fix 2). The
 * read-only ones (`tool_list`, `tool_secret_list`, `tool_reachable`) are not.
 */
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
  if (def.name.startsWith("sandbox_")) {
    return null;
  }
  const jailedAgent = (def.availableToAgents ?? []).find((id) => {
    try {
      return isAgentJailed(id);
    } catch {
      return false;
    }
  });
  const jailedGroup = (def.availableToGroups ?? []).find((g) => SANDBOX_GROUPS.has(g));
  const target = jailedAgent ?? jailedGroup;
  if (!target) {
    return null;
  }
  return err(
    "sandbox_prefix_required",
    `tool '${def.name}' targets a sandboxed agent/group ('${target}') but is not sandbox_-prefixed. ` +
      `Jailed agents can only see tools named sandbox_*. Rename it to 'sandbox_${def.name}'.`,
  );
}

/**
 * Author-time guard for alias impls: the target must be alias-allowlisted.
 * The executor re-checks fail-closed at call time (definitions load from
 * disk), same dual-enforcement pattern as the fixed-origin check.
 */
function aliasTargetCheck(def: DynamicToolDefinition) {
  if (def.impl.kind !== "alias") {
    return null;
  }
  const reason = aliasTargetRejectionReason(def.impl.target);
  if (!reason) {
    return null;
  }
  return err("unaliasable_target", `alias target rejected: ${reason}`);
}

/**
 * Load + compose the config file into the shape the sandbox predicate reads.
 *
 * Returns `undefined` on any read or parse failure, exactly as before: the
 * predicate treats an absent config as "not jailed", so a `tool_reachable`
 * call on an unreadable config reports reachable rather than throwing. The
 * return type is named now only because the runtime's predicate is typed,
 * where the plugin-sdk declaration took `unknown`.
 */
function loadComposedConfig(): PlayerOneConfig | undefined {
  try {
    return composeAgentsIntoConfig(
      JSON.parse(fs.readFileSync(resolvePlayerOneConfigPath(), "utf-8")) as PlayerOneConfig,
    );
  } catch {
    return undefined;
  }
}

// ── tool_create ──────────────────────────────────────────────────────

type ApiHandle = {
  registerTool: (factory: (ctx: unknown) => unknown) => void;
  logger: { info: (m: string) => void; warn: (m: string) => void };
};

export function createToolCreateTool(callerAgentId: string, api: ApiHandle) {
  return {
    name: "tool_create",
    ownerOnly: true,
    label: "Create dynamic tool",
    description:
      "Author a new dynamic tool that sandboxed agents can call. Two kinds: impl.kind 'alias' wraps an existing allowlisted platform tool with pinned args + an input map (no HTTP, no secret); impl.kind 'http' calls an external API via a fixed URL template with {{secret:name}} refs. Both take a strict input schema and response-field whitelist. The tool registers as verification:pending -- invisible to targets until tool_test passes. Owner-only. Follow the `tool-author` skill (and its kind child) before calling.",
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
      if (notOwner) {
        return notOwner;
      }

      const raw = params.definition;
      if (!raw || typeof raw !== "object") {
        return err("bad_input", "definition must be an object");
      }

      const candidate = raw as Partial<DynamicToolDefinition>;
      const validation = validateDefinition({
        ...candidate,
        createdAt: candidate.createdAt ?? new Date().toISOString(),
        createdBy: candidate.createdBy ?? callerAgentId,
        version: candidate.version ?? 1,
      });
      if (!validation.valid) {
        return err("invalid_definition", "definition failed validation", { issues: validation.issues });
      }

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
        // Mandatory-test gate: jailed callers are refused while pending.
        // A successful tool_test promotes to verified (see createToolTestTool).
        verification: { status: "pending" },
      };

      // A built-in's name under the jail's prefix (the owner's
      // `sandbox_agent_edit`, the floor's `sandbox_search`) is never a custom
      // tool's: the jail's ceiling would not grant it anyway, and a second
      // definition under it would only confuse which one a call reaches.
      if (RESERVED_SANDBOX_TOOL_NAMES.has(def.name)) {
        return err("name_reserved", `'${def.name}' is a built-in tool's name; create the tool under another name`);
      }
      // An operator package's tool holds this name (plugins/operator-extensions).
      // A dynamic tool is a core tool, and a core tool under a claimed name
      // withdraws the operator's grant from every live session.
      const operatorClaim = operatorToolClaim(normalizeToolName(def.name));
      if (operatorClaim) {
        return err(
          "name_reserved",
          `'${def.name}' is operator package ${operatorClaim.packageId}'s tool; create the tool under another name`,
        );
      }
      const badPrefix = sandboxPrefixCheck(def);
      if (badPrefix) {
        return badPrefix;
      }
      const badAlias = aliasTargetCheck(def);
      if (badAlias) {
        return badAlias;
      }

      // Refuse to overwrite an existing tool via create (use tool_update instead).
      // Retired names stay reserved so audit history keeps resolving to a single
      // definition -- create under a new name to bring a capability back.
      const existing = await readDefinition(def.name);
      if (existing) {
        return existing.retiredAt
          ? err(
              "name_reserved",
              `tool '${def.name}' is retired; its name stays reserved so audit history resolves -- create it under a new name`,
            )
          : err(
              "already_exists",
              `tool '${def.name}' already exists; use tool_update, or retire it and create under a new name`,
            );
      }

      // Surface secret-registration warnings up front so main knows what still needs to be registered.
      const needed = referencedSecretNames(def);
      const present = new Set(
        (await Promise.all(needed.map(async (name) => ({ name, present: await hasSecret(name) }))))
          .filter((entry) => entry.present)
          .map((entry) => entry.name),
      );
      const missing = needed.filter((name) => !present.has(name));

      await writeDefinition(def);
      const hotRegistered = registerOne(api, def);
      // NOT reprovisioned here: a pending tool is excluded from the targeting
      // queries (catalogue.isGrantable), so it reaches no allowlist and no
      // prompt until tool_test passes -- verification is the go-live moment
      // (reprovisionSandboxTargets runs there, no restart needed).

      return ok({
        ok: true,
        name: def.name,
        version: def.version,
        hotRegistered,
        missing_secrets: missing,
        verified: false,
        message: hotRegistered
          ? `Tool '${def.name}' registered but NOT LIVE: it stays invisible and unusable to its target agents until a tool_test passes (mandatory). ` +
            (missing.length ? "First register the missing secrets. " : "") +
            `You MUST now (1) dry-run: tool_test { name: '${def.name}', input: <representative sample>, live: false } and check the resolved URL/headers/body, ` +
            `then (2) live-test: tool_test { ..., live: true } and check the projected response fields are what the agent needs. ` +
            `Fix any shape/parameter mismatch via tool_update and re-test. A passing test makes it live for its targets automatically.`
          : `Tool '${def.name}' saved. Hot-register failed; a gateway reload will register it on next boot. It is NOT VERIFIED -- run tool_test after the reload.`,
      });
    },
  };
}

// ── tool_update ──────────────────────────────────────────────────────

export function createToolUpdateTool(callerAgentId: string, api: ApiHandle) {
  return {
    name: "tool_update",
    ownerOnly: true,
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
      if (notOwner) {
        return notOwner;
      }

      const { name, definition: rawDef } = params as { name: string; definition: Partial<DynamicToolDefinition> };
      if (!name) {
        return err("missing_name", "name is required");
      }

      const existing = await readDefinition(name);
      if (!existing) {
        return err("not_found", `tool '${name}' does not exist`);
      }

      const merged: DynamicToolDefinition = {
        ...existing,
        ...rawDef,
        name: existing.name, // never change via update
        createdAt: existing.createdAt,
        createdBy: existing.createdBy,
        version: existing.version + 1,
        // An update may change shapes/parameters -- verification resets and
        // the tool MUST be re-tested before jailed agents can run it again.
        verification: { status: "pending" },
      };
      const validation = validateDefinition(merged);
      if (!validation.valid) {
        return err("invalid_definition", "definition failed validation", { issues: validation.issues });
      }

      const badPrefix = sandboxPrefixCheck(merged);
      if (badPrefix) {
        return badPrefix;
      }
      const badAlias = aliasTargetCheck(merged);
      if (badAlias) {
        return badAlias;
      }

      await writeDefinition(merged);
      const hotRegistered = registerOne(api, merged);
      // Reprovision PRUNES here: verification reset to pending, so the
      // targeting queries exclude the tool and the recomputed allowlists
      // withdraw it from its target agents until tool_test passes again.
      const reprovisioned = await reprovisionSandboxTargets(merged, api.logger);

      return ok({
        ok: true,
        name: merged.name,
        version: merged.version,
        hotRegistered,
        reprovisioned,
        verified: false,
        message: hotRegistered
          ? `Tool '${merged.name}' updated to v${merged.version}. Verification RESET: it is withdrawn from its target agents ` +
            `until you re-run tool_test (dry-run, then live) against the new definition and it passes -- then it goes live again automatically.`
          : `Tool '${merged.name}' saved as v${merged.version}. Hot-register failed; gateway reload required. Verification reset -- re-run tool_test after the reload.`,
      });
    },
  };
}

// ── tool_retire ──────────────────────────────────────────────────────

export function createToolRetireTool(callerAgentId: string) {
  return {
    name: "tool_retire",
    ownerOnly: true,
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
      if (notOwner) {
        return notOwner;
      }

      const { name } = params as { name: string };
      if (!name) {
        return err("missing_name", "name is required");
      }

      const existing = await readDefinition(name);
      if (!existing) {
        return err("not_found", `tool '${name}' does not exist`);
      }
      if (existing.retiredAt) {
        return ok({ ok: true, name, alreadyRetired: true });
      }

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
          // "pending" = jailed agents refuse it until tool_test passes;
          // null = legacy definition predating mandatory verification.
          verification: d.verification ?? null,
        }));
      return ok({ tools: rows, count: rows.length });
    },
  };
}

// ── tool_test ────────────────────────────────────────────────────────

export function createToolTestTool(callerAgentId: string, api: ApiHandle) {
  return {
    name: "tool_test",
    ownerOnly: true,
    label: "Test dynamic tool (dry-run or live)",
    description:
      "Preview or execute a dynamic tool against sample input. Defaults to dry-run: returns the resolved URL/headers/body (secrets redacted as '<vault:name>') without hitting the upstream. Set live=true to actually call the upstream; the result is the same projection the sandboxed agent would see. A SUCCESSFUL live test marks the tool verified -- jailed agents refuse to run a tool until this has happened, so testing after tool_create / tool_update is MANDATORY, not optional. For upstreams where a live call has side effects (bookings, payments), test with safe input if at all possible; only if none exists, pass accept_dry_run=true to verify from the dry-run preview alone. Owner-only.",
    parameters: {
      type: "object",
      required: ["name", "input"],
      properties: {
        name: { type: "string" },
        input: { type: "object" },
        live: { type: "boolean" },
        accept_dry_run: {
          type: "boolean",
          description:
            "With live=false: mark the tool verified from the dry-run alone. ONLY for side-effectful upstreams where no safe live input exists -- you take responsibility for the response shape being right.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const notOwner = ownerCheck(callerAgentId);
      if (notOwner) {
        return notOwner;
      }

      const {
        name,
        input = {},
        live = false,
        accept_dry_run = false,
      } = params as {
        name: string;
        input?: Record<string, unknown>;
        live?: boolean;
        accept_dry_run?: boolean;
      };
      if (!name) {
        return err("missing_name", "name is required");
      }

      const def = await readDefinition(name);
      if (!def) {
        return err("not_found", `tool '${name}' does not exist`);
      }

      // Promote to verified, refresh the registered closure + catalogue (the
      // registered factory captured the pre-stamp definition), then make it
      // LIVE for sandboxed targets: verification is the go-live moment -- the
      // targeting queries exclude pending tools, so this reprovision is what
      // first grants the tool to its target agents (no restart needed).
      const markVerified = async (mode: "live" | "dry_run") => {
        const stamped: DynamicToolDefinition = {
          ...def,
          verification: { status: "verified", testedAt: new Date().toISOString(), mode, by: callerAgentId },
        };
        await writeDefinition(stamped);
        registerOne(api, stamped);
        return reprovisionSandboxTargets(stamped, api.logger);
      };

      if (!live) {
        const preview = await previewResolvedRequest(def, input);
        if (accept_dry_run) {
          const reprovisioned = await markVerified("dry_run");
          return ok({
            mode: "dry_run",
            preview,
            verified: true,
            reprovisioned,
            message: `Tool '${name}' marked verified from the dry-run preview and made live${reprovisioned.length ? ` for ${reprovisioned.join(", ")}` : ""}. You accepted responsibility for the response shape -- if the upstream's real response differs from the declared projection, the jailed agent gets empty fields.`,
          });
        }
        return ok({
          mode: "dry_run",
          preview,
          verified: def.verification?.status !== "pending",
          message:
            def.impl.kind === "alias"
              ? "Dry-run only -- check resolved_args is exactly the target call you meant (pinned wins, unmapped input is dropped) and target_allowlisted is true, then run live=true to verify end-to-end (jailed agents refuse unverified tools)."
              : "Dry-run only -- inspect the resolved URL/headers/body, then run live=true to verify the tool end-to-end (jailed agents refuse unverified tools).",
        });
      }

      const result = await executeDynamicTool({
        definition: def,
        input,
        agentId: callerAgentId,
      });
      if (result.ok) {
        const reprovisioned = await markVerified("live");
        return ok({
          mode: "live",
          result,
          verified: true,
          reprovisioned,
          message: `Tool '${name}' VERIFIED -- live call succeeded and it is now LIVE${reprovisioned.length ? ` for ${reprovisioned.join(", ")}` : " for its target agents"} (no restart). Check the projected fields above actually contain what the agent needs; if not, fix via tool_update (which resets verification + withdraws the tool) and re-test.`,
        });
      }
      return ok({
        mode: "live",
        result,
        verified: false,
        message: `Live test FAILED -- the tool stays unverified and jailed agents will refuse it. Fix the definition via tool_update (check URL template, parameter names, input_schema, response.fields against the upstream) and re-run tool_test.`,
      });
    },
  };
}

// ── tool_secret_set / list / delete ──────────────────────────────────

export function createToolSecretSetTool(callerAgentId: string, projectId?: string) {
  return {
    name: "tool_secret_set",
    ownerOnly: true,
    label: "Register a secret for dynamic tools",
    description:
      "Attach an existing Player One Vault item to a named dynamic-tool slot so definitions can reference {{secret:<name>}}. Collect the value with a persistent secret field in a form card (ui_show), then pass only its native vault ref. Raw values are rejected. Replaces the previous slot link without copying secret material. Owner-only.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["name", "ref"],
      properties: {
        name: { type: "string", description: "Secret slot name (snake_case)." },
        ref: {
          type: "object",
          additionalProperties: false,
          required: ["source", "provider", "id"],
          properties: {
            source: { type: "string", enum: ["vault"] },
            provider: { type: "string", enum: ["player-one"] },
            id: { type: "string", description: "Opaque vault item ID from the form card's secret answer." },
          },
        },
        description: { type: "string" },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const notOwner = ownerCheck(callerAgentId);
      if (notOwner) {
        return notOwner;
      }

      if ("value" in params) {
        return err(
          "raw_secret_rejected",
          "Raw secret values are not accepted. Collect the value with a secret field in a form card and pass its native vault ref.",
        );
      }
      const { name, ref, description } = params as {
        name: string;
        ref: unknown;
        description?: string;
      };
      if (!name || !ref) {
        return err("missing_params", "name and ref required");
      }

      try {
        await setSecretFromVaultRef({
          name,
          ref,
          createdBy: callerAgentId,
          projectId,
          ...(description !== undefined && { description }),
        });
      } catch (e) {
        return err("set_failed", e instanceof Error ? e.message : String(e));
      }

      return ok({ ok: true, name, message: `Vault item attached to secret slot '${name}'.` });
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
      if (notOwner) {
        return notOwner;
      }
      return ok({ secrets: await listSecretNames() });
    },
  };
}

export function createToolSecretDeleteTool(callerAgentId: string) {
  return {
    name: "tool_secret_delete",
    ownerOnly: true,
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
      if (notOwner) {
        return notOwner;
      }

      const { name } = params as { name: string };
      if (!name) {
        return err("missing_name", "name required");
      }
      const removed = await deleteSecret(name);
      return ok({
        ok: true,
        name,
        removed,
        message: removed ? `Secret '${name}' deleted.` : `Secret '${name}' was not registered.`,
      });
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
      if (notOwner) {
        return notOwner;
      }

      const { name, agentId: targetAgentId } = params as { name: string; agentId: string };
      if (!name || !targetAgentId) {
        return err("missing_params", "name and agentId are required");
      }

      const cfg = loadComposedConfig();
      const reachable = isToolReachableBySandboxAgent(cfg, targetAgentId, name);
      const sandboxed = isAgentJailed(targetAgentId);
      const def = await readDefinition(name);

      const hints: string[] = [];
      if (sandboxed && !reachable) {
        if (!name.startsWith("sandbox_")) {
          hints.push("name is not sandbox_-prefixed");
        }
        if (
          def &&
          !(def.availableToAgents ?? []).includes(targetAgentId) &&
          (def.availableToGroups ?? []).length === 0
        ) {
          hints.push("tool does not target this agent (availableToAgents / availableToGroups)");
        }
        if (!def) {
          hints.push(
            "no dynamic-tool definition by this name -- a built-in must be in the agent's persisted sandbox allowlist",
          );
        }
        hints.push(
          "if just created: hotRegistered lands the schema, but the tool only enters the persisted allowlist when provisioning re-runs",
        );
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
    ownerOnly: true,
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
      if (notOwner) {
        return notOwner;
      }

      const { agentId: targetAgentId, dryRun = true } = params as { agentId: string; dryRun?: boolean };
      if (!targetAgentId) {
        return err("missing_name", "agentId is required");
      }

      const targeted = snapshotCatalogue().filter(
        (d) =>
          !d.retiredAt &&
          !d.name.startsWith("sandbox_") &&
          ((d.availableToAgents ?? []).includes(targetAgentId) || (d.availableToGroups ?? []).includes("support")),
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
        if (RESERVED_SANDBOX_TOOL_NAMES.has(newName)) {
          skipped.push({ name: d.name, reason: `${newName} is a built-in tool's name` });
          continue;
        }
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
