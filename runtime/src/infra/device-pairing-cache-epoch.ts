/**
 * Process-local monotonic epoch bumped whenever device pairing state is
 * persisted (`infra/device-pairing.ts`). Allows HTTP token caches to drop
 * stale entries immediately on revocation, removal, or rotation without adding
 * exports to `device-pairing.ts` or relying on timer expiry.
 */
let devicePairingEpoch = 0;

export function getDevicePairingEpoch(): number {
  return devicePairingEpoch;
}

export function bumpDevicePairingEpoch(): void {
  devicePairingEpoch += 1;
}
