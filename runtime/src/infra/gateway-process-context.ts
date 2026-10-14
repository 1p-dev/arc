const GATEWAY_PROCESS_OWNERSHIP_KEY = Symbol.for("player-one.gatewayProcessOwnership");

type GatewayProcessOwnershipState = {
  pid: number;
  owners: Set<symbol>;
};

type GatewayProcessOwnershipStore = typeof globalThis & {
  [GATEWAY_PROCESS_OWNERSHIP_KEY]?: unknown;
};

export type GatewayProcessOwnershipClaim = Readonly<{
  release: () => void;
}>;

function getOwnershipStore(): GatewayProcessOwnershipStore {
  return globalThis as GatewayProcessOwnershipStore;
}

function readCurrentOwnershipState(): GatewayProcessOwnershipState | undefined {
  const state = getOwnershipStore()[GATEWAY_PROCESS_OWNERSHIP_KEY];
  if (!state || typeof state !== "object") {
    return undefined;
  }
  const candidate = state as Partial<GatewayProcessOwnershipState>;
  if (candidate.pid !== process.pid || !(candidate.owners instanceof Set)) {
    return undefined;
  }
  for (const owner of candidate.owners) {
    if (typeof owner !== "symbol") {
      return undefined;
    }
  }
  return candidate as GatewayProcessOwnershipState;
}

/** True only while this process owns at least one active runtime lifecycle. */
export function isGatewayProcess(): boolean {
  return (readCurrentOwnershipState()?.owners.size ?? 0) > 0;
}

/** Claim runtime ownership for one lifecycle. The returned release is idempotent. */
export function claimGatewayProcessOwnership(): GatewayProcessOwnershipClaim {
  const store = getOwnershipStore();
  let state = readCurrentOwnershipState();
  if (!state) {
    state = { pid: process.pid, owners: new Set() };
    store[GATEWAY_PROCESS_OWNERSHIP_KEY] = state;
  }

  const owner = Symbol("gateway-process-owner");
  state.owners.add(owner);
  let released = false;

  return Object.freeze({
    release: () => {
      if (released) {
        return;
      }
      released = true;

      const current = readCurrentOwnershipState();
      if (current !== state) {
        return;
      }
      state.owners.delete(owner);
      if (state.owners.size === 0 && store[GATEWAY_PROCESS_OWNERSHIP_KEY] === state) {
        delete store[GATEWAY_PROCESS_OWNERSHIP_KEY];
      }
    },
  });
}
