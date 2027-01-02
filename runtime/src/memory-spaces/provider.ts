import type { MemoryProviderId } from "../memory-providers/types.js";
import type { PluginInstanceIdentity } from "../plugins/plugin-instance.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  assertTrustedMemorySpaceProviderPluginInstance,
  isTrustedMemorySpaceProviderPluginInstance,
} from "./trusted-provider.js";

export type Awaitable<T> = T | PromiseLike<T>;

/** Canonical Memory Space slug contract shared with provider implementations. */
export const MEMORY_SPACE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Durable pending-work identity for a new Memory Space whose first cleanup
 * contract marker has not yet been cleared. */
export const MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY = "cleanup:new-space";

export type MemorySpacePermanentFaultDetails = {
  category: string;
  code: string;
  reason: string;
  remediation: string;
};

/** Provider-side signal for a certainly permanent fault confined to one
 * Memory Space. Engram validates the attached classification before it may
 * isolate the target instead of taking the global safety path. */
export class MemorySpacePermanentFaultError extends Error {
  readonly engramFailure: {
    scope: "memory_space";
    permanence: "permanent";
    category: string;
    code: string;
    reason: string;
    remediation: string;
  };

  constructor(details: MemorySpacePermanentFaultDetails) {
    super(details.reason);
    this.name = "MemorySpacePermanentFaultError";
    this.engramFailure = {
      scope: "memory_space",
      permanence: "permanent",
      ...details,
    };
  }
}

/** Provider-side signal for a fault confined to one Memory Space that a person
 * can fix and that may clear by itself, such as a file the gateway may not
 * read. Engram parks that Space alone for a backed-off cooldown, as it does for
 * any `memory_space` fault that is not certainly permanent, instead of taking
 * the global safety path; the fault stays retryable. */
export class MemorySpaceTransientFaultError extends Error {
  readonly engramFailure: {
    scope: "memory_space";
    permanence: "transient";
    category: string;
    code: string;
    reason: string;
    remediation: string;
  };

  constructor(
    details: Omit<MemorySpaceTransientFaultError["engramFailure"], "scope" | "permanence">,
    options?: { cause?: unknown },
  ) {
    super(details.reason, options);
    this.name = "MemorySpaceTransientFaultError";
    this.engramFailure = {
      scope: "memory_space",
      permanence: "transient",
      ...details,
    };
  }
}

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
  inboxEntries: Array<{
    /** Path-free direct child filename. */
    name: string;
    /** Exact physical file size captured by this snapshot. */
    sizeBytes: number;
  }>;
  organizeOnce: Array<{
    zone: string;
    newFiles: string[];
  }>;
  pendingKeys: string[];
  cleanupHasContent?: boolean;
};

export type MemorySpaceProjectAssociation = {
  id: string;
  name: string;
};

export type MemorySpaceDescriptor = {
  id: string;
  /** Durable registry binding revision. Missing is tolerated from older providers. */
  bindingVersion?: number;
  /** The memory provider that keeps the space. None recorded: this instance's own,
   *  Fold Community's (private-repo/1p/plans/memory-space-providers, section 05). */
  provider?: MemoryProviderId;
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
  /** Compatibility-only seed data. Player One imports it once on discovery. */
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
  /** False only when zones came from a compatibility fallback. Missing is treated as true. */
  zoneRootsExplicit?: boolean;
  zones: MemorySpaceZone[];
  contracts: {
    /** Memory Space identity and human-facing purpose. */
    readme: string;
    /** Optional canonical agent-search description, supplied without clipping. */
    summary: string | null;
    /** Optional Engram-maintained compact index of high-value memory links. */
    recall?: string | null;
    /** Agent-facing purpose and remember/recall cues. */
    read: string;
    /** Agent-facing intake paths and retrievable-note guidance. */
    write: string;
    /** Engram-owned working notes at the Memory Space root, when present. */
    notes: string | null;
    /** Deprecated compatibility field. Providers must return null. */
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
  angles?: number[];
  queryScores?: Array<{ angle: number; score: number }>;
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

export type MemorySpaceTreeInspection = {
  path: string;
  counts: {
    entries: number;
    files: number;
    directories: number;
    symbolicLinks: number;
    other: number;
    hidden: number;
    excluded: number;
    unreadable: number;
    removableEmptyDirectories: number;
  };
  removableEmptyDirectories: string[];
  truncated: boolean;
  emptyDirectoriesTruncated: boolean;
  limits: {
    maxEntries: number;
    maxEmptyDirectories: number;
  };
};

export type MemorySpaceBeforeCommit = () => Awaitable<void>;

/**
 * Version of the structural Memory Space baseline understood by the runtime
 * and provider. Increment this only when the idempotent baseline contract
 * changes.
 */
export const MEMORY_SPACE_BASELINE_VERSION = 1;

export type MemorySpaceBaselineMaintenanceStatus = "healthy" | "repaired" | "deferred";

export type MemorySpaceBaselineExpectedIdentity = {
  id: string;
  bindingVersion: number;
  rootFingerprint?: string;
};

export type MemorySpaceBaselineMaintenanceRequest = {
  selector: MemorySpaceSelector;
  expectedIdentity?: MemorySpaceBaselineExpectedIdentity;
};

export type MemorySpaceBaselineMaintenanceResult = {
  version: number;
  status: MemorySpaceBaselineMaintenanceStatus;
  identity: MemorySpaceSnapshotIdentity;
  layout: "modern" | "legacy-wrapped" | "legacy-root" | null;
  paths: {
    system: string;
    inbox: string;
    library: string;
  } | null;
  createdDirectories: string[];
  code: string | null;
  reason: string | null;
};

export type MemorySpaceFiles = {
  /** Optional during rolling upgrades. Engram fails closed when unavailable. */
  inspect?: (input: { selector: MemorySpaceSelector; path?: string }) => Awaitable<MemorySpaceTreeInspection>;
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
  read: (input: { selector: MemorySpaceSelector; path: string }) => Awaitable<MemorySpaceFileReadResult>;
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
  createDirectory: (input: {
    selector: MemorySpaceSelector;
    path: string;
    beforeCommit?: MemorySpaceBeforeCommit;
  }) => Awaitable<{ path: string }>;
  deleteDirectory: (input: {
    selector: MemorySpaceSelector;
    path: string;
    beforeCommit?: MemorySpaceBeforeCommit;
  }) => Awaitable<{ path: string }>;
};

/**
 * `admittedPendingKeys`: the pending keys a run was admitted for, at its launch
 * and its completion. Each one still pending is in the answer however many
 * other entries its inbox or zone holds, since one check otherwise reports a
 * limited number of them and the completion check judges the run on these.
 */
export type MemorySpacePendingOptions = {
  admittedPendingKeys?: readonly string[];
};

/**
 * Neutral bridge from Player One to the plugin-owned Memory Space registry and
 * storage primitives. Engram scheduling, prompts and run policy do not belong
 * on this boundary.
 */
export type MemorySpaceProvider = {
  listSpaces: () => Awaitable<MemorySpaceDescriptor[]>;
  getSnapshot: (
    selector: MemorySpaceSelector,
    options?: MemorySpacePendingOptions,
  ) => Awaitable<MemorySpaceSnapshot | null>;
  /** Optional during rolling upgrades. This must never move or rewrite user content. */
  maintainBaseline?: (
    request: MemorySpaceBaselineMaintenanceRequest,
  ) => Awaitable<MemorySpaceBaselineMaintenanceResult>;
  /** `signal` stops the check between entries; it then rejects with the signal's reason. */
  inspectPending: (
    selector: MemorySpaceSelector,
    options?: MemorySpacePendingOptions & { signal?: AbortSignal },
  ) => Awaitable<MemorySpacePendingInputs>;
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
  "player-one.memorySpaces.providerRegistry",
) as unknown as typeof MEMORY_SPACE_PROVIDER_REGISTRY_KEY;

const registry = resolveGlobalSingleton<MemorySpaceProviderRegistry>(MEMORY_SPACE_PROVIDER_REGISTRY_KEY, () => ({}));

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
  if (registry.registration && isTrustedMemorySpaceProviderPluginInstance(registry.registration.pluginInstance)) {
    throw new Error("memory_space_provider_already_registered");
  }
  const registration = { provider, pluginInstance };
  registry.registration = registration;
  return () => {
    if (registry.registration === registration) {
      delete registry.registration;
    }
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
