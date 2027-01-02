import {
  getMemorySpaceProvider,
  type MemorySpaceProvider,
  type MemorySpaceSnapshot,
} from "../memory-spaces/provider.js";
import { getEngramCoordinator } from "./coordinator.js";
import type { EngramFoldNotifyFn } from "./fold-notify.js";
import { assertEngramTargetBinding } from "./target-binding.js";
import type { EngramTargetBinding } from "./types.js";

export type NativeEngramActiveTarget = {
  slug: string;
  sessionKey: string;
  targetBinding: EngramTargetBinding;
  pendingSnapshot: string[];
};

export type EngramToolCaller = {
  agentId?: string;
  sessionKey?: string;
};

export type NativeEngramTargetDependencies = {
  getCoordinator?: () => Pick<
    ReturnType<typeof getEngramCoordinator>,
    "beginOperation" | "assertOperationActive" | "endOperation"
  >;
  getProvider?: () => MemorySpaceProvider;
  /** Optional override for direct Fold change notifications (tests). */
  notifyFold?: EngramFoldNotifyFn;
};

export type ActiveNativeEngramTarget = {
  leaseId: string;
  target: NativeEngramActiveTarget;
  snapshot: MemorySpaceSnapshot;
  provider: MemorySpaceProvider;
  assertActive: () => Promise<MemorySpaceSnapshot>;
  release: () => Promise<void>;
};

export function assertSnapshotMatchesEngramTarget(
  snapshot: MemorySpaceSnapshot,
  target: NativeEngramActiveTarget,
): void {
  if (snapshot.slug !== target.slug) {
    throw new Error("engram_sleep_target_binding_changed");
  }
  assertEngramTargetBinding(snapshot, target.targetBinding);
}

async function readVerifiedSnapshot(
  provider: MemorySpaceProvider,
  target: NativeEngramActiveTarget,
): Promise<MemorySpaceSnapshot> {
  const snapshot = await provider.getSnapshot({ id: target.targetBinding.memoryId });
  if (!snapshot) {
    throw new Error(`memory_space_not_found:${target.slug}`);
  }
  assertSnapshotMatchesEngramTarget(snapshot, target);
  return snapshot;
}

/** Acquire coordinator authority and bind every operation to the exact Memory
 * Space identity admitted for this sleep run. A session-shaped string alone
 * never grants filesystem or Fold access. */
export async function requireActiveNativeEngramTarget(
  caller: EngramToolCaller,
  dependencies: NativeEngramTargetDependencies = {},
): Promise<ActiveNativeEngramTarget> {
  const agentId = caller.agentId?.trim();
  const sessionKey = caller.sessionKey?.trim();
  if (agentId !== "engram" || !sessionKey) {
    throw new Error("engram_sleep_session_required");
  }

  const coordinator = (dependencies.getCoordinator ?? getEngramCoordinator)();
  // oxlint-disable-next-line typescript/await-thenable -- the declared type says sync, the value at run time is a promise (proven: removing it reddened the suite).
  const lease = await coordinator.beginOperation({ agentId, sessionKey });
  let released = false;
  const release = async () => {
    if (released) {
      return;
    }
    released = true;
    // oxlint-disable-next-line typescript/await-thenable -- the declared type says sync, the value at run time is a promise (proven: removing it reddened the suite).
    await coordinator.endOperation(lease.id);
  };

  try {
    if (lease.target.sessionKey !== sessionKey) {
      throw new Error("engram_sleep_session_inactive");
    }
    const provider = (dependencies.getProvider ?? getMemorySpaceProvider)();
    const snapshot = await readVerifiedSnapshot(provider, lease.target);
    return {
      leaseId: lease.id,
      target: lease.target,
      snapshot,
      provider,
      assertActive: async () => {
        await coordinator.assertOperationActive(lease.id);
        const snapshot = await readVerifiedSnapshot(provider, lease.target);
        await coordinator.assertOperationActive(lease.id, { verifyBinding: false });
        return snapshot;
      },
      release,
    };
  } catch (error) {
    await release();
    throw error;
  }
}
