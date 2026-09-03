export {
  MEMORY_SPACE_BASELINE_VERSION,
  MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
  MEMORY_SPACE_SLUG_RE,
  MemorySpacePermanentFaultError,
} from "../memory-spaces/provider.js";
export type {
  Awaitable,
  MemorySpaceBaselineExpectedIdentity,
  MemorySpaceBaselineMaintenanceRequest,
  MemorySpaceBaselineMaintenanceResult,
  MemorySpaceBaselineMaintenanceStatus,
  MemorySpaceBeforeCommit,
  MemorySpaceContextSearchHit,
  MemorySpaceContextSearchRequest,
  MemorySpaceContextSearchResult,
  MemorySpaceDescriptor,
  MemorySpaceFileEntry,
  MemorySpaceFileMutationResult,
  MemorySpaceFileReadResult,
  MemorySpaceFiles,
  MemorySpaceFileSearchHit,
  MemorySpacePendingInputs,
  MemorySpacePermanentFaultDetails,
  MemorySpaceProjectAssociation,
  MemorySpaceProvider,
  MemorySpaceSelector,
  MemorySpaceSnapshot,
  MemorySpaceSnapshotIdentity,
  MemorySpaceZone,
  MemorySpaceZonePolicy,
  PluginRuntimeMemorySpaces,
} from "../memory-spaces/provider.js";

/**
 * Baseline maintenance for a Memory Space's on-disk layout (chunk 08). The
 * plugin's provider is the only consumer and leaves with chunks 19/20.
 *
 * `canonicalMemorySpaceRoot` and `memorySpaceRootFingerprint` cross because the
 * provider takes the fingerprint BEFORE it calls maintenance and passes it back
 * as the expected identity: that is how a Space swapped underneath a caller is
 * detected rather than silently rebuilt. The internals the maintenance runs on
 * -- the layout table, the deferral signal, the containment check -- stay
 * runtime-only.
 */
export {
  canonicalMemorySpaceRoot,
  maintainMemorySpaceBaseline,
  MEMORY_SPACE_BASELINE_LOCK_PATHS,
  memorySpaceRootFingerprint,
} from "../memory-spaces/baseline.js";
