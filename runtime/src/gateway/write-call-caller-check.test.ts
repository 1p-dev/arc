/**
 * Exhaustive caller-check audit across every registered `WRITE_SCOPE` gateway method.
 *
 * Unlike a hand-maintained list of methods, this test discovers every registered
 * `WRITE_SCOPE` RPC across static `coreGatewayHandlers` and
 * `installPlayerOneRegistrations`, cross-checked against `listGatewayMethods()`
 * and `listClassifiedGatewayMethods()`. Every non-exempt write call must refuse
 * both a paired write-only device and a non-owner-minted app with an explicit
 * caller-check refusal (never a generic parameter error, not-found error, or
 * thrown exception). Any write call that intentionally skips that refusal must
 * be listed in `WRITE_CALLER_CHECK_EXCEPTIONS` with a reason.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const workspaceGetMock = vi.hoisted(() => vi.fn());

vi.mock("../infra/boot-profiler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/boot-profiler.js")>()),
  setBootLogger: () => {},
  bootTimeSync: (_label: string, fn: () => unknown) => fn(),
  bootTime: () => new Promise(() => {}),
  bootRun: () => new Promise(() => {}),
}));

vi.mock("../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaces/manager.js")>()),
  workspaceGet: workspaceGetMock,
}));

vi.mock("../flowdown/runtime/local-bridge.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../flowdown/runtime/local-bridge.js")>()),
  startFlowRuntimeLocalBridge: vi.fn(() => Promise.resolve()),
}));

vi.mock("../flowdown/ingress/channel-provider-reconciler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../flowdown/ingress/channel-provider-reconciler.js")>()),
  startChannelProviderReconciler: vi.fn(),
}));

vi.mock("./player-one-registrations/flowCronScheduler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./player-one-registrations/flowCronScheduler.js")>()),
  startFlowCronScheduler: vi.fn(),
}));

vi.mock("./player-one-registrations/runtime/dispatcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./player-one-registrations/runtime/dispatcher.js")>()),
  startDispatcher: vi.fn(),
}));

vi.mock("./player-one-registrations/credential-degradation-watcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./player-one-registrations/credential-degradation-watcher.js")>()),
  startCredentialDegradationWatcher: vi.fn(),
}));

vi.mock("../jobs/resource/pressure-watcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../jobs/resource/pressure-watcher.js")>()),
  startResourcePressureWatcher: vi.fn(),
}));

import {
  clearCoreHttpRoutesForTest,
  clearCoreServicesForTest,
  clearCoreToolFactoriesForTest,
  resetCoreRegistrationsForTests,
} from "../plugins/core-registrations.js";
import { createBootJobs } from "./boot-jobs.js";
import { isWriteMethod, listClassifiedGatewayMethods, READ_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import { ErrorCodes, errorShape } from "./protocol/index.js";
import { isOperatorCaller, isOwnerOperatorCaller } from "./server-methods/agent-config-writer.js";
import type { GatewayClient, GatewayRequestContext, GatewayRequestHandlers } from "./server-methods/types.js";

type WriteExceptionKind = "disabled" | "read-only" | "scoped-caller";

type WriteCallerCheckException = {
  kind: WriteExceptionKind;
  reason: string;
};

type ProbeCaller = {
  label: string;
  client: GatewayClient;
};

type InvokeOutcome =
  | {
      responded: true;
      ok: boolean;
      payload?: unknown;
      error?: unknown;
    }
  | {
      responded: false;
      threw?: string;
    };

const WRITE_ONLY_DEVICE = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE],
    device: { id: "dev-write-only" },
    client: { id: "player-one-control-ui", mode: "ui", version: "1.0.0", platform: "web" },
  },
} as unknown as GatewayClient;

const NON_OWNER_MINTED_APP = {
  connect: {
    minProtocol: 3,
    maxProtocol: 3,
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE],
    client: { id: "player-one-app", mode: "app", version: "1.0.0", platform: "web" },
  },
  internal: {
    app: {
      source: "arc" as const,
      name: "arc-live",
      title: "Live arc",
      mintedByOwner: false,
      credential: `appcred_${"b".repeat(32)}`, // secret-scan-ok -- synthetic fixture
    },
  },
} as unknown as GatewayClient;

const NON_OWNER_CALLERS: readonly ProbeCaller[] = [
  { label: "write-only-device", client: WRITE_ONLY_DEVICE },
  { label: "non-owner-minted-app", client: NON_OWNER_MINTED_APP },
];

const CALLER_CHECK_REFUSAL_CODES = new Set([
  "owner_only",
  "operator_only",
  "not_operator",
  "site_scope_needs_operator",
  "human_confirmation_required",
]);

const CALLER_CHECK_REFUSAL_MESSAGE_RE =
  /\bonly (?:an? |the )?(?:owner|operator)\b|\brequires? (?:an owner connection|a valid runtime capabilityGrant)\b|\bowner-only\b|\binstruction_edit_needs_operator\b/i;

/**
 * Every registered `WRITE_SCOPE` gateway method that is NOT expected to refuse
 * `WRITE_ONLY_DEVICE` and `NON_OWNER_MINTED_APP` with a caller-check refusal.
 * Every entry requires a `kind` and a non-empty `reason`.
 */
const WRITE_CALLER_CHECK_EXCEPTIONS: Readonly<Record<string, WriteCallerCheckException>> = {
  // --- disabled: retired or direct-call-disabled stubs (unconditionally refuse every caller) ---
  "flow.build": {
    kind: "disabled",
    reason: "Disabled over direct gateway RPC; builds run only through the flow compiler job tool.",
  },
  "flowdown.respondToWait": {
    kind: "disabled",
    reason: "Retired Flowdown v1 stub that unconditionally refuses every caller.",
  },
  "flowdown.startRun": {
    kind: "disabled",
    reason: "Retired Flowdown v1 stub that unconditionally refuses every caller.",
  },

  // --- read-only: non-mutating reads kept under WRITE_SCOPE by migration ratchet or workspace/provider read policy ---
  "agent-tags.bulk": {
    kind: "read-only",
    reason: "Read-only bulk lookup of agent tags; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "agent-tags.get": {
    kind: "read-only",
    reason: "Read-only single-agent tag lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "agent-tags.list": {
    kind: "read-only",
    reason: "Read-only tag list; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "agent-usage.get": {
    kind: "read-only",
    reason: "Read-only agent usage readout; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "agent.sandbox.list": {
    kind: "read-only",
    reason: "Read-only sandboxed-agent list; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "agent.tasks": {
    kind: "read-only",
    reason: "Read-only per-agent job task list; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "agent.templates.get": {
    kind: "read-only",
    reason: "Read-only agent template detail; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "agent.templates.list": {
    kind: "read-only",
    reason: "Read-only agent template list; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "agent.tools.catalogue": {
    kind: "read-only",
    reason: "Read-only tool group and profile catalog; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "agent.tools.get": {
    kind: "read-only",
    reason: "Read-only per-agent tool configuration lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "agent.tools.staleName.preview": {
    kind: "read-only",
    reason: "Read-only preview of stale tool names across agent policies; kept in WRITE_SCOPE with sibling tool RPCs.",
  },
  "agents.profiles": {
    kind: "read-only",
    reason: "Read-only agent profile list; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "apps.get": {
    kind: "read-only",
    reason: "Read-only app descriptor lookup; kept in WRITE_SCOPE because app manifests live in project workspaces.",
  },
  "apps.list": {
    kind: "read-only",
    reason: "Read-only app list; kept in WRITE_SCOPE because apps are discovered from project workspaces.",
  },
  "apps.pages.list": {
    kind: "read-only",
    reason: "Read-only sidebar page list; kept in WRITE_SCOPE because page titles are workspace content.",
  },
  "apps.placements": {
    kind: "read-only",
    reason: "Read-only app placements list; kept in WRITE_SCOPE alongside apps.list.",
  },
  "apps.rail.get": {
    kind: "read-only",
    reason: "Read-only app rail order lookup; kept in WRITE_SCOPE alongside apps.pages.list.",
  },
  "apps.session.context": {
    kind: "read-only",
    reason: "Read-only no-op returning the calling app connection's current projectId (null for non-app callers).",
  },
  "backup.export.candidates": {
    kind: "read-only",
    reason: "Read-only paged candidate listing for backup pickers; kept in WRITE_SCOPE by the scope ratchet.",
  },
  "backup.export.estimate": {
    kind: "read-only",
    reason: "Read-only backup sizing; requests with includeSecrets: true enforce ADMIN_SCOPE inside the handler.",
  },
  "contacts.findByAddress": {
    kind: "read-only",
    reason: "Read-only contact lookup by address; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "contacts.findProviderForAddress": {
    kind: "read-only",
    reason:
      "Read-only provider lookup for a contact address; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "contacts.get": {
    kind: "read-only",
    reason: "Read-only single-contact lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "contacts.list": {
    kind: "read-only",
    reason: "Read-only contacts listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "contacts.lists.get": {
    kind: "read-only",
    reason: "Read-only contact list lookup by id; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "contacts.lists.getByName": {
    kind: "read-only",
    reason: "Read-only contact list lookup by name; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "contacts.lists.list": {
    kind: "read-only",
    reason: "Read-only contact lists enumeration; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "contacts.modes.get": {
    kind: "read-only",
    reason: "Read-only contact notification mode lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "contacts.modes.list": {
    kind: "read-only",
    reason: "Read-only contact notification mode list; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "contacts.operator.get": {
    kind: "read-only",
    reason: "Read-only operator contact profile lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.builds.get": {
    kind: "read-only",
    reason: "Read-only flow build inspection; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.builds.list": {
    kind: "read-only",
    reason: "Read-only flow build listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.conversation-locks.list": {
    kind: "read-only",
    reason:
      "Read-only active flow conversation locks listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.events.list": {
    kind: "read-only",
    reason: "Read-only flow event listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.providerState.get": {
    kind: "read-only",
    reason: "Read-only flow provider state lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.providers.approval": {
    kind: "read-only",
    reason: "Read-only flow provider approval summary; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.providers.events": {
    kind: "read-only",
    reason: "Read-only flow provider event listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.providers.get": {
    kind: "read-only",
    reason: "Read-only flow provider lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.providers.list": {
    kind: "read-only",
    reason: "Read-only flow provider listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.providers.runs": {
    kind: "read-only",
    reason: "Read-only flow provider runs listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.runs.events": {
    kind: "read-only",
    reason: "Read-only flow run event stream lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.runs.get": {
    kind: "read-only",
    reason: "Read-only flow run detail lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.runs.list": {
    kind: "read-only",
    reason: "Read-only flow run listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.runtime.capabilities": {
    kind: "read-only",
    reason: "Read-only runtime feature capability snapshot; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flow.runtime.doctor": {
    kind: "read-only",
    reason: "Read-only flow runtime diagnostics summary; listed in FLOW_RUNTIME_PUBLIC_READ_METHODS.",
  },
  "flow.runtime.tools.describe": {
    kind: "read-only",
    reason: "Read-only flow runtime tool schema descriptor; listed in FLOW_RUNTIME_PUBLIC_READ_METHODS.",
  },
  "flow.runtime.tools.list": {
    kind: "read-only",
    reason: "Read-only flow runtime tool catalog; listed in FLOW_RUNTIME_PUBLIC_READ_METHODS.",
  },
  "flowdown.checkCapabilities": {
    kind: "read-only",
    reason: "Read-only Flowdown capability check; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flowdown.getRun": {
    kind: "read-only",
    reason: "Read-only Flowdown run lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flowdown.getRunEvents": {
    kind: "read-only",
    reason: "Read-only Flowdown run event lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flowdown.getRunTree": {
    kind: "read-only",
    reason: "Read-only Flowdown run tree lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flowdown.lint": {
    kind: "read-only",
    reason: "Read-only Flowdown source linter; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flowdown.listFlows": {
    kind: "read-only",
    reason: "Read-only Flowdown flow listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flowdown.listRuns": {
    kind: "read-only",
    reason: "Read-only Flowdown runs listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flowdown.resolveFlow": {
    kind: "read-only",
    reason: "Read-only Flowdown flow path resolution; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "flowdown.triggers.list": {
    kind: "read-only",
    reason: "Read-only flow trigger subscriptions listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "fold.memories": {
    kind: "read-only",
    reason: "Read-only Fold memories listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "fold.project": {
    kind: "read-only",
    reason: "Read-only Fold project detail; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "fold.projects": {
    kind: "read-only",
    reason: "Read-only Fold projects listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "fold.runtime.health": {
    kind: "read-only",
    reason: "Read-only Fold runtime health check; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "fold.runtime.list": {
    kind: "read-only",
    reason: "Read-only Fold runtimes listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "fold.runtime.usage": {
    kind: "read-only",
    reason: "Read-only Fold runtime usage readout; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "fold.search": {
    kind: "read-only",
    reason: "Read-only Fold semantic search; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "fold.stats": {
    kind: "read-only",
    reason: "Read-only Fold index statistics; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "fold.status": {
    kind: "read-only",
    reason: "Read-only Fold status readout; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "health.ready": {
    kind: "read-only",
    reason: "Read-only readiness probe; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "job.activities": {
    kind: "read-only",
    reason: "Read-only job activity log; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "job.get": {
    kind: "read-only",
    reason: "Read-only job detail lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "job.list": {
    kind: "read-only",
    reason: "Read-only job listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "job.messages": {
    kind: "read-only",
    reason: "Read-only job mailbox messages lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "job.ping": {
    kind: "read-only",
    reason: "Read-only orchestration liveness ping; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "job.runs": {
    kind: "read-only",
    reason: "Read-only job runs listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "job.sessions": {
    kind: "read-only",
    reason: "Read-only job task sessions listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "job.stats": {
    kind: "read-only",
    reason: "Read-only active job run count; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "job.taskDetail": {
    kind: "read-only",
    reason: "Read-only job task detail lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "job.tasks": {
    kind: "read-only",
    reason: "Read-only job tasks listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "job.usage": {
    kind: "read-only",
    reason: "Read-only job usage analytics; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "job.workspace.download": {
    kind: "read-only",
    reason: "Read-only job workspace file download; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "job.workspace.list": {
    kind: "read-only",
    reason: "Read-only job workspace directory listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "job.workspace.search": {
    kind: "read-only",
    reason: "Read-only job workspace file search; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "memory_accounts.copy_plan": {
    kind: "read-only",
    reason: "Read-only memory copy plan preview; actual copy execution is guarded by memory_accounts.copy_start.",
  },
  "memory_spaces.list": {
    kind: "read-only",
    reason:
      "Read-only memory spaces listing for MCP and UI; placed in WRITE_SCOPE because stale descriptions refresh via provider accounts.",
  },
  "memory_systems.context_search": {
    kind: "read-only",
    reason: "Read-only context search across memory spaces; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "memory_systems.fold_status": {
    kind: "read-only",
    reason: "Read-only memory system Fold status; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "memory_systems.fold_usage": {
    kind: "read-only",
    reason: "Read-only memory system Fold usage; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "memory_systems.get": {
    kind: "read-only",
    reason: "Read-only memory system detail lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "memory_systems.list": {
    kind: "read-only",
    reason: "Read-only memory systems listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "memory_systems.read_file": {
    kind: "read-only",
    reason:
      "Read-only memory space file read for MCP and UI; placed in WRITE_SCOPE because connected spaces read via provider accounts.",
  },
  "memory_systems.settings_get": {
    kind: "read-only",
    reason: "Read-only memory system settings lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "memory_systems.trash_list": {
    kind: "read-only",
    reason: "Read-only trashed memory systems listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "observe.enabled": {
    kind: "read-only",
    reason: "Read-only observation feature flag check; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "observe.session.get": {
    kind: "read-only",
    reason: "Read-only observed session detail; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "observe.sessions.list": {
    kind: "read-only",
    reason: "Read-only observed sessions listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "onboard.oauth.status": {
    kind: "read-only",
    reason: "Read-only OAuth device sign-in status lookup scoped by caller starter key in onboard-device-sign-in.ts.",
  },
  "onboarding.status": {
    kind: "read-only",
    reason: "Read-only onboarding completion status; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "orchestration.events.cursor": {
    kind: "read-only",
    reason: "Read-only domain event sequence cursor; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "orchestration.events.since": {
    kind: "read-only",
    reason: "Read-only domain event tail lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "platform.versions": {
    kind: "read-only",
    reason: "Read-only component versions cache readout; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "project.avatar.icons.search": {
    kind: "read-only",
    reason: "Read-only icon catalog search; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "project.skills.list": {
    kind: "read-only",
    reason: "Read-only project skills listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "prompt-config.defaults": {
    kind: "read-only",
    reason:
      "Read-only default prompt configuration template; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "prompt-config.preview": {
    kind: "read-only",
    reason: "Read-only prompt configuration preview; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "prompt-config.skill-defaults": {
    kind: "read-only",
    reason: "Read-only default skill configuration lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "search.index.status": {
    kind: "read-only",
    reason: "Read-only search indexer status; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "search.query": {
    kind: "read-only",
    reason: "Read-only full-text search query; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "session.participants.get": {
    kind: "read-only",
    reason: "Read-only shared chat participants lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "session_index.context_usage": {
    kind: "read-only",
    reason: "Read-only session context usage snapshot; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "session_index.counts": {
    kind: "read-only",
    reason: "Read-only session message counts lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "session_index.get": {
    kind: "read-only",
    reason: "Read-only session index row lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "session_index.list": {
    kind: "read-only",
    reason: "Read-only session index listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "session_index.search": {
    kind: "read-only",
    reason: "Read-only session index search; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "session_index.stats": {
    kind: "read-only",
    reason: "Read-only session index statistics; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "session_index.usage": {
    kind: "read-only",
    reason: "Read-only session usage readout; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "site.settings.get": {
    kind: "read-only",
    reason: "Read-only site branding and settings lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "skills.content": {
    kind: "read-only",
    reason: "Read-only skill file content lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "skills.files": {
    kind: "read-only",
    reason: "Read-only skill files listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "skills.search": {
    kind: "read-only",
    reason: "Read-only skill search; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "todo.get": {
    kind: "read-only",
    reason: "Read-only todo list lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "todo.summary": {
    kind: "read-only",
    reason: "Read-only batched todo summary; kept in WRITE_SCOPE to match todo.get visibility.",
  },
  "trash.count": {
    kind: "read-only",
    reason: "Read-only trash item count; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "trash.list": {
    kind: "read-only",
    reason: "Read-only trash listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "trash.subtree": {
    kind: "read-only",
    reason: "Read-only trashed subtree inspection; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "voice.config.get": {
    kind: "read-only",
    reason: "Read-only voice configuration lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "voice.connections": {
    kind: "read-only",
    reason: "Read-only voice provider connection readout scoped by resolveDictationTurnUseContext.",
  },
  "voice.provider.listVoices": {
    kind: "read-only",
    reason: "Read-only voice catalog listing scoped by resolveDictationTurnUseContext.",
  },
  "voice.session.get": {
    kind: "read-only",
    reason: "Read-only active voice session lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "voice.tunnel.status": {
    kind: "read-only",
    reason: "Read-only voice tunnel status; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "workspace.get": {
    kind: "read-only",
    reason: "Read-only workspace metadata lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "workspace.getDefault": {
    kind: "read-only",
    reason: "Read-only default workspace lookup; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "workspace.list": {
    kind: "read-only",
    reason: "Read-only workspace listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "workspace.mount.history": {
    kind: "read-only",
    reason: "Read-only workspace mount sync history; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "workspace.mount.list": {
    kind: "read-only",
    reason: "Read-only workspace mount listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "workspace.mount.progress": {
    kind: "read-only",
    reason: "Read-only workspace mount sync progress; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "workspace.providers.list": {
    kind: "read-only",
    reason: "Read-only workspace sync providers listing; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "workspace.rclone.status": {
    kind: "read-only",
    reason: "Read-only rclone availability check; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },
  "workspace.sync.status": {
    kind: "read-only",
    reason: "Read-only workspace sync operation status; kept in WRITE_SCOPE by the plugin-migration scope ratchet.",
  },

  // --- scoped-caller: intentionally callable by write-scoped callers with explicit in-handler caller fencing ---
  agent: {
    kind: "scoped-caller",
    reason:
      "Core chat/turn dispatch; non-owner callers are admitted and stamped with non-owner turn origin and senderIsOwner: false.",
  },
  "agent-usage.record": {
    kind: "scoped-caller",
    reason:
      "Updates only UI agent-selector recency counters under agentUsage in plugin-state.json; grants no owner authority, leaks no private data, and triggers no agent work.",
  },
  "agent.wait": {
    kind: "scoped-caller",
    reason: "Waits for a run started via agent/chat.send; intentionally callable by write-scoped chat clients.",
  },
  "apps.session.mint": {
    kind: "scoped-caller",
    reason:
      "Enforces isOperatorCaller + paired deviceId, capping minted app scopes and mintedByOwner to the minting device.",
  },
  "apps.session.renew": {
    kind: "scoped-caller",
    reason: "Enforces isOperatorCaller and renews only credentials originally minted by the calling deviceId.",
  },
  "backup.export.estimate.release": {
    kind: "scoped-caller",
    reason: "Releases only the calling connection's own backup-sizing subscription handle.",
  },
  "chat.abort": {
    kind: "scoped-caller",
    reason: "Core chat turn abort; intentionally callable by write-scoped chat clients alongside chat.send.",
  },
  "chat.appendMessage": {
    kind: "scoped-caller",
    reason:
      "Core chat message append; derives message provenance and owner flags strictly from the authenticated client.",
  },
  "chat.compact": {
    kind: "scoped-caller",
    reason:
      "Chat compaction; derives owner authority from client scopes and downgrades non-owner callers inside the handler.",
  },
  "chat.deliveryCancel": {
    kind: "scoped-caller",
    reason:
      "Cancels pending chat delivery alongside chat.send/chat.appendMessage; intentionally callable by write-scoped clients.",
  },
  "chat.queue.clear": {
    kind: "scoped-caller",
    reason: "Composer queue clear; author-fenced via composerRowEditor so callers only clear rows they authored.",
  },
  "chat.queue.edit": {
    kind: "scoped-caller",
    reason: "Composer queue edit; author-fenced via composerRowEditor so callers only edit rows they authored.",
  },
  "chat.queue.enqueue": {
    kind: "scoped-caller",
    reason:
      "Composer queue enqueue; requires ADMIN_SCOPE for session-settings items and stamps author/origin from client.",
  },
  "chat.queue.remove": {
    kind: "scoped-caller",
    reason: "Composer queue remove; author-fenced via composerRowEditor so callers only remove rows they authored.",
  },
  "chat.queue.reorder": {
    kind: "scoped-caller",
    reason:
      "Composer queue reorder; author-fenced via composerRowEditor so rows owned by others remain fixed barriers.",
  },
  "chat.send": {
    kind: "scoped-caller",
    reason:
      "Core chat door; non-owner callers are admitted and stamped with non-owner turn origin and senderIsOwner: false.",
  },
  "flow.runs.start": {
    kind: "scoped-caller",
    reason:
      "Admits sealed-build starts from write-scoped callers while gating caller-supplied artifacts behind callerMayStartOwnArtifact and deriving starterOrigin from client.",
  },
  "job.healthCheck": {
    kind: "scoped-caller",
    reason:
      "Parameterless trigger of the same cooldown-guarded job-resume and server-authored nudge sweep the 30s orchestrator timer runs; returns only { alerts: [] }.",
  },
  "models.flushCaches": {
    kind: "scoped-caller",
    reason:
      "Parameterless SIGUSR2 invalidation of in-process model/provider caches; modifies no durable config or credentials, discloses nothing, and grants no authority.",
  },
  "push.declineCall": {
    kind: "scoped-caller",
    reason: "Paired-device self-scoped call decline; acts only on the calling connection's paired deviceId.",
  },
  "push.register": {
    kind: "scoped-caller",
    reason:
      "Paired-device self-scoped push token registration; binds strictly to the calling connection's paired deviceId.",
  },
  "push.selfTest": {
    kind: "scoped-caller",
    reason: "Paired-device self-scoped push test; targets only the calling connection's own paired deviceId.",
  },
  "push.unregister": {
    kind: "scoped-caller",
    reason: "Paired-device self-scoped push token removal; acts only on the calling connection's paired deviceId.",
  },
  "session_index.markRead": {
    kind: "scoped-caller",
    reason:
      "Clears only the ephemeral sidebar unread counter on one session; touches no Inbox requests, approvals, transcripts, prompts, or durable chat content.",
  },
  "sessions.abort": {
    kind: "scoped-caller",
    reason: "Session turn abort sibling to chat.abort; intentionally callable by write-scoped session clients.",
  },
  "sessions.create": {
    kind: "scoped-caller",
    reason: "Creates a chat session; derives owner authority and initial turn origin strictly from client.",
  },
  "sessions.send": {
    kind: "scoped-caller",
    reason: "Session turn dispatch sibling to chat.send; stamps turn origin and senderIsOwner from client.",
  },
  "sessions.steer": {
    kind: "scoped-caller",
    reason: "Session steer sibling to chat.send; stamps turn origin and senderIsOwner from client.",
  },
  "talk.speak": {
    kind: "scoped-caller",
    reason:
      "Speech synthesis turn; scopes account access through resolveDictationTurnUseContext for the calling client.",
  },
  "tts.convert": {
    kind: "scoped-caller",
    reason:
      "One-shot TTS synthesis; scopes account access through resolveDictationTurnUseContext for the calling client.",
  },
  "voice.dictation.audio": {
    kind: "scoped-caller",
    reason: "Dictation audio chunk; bound to the calling connection's own active dictation take.",
  },
  "voice.dictation.cancel": {
    kind: "scoped-caller",
    reason: "Dictation cancel; bound to the calling connection's own active dictation take.",
  },
  "voice.dictation.start": {
    kind: "scoped-caller",
    reason:
      "Dictation start; scopes account access through resolveDictationTurnUseContext and binds the take to connId.",
  },
  "voice.dictation.stop": {
    kind: "scoped-caller",
    reason: "Dictation stop; bound to the calling connection's own active dictation take.",
  },
};

/**
 * Minimal valid parameters for checked handlers whose parameter validation or
 * workspace lookup runs before their caller check. Every other checked handler
 * is probed with `{}`.
 */
const PROBE_PARAMS: Readonly<Record<string, Record<string, unknown>>> = {
  "apps.pages.create": { title: "probe", items: [] },
  "apps.pages.delete": { id: "custom" },
  "apps.pages.reset": { id: "dashboard" },
  "apps.pages.update": { id: "custom", title: "probe", items: [] },
  "arc.needs": { sessionKey: "agent:main:main" },
  "chat.mode": { action: "set" },
  "flow.runtime.tools.probe": { live: true },
  "instructions.set": { scope: "site" },
  "shares.create": { sessionKey: "agent:main:main" },
  "shares.end": { shareId: "sh-1" },
  "shares.join": { link: "https://example.invalid/s/abc" },
  "shares.leave": { shareId: "sh-1" },
  "shares.requests.answer": { requestId: "req-1", answer: "approve" },
  "shares.roster.always": { sessionKey: "agent:main:main", shareId: "sh-1", senderKey: "s-1", on: true },
  "shares.roster.remove": { shareId: "sh-1", participantId: "p-1" },
  "shares.rotate": { shareId: "sh-1" },
  "shares.send": { sessionKey: "agent:main:main", shareId: "sh-1", filename: "a.md", to: "all" },
  "shares.update": { shareId: "sh-1" },
  "shares.wake": { sessionKey: "agent:main:main" },
  "ui.cards.saveValues": {
    sessionKey: "agent:main:main",
    uiId: "ui_aaaaaaaaaaaaaaaaaaaa",
    round: 1,
    revision: 1,
    values: {},
  },
  "workspace.files.copy": {
    sourceWorkspaceId: "ws-default",
    sourcePath: "note.md",
    destWorkspaceId: "ws-default",
    destPath: "note2.md",
  },
  "workspace.files.crossMove": {
    sourceWorkspaceId: "ws-default",
    sourcePath: "note.md",
    destWorkspaceId: "ws-default",
    destPath: "note2.md",
  },
  "workspace.files.delete": { workspaceId: "ws-default", path: "note.md" },
  "workspace.files.dirSummary": { workspaceId: "ws-agent" },
  "workspace.files.download": { workspaceId: "ws-agent", path: "MEMORY.md" },
  "workspace.files.downloadDir": { workspaceId: "ws-agent" },
  "workspace.files.list": { workspaceId: "ws-agent" },
  "workspace.files.mkdir": { workspaceId: "ws-default", path: "sub" },
  "workspace.files.move": { workspaceId: "ws-default", path: "note.md", destPath: "sub/note.md" },
  "workspace.files.rename": { workspaceId: "ws-default", path: "note.md", newName: "note2.md" },
  "workspace.files.search": { workspaceId: "ws-agent", query: "probe" },
  "workspace.files.upload": { workspaceId: "ws-default", path: "note.md", contentBase64: "aGk=" },
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function readStringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * True only when the handler answered with an explicit caller-authorization
 * refusal. Generic parameter validation errors, not-found responses, successes,
 * or thrown exceptions return false so an unchecked handler cannot pass by
 * failing on `{}`.
 */
function isCallerCheckRefusal(outcome: InvokeOutcome): boolean {
  if (!outcome.responded) {
    return false;
  }
  const payload = asRecord(outcome.payload);
  const error = asRecord(outcome.error);
  const errorDetails = asRecord(error?.details);
  const refused = outcome.ok === false || payload?.ok === false;
  if (!refused) {
    return false;
  }

  const structuredCodes = [
    readStringField(payload, "error"),
    readStringField(payload, "code"),
    readStringField(error, "code"),
    readStringField(errorDetails, "code"),
    readStringField(errorDetails, "reason"),
  ];
  if (structuredCodes.some((code) => code !== undefined && CALLER_CHECK_REFUSAL_CODES.has(code))) {
    return true;
  }

  const messages = [readStringField(error, "message"), readStringField(payload, "message")];
  return messages.some((message) => message !== undefined && CALLER_CHECK_REFUSAL_MESSAGE_RE.test(message));
}

function summarizeOutcome(outcome: InvokeOutcome): string {
  if (!outcome.responded) {
    return outcome.threw ? `threw(${outcome.threw})` : "no respond() call";
  }
  return JSON.stringify({ ok: outcome.ok, payload: outcome.payload, error: outcome.error });
}

async function invokeHandler(
  method: string,
  handler: GatewayRequestHandlers[string],
  params: Record<string, unknown>,
  client: GatewayClient,
): Promise<InvokeOutcome> {
  let outcome: InvokeOutcome = { responded: false };
  try {
    await handler({
      req: { type: "req", id: "req-1", method, params },
      params,
      client,
      context: { cron: { wake: vi.fn(() => ({ ok: true })) } } as unknown as GatewayRequestContext,
      isWebchatConnect: () => false,
      respond: (ok, payload, error) => {
        outcome = { responded: true, ok, payload, error };
      },
    });
  } catch (err) {
    if (!outcome.responded) {
      return {
        responded: false,
        threw: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return outcome;
}

type AuditResult = {
  auditedCount: number;
  missingHandlers: string[];
  staleExceptions: string[];
  staleProbeParams: string[];
  exceptionProbeOverlaps: string[];
  emptyReasons: string[];
  failures: string[];
};

async function auditRegisteredWriteCalls(opts: {
  methods: readonly string[];
  handlers: GatewayRequestHandlers;
  exceptions: Readonly<Record<string, WriteCallerCheckException>>;
  probeParams: Readonly<Record<string, Record<string, unknown>>>;
  callers: readonly ProbeCaller[];
}): Promise<AuditResult> {
  const uniqueMethods = [...new Set(opts.methods)].toSorted();
  const methodSet = new Set(uniqueMethods);

  const missingHandlers = uniqueMethods.filter((method) => typeof opts.handlers[method] !== "function");
  const exceptionNames = Object.keys(opts.exceptions);
  const probeNames = Object.keys(opts.probeParams);
  const staleExceptions = exceptionNames.filter((method) => !methodSet.has(method)).toSorted();
  const staleProbeParams = probeNames.filter((method) => !methodSet.has(method)).toSorted();
  const exceptionProbeOverlaps = probeNames.filter((method) => Object.hasOwn(opts.exceptions, method)).toSorted();
  const emptyReasons = Object.entries(opts.exceptions)
    .filter(([, entry]) => entry.reason.trim().length === 0)
    .map(([method]) => method)
    .toSorted();

  const failures: string[] = [];
  let auditedCount = 0;

  for (const method of uniqueMethods) {
    if (Object.hasOwn(opts.exceptions, method)) {
      continue;
    }
    const handler = opts.handlers[method];
    if (typeof handler !== "function") {
      continue;
    }
    auditedCount += 1;
    const baseParams = opts.probeParams[method] ?? {};
    for (const caller of opts.callers) {
      const outcome = await invokeHandler(method, handler, { ...baseParams }, caller.client);
      if (!isCallerCheckRefusal(outcome)) {
        failures.push(`${method} [${caller.label}]: ${summarizeOutcome(outcome)}`);
      }
    }
  }

  return {
    auditedCount,
    missingHandlers,
    staleExceptions,
    staleProbeParams,
    exceptionProbeOverlaps,
    emptyReasons,
    failures,
  };
}

let tempRoot: string;
const savedEnv = new Map<string, string | undefined>();
const ENV_KEYS = ["HOME", "USERPROFILE", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_STATE_DIR"] as const;
let keysBeforeInstall: Set<string>;
let coreHandlers: GatewayRequestHandlers;
let listAdvertisedMethods: () => string[];
let disposeUiCards: (() => void) | undefined;
let resetInstall: (() => void) | undefined;

beforeAll(async () => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  tempRoot = mkdtempSync(join(tmpdir(), "write-call-caller-check-"));
  mkdirSync(join(tempRoot, "state"), { recursive: true });
  const configPath = join(tempRoot, "state", "1p.json");
  writeFileSync(configPath, JSON.stringify({ agents: { list: [] } }), "utf-8");
  process.env.HOME = tempRoot;
  process.env.USERPROFILE = tempRoot;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_STATE_DIR = join(tempRoot, "state");

  workspaceGetMock.mockImplementation((workspaceId: string) => {
    if (workspaceId === "ws-agent") {
      return Promise.resolve({
        id: "ws-agent",
        kind: "agent",
        agentId: "main",
        localPath: "/tmp/ws-agent",
      });
    }
    if (workspaceId === "ws-default") {
      return Promise.resolve({
        id: "ws-default",
        kind: "workspace",
        agentId: null,
        localPath: "/tmp/ws-default",
      });
    }
    return Promise.resolve(null);
  });

  const [{ coreGatewayHandlers }, { listGatewayMethods }, { getUiCardsRuntime }] = await Promise.all([
    import("./server-methods.js"),
    import("./server-methods-list.js"),
    import("../ui-cards/index.js"),
  ]);
  coreHandlers = coreGatewayHandlers;
  listAdvertisedMethods = listGatewayMethods;
  disposeUiCards = () => getUiCardsRuntime()?.dispose();

  keysBeforeInstall = new Set(Object.keys(coreHandlers));
  resetCoreRegistrationsForTests();

  const { installPlayerOneRegistrations, resetPlayerOneRegistrationsInstallForTests } =
    await import("./player-one-registrations/install.js");
  resetInstall = resetPlayerOneRegistrationsInstallForTests;
  installPlayerOneRegistrations({
    cfg: { agents: { list: [] } } as never,
    bootJobs: createBootJobs(),
  });
}, 180_000);

afterAll(() => {
  if (coreHandlers) {
    for (const key of Object.keys(coreHandlers)) {
      if (!keysBeforeInstall.has(key)) {
        delete (coreHandlers as Record<string, unknown>)[key];
      }
    }
  }
  disposeUiCards?.();
  clearCoreToolFactoriesForTest();
  clearCoreHttpRoutesForTest();
  clearCoreServicesForTest();
  resetCoreRegistrationsForTests();
  resetInstall?.();
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("registered WRITE_SCOPE gateway methods caller-check audit", () => {
  it("requires every registered write call to refuse non-owner callers or carry a documented exception", async () => {
    const allRegisteredMethods = new Set([
      ...Object.keys(coreHandlers),
      ...listAdvertisedMethods(),
      ...listClassifiedGatewayMethods(),
    ]);
    const registeredWriteMethods = [...allRegisteredMethods].filter((method) => isWriteMethod(method)).toSorted();

    expect(registeredWriteMethods.length).toBeGreaterThan(0);

    const audit = await auditRegisteredWriteCalls({
      methods: registeredWriteMethods,
      handlers: coreHandlers,
      exceptions: WRITE_CALLER_CHECK_EXCEPTIONS,
      probeParams: PROBE_PARAMS,
      callers: NON_OWNER_CALLERS,
    });

    expect(audit.missingHandlers, "WRITE_SCOPE methods missing a registered handler").toEqual([]);
    expect(audit.staleExceptions, "stale entries in WRITE_CALLER_CHECK_EXCEPTIONS").toEqual([]);
    expect(audit.staleProbeParams, "stale entries in PROBE_PARAMS").toEqual([]);
    expect(audit.exceptionProbeOverlaps, "methods listed in both exceptions and PROBE_PARAMS").toEqual([]);
    expect(audit.emptyReasons, "exceptions missing a reason").toEqual([]);
    expect(audit.auditedCount).toBeGreaterThan(0);
    expect(audit.failures, "registered WRITE_SCOPE calls without a caller-check refusal").toEqual([]);
  }, 60_000);

  it("fails when a newly registered write call has no caller check or misses a non-owner caller", async () => {
    const syntheticHandlers: GatewayRequestHandlers = {
      "synthetic.unchecked.ok": ({ respond }) => {
        respond(true, { saved: true });
      },
      "synthetic.unchecked.paramError": ({ respond }) => {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "id is required"));
      },
      "synthetic.unchecked.throws": () => {
        throw new Error("boom");
      },
      "synthetic.operatorOnly.allowsWriteDevice": ({ client, respond }) => {
        if (!isOperatorCaller(client)) {
          respond(false, { error: "operator_only", message: "Only the operator may run this." });
          return;
        }
        respond(true, { saved: true });
      },
      "synthetic.allowsNonOwnerApp": ({ client, respond }) => {
        if (!isOwnerOperatorCaller(client) && !client?.internal?.app) {
          respond(false, { error: "owner_only", message: "Only an owner connection may run this." });
          return;
        }
        respond(true, { saved: true });
      },
      "synthetic.checked.ownerOnly": ({ client, respond }) => {
        if (!isOwnerOperatorCaller(client)) {
          respond(false, { error: "owner_only", message: "Only an owner connection may run this." });
          return;
        }
        respond(true, { saved: true });
      },
    };

    const audit = await auditRegisteredWriteCalls({
      methods: Object.keys(syntheticHandlers),
      handlers: syntheticHandlers,
      exceptions: {},
      probeParams: {},
      callers: NON_OWNER_CALLERS,
    });

    expect(audit.auditedCount).toBe(6);
    expect(audit.failures).toEqual(
      expect.arrayContaining([
        expect.stringContaining("synthetic.unchecked.ok [write-only-device]"),
        expect.stringContaining("synthetic.unchecked.ok [non-owner-minted-app]"),
        expect.stringContaining("synthetic.unchecked.paramError [write-only-device]"),
        expect.stringContaining("synthetic.unchecked.paramError [non-owner-minted-app]"),
        expect.stringContaining("synthetic.unchecked.throws [write-only-device]"),
        expect.stringContaining("synthetic.unchecked.throws [non-owner-minted-app]"),
        expect.stringContaining("synthetic.operatorOnly.allowsWriteDevice [write-only-device]"),
        expect.stringContaining("synthetic.allowsNonOwnerApp [non-owner-minted-app]"),
      ]),
    );
    expect(audit.failures.some((line) => line.startsWith("synthetic.checked.ownerOnly "))).toBe(false);
    expect(audit.failures).toHaveLength(8);
  });
});
