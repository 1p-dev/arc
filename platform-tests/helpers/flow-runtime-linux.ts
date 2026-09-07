/**
 * Flow runtime overrides for suites that assert routing, dispatch and run
 * lifecycle rather than the Vault seam.
 *
 * Artifacts run as the gateway user on the platform the suite is actually on,
 * and the suite declares Linux so the Linux branches (the identity the Vault
 * broker validates, the process-group stop) are the ones exercised. The
 * identity is pinned rather than read from the box, so a run's recorded
 * `runtimeIdentity` is the same on every developer machine and in CI.
 */
export function localLinuxFlowRuntimeOverrides() {
  return {
    platform: "linux" as const,
    installationProfile: "vault-native" as const,
    resolveRuntimeIdentity: () => ({ runtimeIdentity: "uid:22001", runtimeUid: 22001 }),
  };
}
