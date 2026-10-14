import { getProject, listProjectsForEntity } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { resolveGlobalMap, resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { getVaultBrokerControl } from "../../vault/broker-control.js";
import { getVaultService } from "../../vault/runtime.js";
import type { VaultService } from "../../vault/service.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import type { FlowProvider, FlowProviderRun } from "../store/provider-registry.js";
import {
  parseFlowVaultBindingDefinitions,
  resolveFlowVaultBindingDefinition,
  serialiseFlowVaultChildMetadata,
  type FlowVaultInvocationBinding,
} from "./artifact-runner.js";

type VaultBroker = ReturnType<typeof getVaultBrokerControl>;

type FlowProviderVaultInvocation = {
  descriptors: Record<string, { expiresAt: number }>;
  bindings: Map<string, FlowVaultInvocationBinding>;
  release: (name: string) => Promise<void>;
  cleanup: () => Promise<void>;
};

export interface OpenedFlowProviderVaultInvocation {
  descriptors: Record<string, { expiresAt: number }>;
  cleanup: () => Promise<void>;
}

type FlowProviderVaultDependencies = {
  getService: typeof getVaultService;
  broker?: VaultBroker;
};

/**
 * Open vault sessions per provider run. These are LIVE resources -- a session
 * held here has been minted against the broker and must be released -- so the
 * map is process-wide rather than module-scoped: the plugin loader evaluates
 * this module a second time through jiti, and two maps would mean a session
 * opened through one graph is invisible to the release path in the other, and
 * leaks until the process exits.
 */
const INVOCATIONS_KEY = Symbol.for("player-one.flowdown.runtime.provider-vault-invocations");
const OVERRIDES_KEY = Symbol.for("player-one.flowdown.runtime.provider-vault-overrides");

function invocationMap(): Map<string, FlowProviderVaultInvocation> {
  return resolveGlobalMap<string, FlowProviderVaultInvocation>(INVOCATIONS_KEY);
}

/** The test seam is process-wide for the same reason the sessions are. */
function overrideSlot(): { current?: Partial<FlowProviderVaultDependencies> } {
  return resolveGlobalSingleton<{ current?: Partial<FlowProviderVaultDependencies> }>(OVERRIDES_KEY, () => ({}));
}

function dependencies(): FlowProviderVaultDependencies {
  return {
    getService: overrideSlot().current?.getService ?? getVaultService,
    broker: overrideSlot().current?.broker,
  };
}

/** Test seam for the trusted vault and broker boundary. */
export function setFlowProviderVaultDependenciesForTests(
  overrides: Partial<FlowProviderVaultDependencies> | null,
): void {
  overrideSlot().current = overrides ?? undefined;
}

export function flowProviderRuntimePrincipalId(provider: FlowProvider): string {
  return `flow-provider:${provider.workspaceId}:${provider.id}`;
}

export function resolveFlowProviderProjectId(provider: FlowProvider): string {
  const declared = typeof provider.manifest.projectId === "string" ? provider.manifest.projectId.trim() : "";
  if (declared) {
    if (!getProject(declared)) {
      throw new Error("provider_project_not_found");
    }
    return declared;
  }
  const memberships = listProjectsForEntity("workspace", provider.workspaceId);
  if (memberships.length === 1) {
    return memberships[0].id;
  }
  if (memberships.length > 1) {
    throw new Error("provider_project_required");
  }
  return DEFAULT_PROJECT_ID;
}

export function getFlowProviderVaultBinding(runId: string, name: string): FlowVaultInvocationBinding | undefined {
  const binding = invocationMap().get(runId)?.bindings.get(name);
  if (!binding || binding.expiresAt <= Date.now()) {
    return undefined;
  }
  return binding;
}

export async function releaseFlowProviderVaultBinding(runId: string, name: string): Promise<boolean> {
  const invocation = invocationMap().get(runId);
  if (!invocation?.bindings.has(name)) {
    return false;
  }
  await invocation.release(name);
  return true;
}

async function releaseSessions(
  service: VaultService,
  broker: VaultBroker,
  entries: Iterable<FlowVaultInvocationBinding>,
): Promise<void> {
  for (const entry of entries) {
    await broker.revoke("session", entry.session.id).catch(() => 0);
    try {
      service.releaseUseSession(entry.context, entry.session.id);
    } catch {
      // Explicit release, process exit and timeout may race.
    }
  }
}

export async function openFlowProviderVaultInvocation(params: {
  provider: FlowProvider;
  run: FlowProviderRun;
  runtimeIdentity: string;
}): Promise<OpenedFlowProviderVaultInvocation> {
  const definitions = parseFlowVaultBindingDefinitions(params.provider.manifest.credentialBindings);
  if (definitions.length === 0) {
    return { descriptors: {}, cleanup: async () => undefined };
  }

  const deps = dependencies();
  const service = await deps.getService();
  const broker = deps.broker ?? getVaultBrokerControl();
  const principalId = flowProviderRuntimePrincipalId(params.provider);
  const projectId = resolveFlowProviderProjectId(params.provider);
  const bindings = new Map<string, FlowVaultInvocationBinding>();
  const descriptors: Record<string, { expiresAt: number }> = {};
  const release = async (name: string) => {
    const entry = bindings.get(name);
    if (!entry) {
      return;
    }
    bindings.delete(name);
    delete descriptors[name];
    await releaseSessions(service, broker, [entry]);
  };
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupPromise ??= (async () => {
      invocationMap().delete(params.run.id);
      // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: the release and cleanup calls delete from the map being walked.
      for (const name of [...bindings.keys()]) {
        await release(name);
      }
    })());

  try {
    for (const definition of definitions) {
      const resolved = await resolveFlowVaultBindingDefinition({
        definition,
        principalId,
        projectId,
        sessionKey: `flow-provider-run:${params.run.id}`,
      });
      const context: VaultAuthorizationContext = {
        principalType: "agent",
        principalId,
        agentId: principalId,
        projectId,
        sessionKey: `flow-provider-run:${params.run.id}`,
        runtimeIdentity: params.runtimeIdentity,
        consumer: resolved.consumer,
        purpose: resolved.purpose,
        mainAgent: false,
        sandboxed: false,
        passthrough: false,
      };
      const opened = await service.openUseSession(context, { bindingId: resolved.bindingId });
      if (opened.binding.policy.protocol !== "http" || opened.binding.policy.transport !== "structured") {
        throw new Error(`Flow provider vault binding '${definition.name}' must use structured HTTP`);
      }
      await broker.register(opened, context);
      const entry: FlowVaultInvocationBinding = {
        name: definition.name,
        expiresAt: opened.session.expiresAt,
        runtimeIdentity: params.runtimeIdentity,
        context,
        session: opened.session,
        maxConcurrentRequests: opened.binding.limits.maxConcurrentRequests,
        capability: opened.capability,
      };
      bindings.set(definition.name, entry);
      descriptors[definition.name] = { expiresAt: entry.expiresAt };
    }
    invocationMap().set(params.run.id, { descriptors, bindings, release, cleanup });
    return {
      descriptors: serialiseFlowVaultChildMetadata(descriptors),
      cleanup,
    };
  } catch (cause) {
    await cleanup();
    throw new Error(
      `Flow provider vault setup failed for ${params.provider.name}. Use heal-vault-migration if the approved binding is missing or stale.`,
      { cause },
    );
  }
}

/**
 * Test-only: seed the invocation map without minting a real session, so the
 * read and release paths can be exercised (including across the loader's two
 * graphs) without a vault.
 */
export function registerFlowProviderVaultInvocationForTests(params: {
  runId: string;
  bindings: Array<{ name: string; expiresAt?: number; runtimeIdentity?: string }>;
}): void {
  const bindings = new Map<string, FlowVaultInvocationBinding>();
  const descriptors: Record<string, { expiresAt: number }> = {};
  for (const entry of params.bindings) {
    const expiresAt = entry.expiresAt ?? Date.now() + 60_000;
    bindings.set(entry.name, {
      name: entry.name,
      expiresAt,
      runtimeIdentity: entry.runtimeIdentity ?? "flow-provider-test-uid",
      capability: "test-capability",
      context: {} as VaultAuthorizationContext,
      session: { id: `session_${entry.name}` } as never,
      maxConcurrentRequests: 1,
    });
    descriptors[entry.name] = { expiresAt };
  }
  invocationMap().set(params.runId, {
    descriptors,
    bindings,
    release: async (name: string) => {
      bindings.delete(name);
      delete descriptors[name];
    },
    cleanup: async () => {
      invocationMap().delete(params.runId);
      bindings.clear();
    },
  });
}

export async function clearFlowProviderVaultInvocationsForTests(): Promise<void> {
  // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: the release and cleanup calls delete from the map being walked.
  for (const invocation of [...invocationMap().values()]) {
    await invocation.cleanup();
  }
  invocationMap().clear();
}
