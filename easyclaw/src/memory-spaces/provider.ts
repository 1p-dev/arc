import type { PluginInstanceIdentity } from "../plugins/plugin-instance.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  assertTrustedMemorySpaceProviderPluginInstance,
  isTrustedMemorySpaceProviderPluginInstance,
} from "./trusted-provider.js";

export type Awaitable<T> = T | PromiseLike<T>;

export type MemorySpaceSelector = { id: string } | { slug: string };

export type MemorySpaceZonePolicy = "curated" | "organize-once" | "sharded" | "untouched";

export type MemorySpaceZone = {
  path: string;
  policy: MemorySpaceZonePolicy;
  mount: string | null;
};

export type MemorySpacePendingInputs = {
  hasWork: boolean;
  /** Target-relative path to the resolved inbox directory. */
  inboxPath: string;
  inboxFiles: number;
  inboxEntries: string[];
  organizeOnce: Array<{
    zone: string;
    newFiles: string[];
  }>;
  pendingKeys: string[];
};

export type MemorySpaceProjectAssociation = {
  id: string;
  name: string;
};

export type MemorySpaceDescriptor = {
  id: string;
  slug: string;
  title: string | null;
  kind: "agent" | "shared";
  ownerAgentId: string | null;
  audience: "internal" | "public";
  purpose: string | null;
  summary: string | null;
  categories: string[];
  projectAssociations: MemorySpaceProjectAssociation[];
  globallyAvailable: boolean;
  createdAt: string | null;
  /** Compatibility-only seed data. EasyClaw imports it once on discovery. */
  legacySleep?: {
    enabled: boolean;
    thresholdFiles: number;
    thresholdMinutes: number;
    lastCompletedAt: string | null;
    lastStartedAt: string | null;
    faultAt: string | null;
    faultReason: string | null;
  };
};

export type MemorySpaceSnapshotIdentity = {
  id: string;
  bindingVersion: number;
  rootFingerprint: string;
};

export type MemorySpaceSnapshot = MemorySpaceDescriptor & {
  identity: MemorySpaceSnapshotIdentity;
  workspace: {
    id: string;
    basePath: string | null;
    /** Canonical physical root of this Memory Space, not its containing workspace. */
    canonicalRoot: string;
  };
  layout: "legacy" | "two-zone";
  indexedRoot: string;
  nestedRoots: string[];
  zones: MemorySpaceZone[];
  contracts: {
    read: string;
    write: string;
    /** Engram-owned working notes at the Memory Space root, when present. */
    notes: string | null;
    writeSkill: {
      name: string;
      body: string;
    } | null;
  };
  fold: {
    sourceId: string | null;
    projectSlug: string | null;
    projectId: string | null;
    endpointUrl: string | null;
  };
  pending: MemorySpacePendingInputs;
};

export type MemorySpaceContextSearchRequest = {
  query: string;
  query2?: string;
  limit?: number;
};

export type MemorySpaceContextSearchHit = {
  provider: string;
  type?: string;
  path: string;
  filePath?: string;
  lineStart?: number;
  lineEnd?: number;
  score?: number;
  snippet: string;
  sections?: Array<{ range: string; score?: number; snippet?: string }>;
  angle?: number;
};

export type MemorySpaceContextSearchResult = {
  text: string;
  hits: MemorySpaceContextSearchHit[];
};

export type MemorySpaceFileEntry = {
  name: string;
  path: string;
  kind: "directory" | "file";
  size?: number;
  childCount?: number;
  modifiedAt: string;
};

export type MemorySpaceFileSearchHit = {
  path: string;
  match: "name" | "content";
  snippet?: string;
};

export type MemorySpaceFileReadResult = {
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
  encoding: "utf-8" | "base64";
  content: string;
};

export type MemorySpaceFileMutationResult = {
  path: string;
  size?: number;
  modifiedAt?: string;
};

export type MemorySpaceBeforeCommit = () => Awaitable<void>;

export type MemorySpaceFiles = {
  list: (input: {
    selector: MemorySpaceSelector;
    path?: string;
  }) => Awaitable<{ path: string; entries: MemorySpaceFileEntry[] }>;
  search: (input: {
    selector: MemorySpaceSelector;
    query: string;
    path?: string;
    limit?: number;
  }) => Awaitable<{ path: string; query: string; hits: MemorySpaceFileSearchHit[] }>;
  read: (input: {
    selector: MemorySpaceSelector;
    path: string;
  }) => Awaitable<MemorySpaceFileReadResult>;
  write: (input: {
    selector: MemorySpaceSelector;
    path: string;
    content: string;
    overwrite?: boolean;
    beforeCommit?: MemorySpaceBeforeCommit;
  }) => Awaitable<MemorySpaceFileMutationResult>;
  edit: (input: {
    selector: MemorySpaceSelector;
    path: string;
    oldString: string;
    newString: string;
    replaceAll?: boolean;
    beforeCommit?: MemorySpaceBeforeCommit;
  }) => Awaitable<MemorySpaceFileMutationResult & { replacements: number }>;
  move: (input: {
    selector: MemorySpaceSelector;
    path: string;
    destinationPath: string;
    beforeCommit?: MemorySpaceBeforeCommit;
  }) => Awaitable<{ from: string; path: string }>;
  delete: (input: {
    selector: MemorySpaceSelector;
    path: string;
    beforeCommit?: MemorySpaceBeforeCommit;
  }) => Awaitable<{ path: string }>;
};

/**
 * Neutral bridge from EasyClaw to the plugin-owned Memory Space registry and
 * storage primitives. Engram scheduling, prompts and run policy do not belong
 * on this boundary.
 */
export type MemorySpaceProvider = {
  listSpaces: () => Awaitable<MemorySpaceDescriptor[]>;
  getSnapshot: (selector: MemorySpaceSelector) => Awaitable<MemorySpaceSnapshot | null>;
  inspectPending: (selector: MemorySpaceSelector) => Awaitable<MemorySpacePendingInputs>;
  searchContext: (
    selector: MemorySpaceSelector,
    request: MemorySpaceContextSearchRequest,
  ) => Awaitable<MemorySpaceContextSearchResult>;
  files: MemorySpaceFiles;
};

export type PluginRuntimeMemorySpaces = {
  registerProvider: (provider: MemorySpaceProvider) => () => void;
};

type ProviderRegistration = {
  provider: MemorySpaceProvider;
  pluginInstance: PluginInstanceIdentity;
};

type MemorySpaceProviderRegistry = {
  registration?: ProviderRegistration;
};

const MEMORY_SPACE_PROVIDER_REGISTRY_KEY: unique symbol = Symbol.for(
  "openclaw.memorySpaces.providerRegistry",
) as unknown as typeof MEMORY_SPACE_PROVIDER_REGISTRY_KEY;

const registry = resolveGlobalSingleton<MemorySpaceProviderRegistry>(
  MEMORY_SPACE_PROVIDER_REGISTRY_KEY,
  () => ({}),
);

export class MemorySpaceProviderUnavailableError extends Error {
  readonly code = "MEMORY_SPACE_PROVIDER_UNAVAILABLE";

  constructor() {
    super("Memory Space provider is unavailable");
    this.name = "MemorySpaceProviderUnavailableError";
  }
}

export function registerMemorySpaceProvider(
  pluginInstance: PluginInstanceIdentity | undefined,
  provider: MemorySpaceProvider,
): () => void {
  assertTrustedMemorySpaceProviderPluginInstance(pluginInstance);
  if (
    registry.registration &&
    isTrustedMemorySpaceProviderPluginInstance(registry.registration.pluginInstance)
  ) {
    throw new Error("memory_space_provider_already_registered");
  }
  const registration = { provider, pluginInstance };
  registry.registration = registration;
  return () => {
    if (registry.registration === registration) delete registry.registration;
  };
}

export function hasMemorySpaceProvider(): boolean {
  return isTrustedMemorySpaceProviderPluginInstance(registry.registration?.pluginInstance);
}

export function getMemorySpaceProvider(): MemorySpaceProvider {
  const registration = registry.registration;
  if (!isTrustedMemorySpaceProviderPluginInstance(registration?.pluginInstance)) {
    throw new MemorySpaceProviderUnavailableError();
  }
  return registration.provider;
}

export function createPluginScopedMemorySpacesRuntime(
  pluginInstance: PluginInstanceIdentity | undefined,
): PluginRuntimeMemorySpaces {
  return {
    registerProvider: (provider) => registerMemorySpaceProvider(pluginInstance, provider),
  };
}
