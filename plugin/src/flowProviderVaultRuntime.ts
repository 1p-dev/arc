import {
  getVaultService,
  type VaultAuthorizationContext,
  type VaultService,
} from "openclaw/plugin-sdk/vault";
import {
  FlowConnectionApprovalRequiredError,
  parseFlowVaultBindingDefinitions,
  resolveFlowVaultBindingDefinition,
  serialiseFlowVaultChildMetadata,
  type FlowVaultInvocationBinding,
} from "./flowArtifactRunner.js";
import type { FlowProvider, FlowProviderRun } from "./flowProviderRegistry.js";
import { DEFAULT_PROJECT_ID, getProject, listProjectsForEntity } from "./projects.js";
import { getVaultBrokerControl } from "./vault-broker-control.js";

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

const invocations = new Map<string, FlowProviderVaultInvocation>();
let dependencyOverrides: Partial<FlowProviderVaultDependencies> | undefined;

function dependencies(): FlowProviderVaultDependencies {
  return {
    getService: dependencyOverrides?.getService ?? getVaultService,
    broker: dependencyOverrides?.broker,
  };
}

/** Test seam for the trusted vault and broker boundary. */
export function setFlowProviderVaultDependenciesForTests(
  overrides: Partial<FlowProviderVaultDependencies> | null,
): void {
  dependencyOverrides = overrides ?? undefined;
}

export function flowProviderRuntimePrincipalId(provider: FlowProvider): string {
  return `flow-provider:${provider.workspaceId}:${provider.id}`;
}

export function resolveFlowProviderProjectId(provider: FlowProvider): string {
  const declared =
    typeof provider.manifest.projectId === "string" ? provider.manifest.projectId.trim() : "";
  if (declared) {
    if (!getProject(declared)) throw new Error("provider_project_not_found");
    return declared;
  }
  const memberships = listProjectsForEntity("workspace", provider.workspaceId);
  if (memberships.length === 1) return memberships[0]!.id;
  if (memberships.length > 1) throw new Error("provider_project_required");
  return DEFAULT_PROJECT_ID;
}

export function getFlowProviderVaultBinding(
  runId: string,
  name: string,
): FlowVaultInvocationBinding | undefined {
  const binding = invocations.get(runId)?.bindings.get(name);
  if (!binding || binding.expiresAt <= Date.now()) return undefined;
  return binding;
}

export async function releaseFlowProviderVaultBinding(
  runId: string,
  name: string,
): Promise<boolean> {
  const invocation = invocations.get(runId);
  if (!invocation?.bindings.has(name)) return false;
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
  const definitions = parseFlowVaultBindingDefinitions(
    params.provider.manifest.credentialBindings,
  );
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
    if (!entry) return;
    bindings.delete(name);
    delete descriptors[name];
    await releaseSessions(service, broker, [entry]);
  };
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupPromise ??= (async () => {
      invocations.delete(params.run.id);
      for (const name of [...bindings.keys()]) await release(name);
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
      if (
        opened.binding.policy.protocol !== "http" ||
        opened.binding.policy.transport !== "structured"
      ) {
        throw new Error(
          `Flow provider vault binding '${definition.name}' must use structured HTTP`,
        );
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
    invocations.set(params.run.id, { descriptors, bindings, release, cleanup });
    return {
      descriptors: serialiseFlowVaultChildMetadata(descriptors),
      cleanup,
    };
  } catch (cause) {
    await cleanup();
    if (cause instanceof FlowConnectionApprovalRequiredError) throw cause;
    throw new Error(
      `Flow provider vault setup failed for ${params.provider.name}. Use heal-vault-migration if the approved binding is missing or stale.`,
      { cause },
    );
  }
}

export async function clearFlowProviderVaultInvocationsForTests(): Promise<void> {
  for (const invocation of [...invocations.values()]) await invocation.cleanup();
  invocations.clear();
}
