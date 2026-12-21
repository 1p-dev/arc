import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";

export type SignInUsageInfo = NonNullable<ProviderUsageSnapshot["signIn"]>;

export type SignInIdentityKind = "drift" | "rechecking" | "check";

export type SignInConfirmRefusal = {
  code?: string;
  message: string;
};

export type SignInIdentityActionTarget = {
  id: string;
  harness: string;
  machine: string;
  home?: string;
  storeId?: string;
};

export function signInIdentityKindOf(
  usageSignIn: Pick<SignInUsageInfo, "identityDrift" | "identityRecheckDue" | "identityCheck"> | undefined,
): SignInIdentityKind | null {
  if (!usageSignIn) return null;
  if (usageSignIn.identityDrift) return "drift";
  if (usageSignIn.identityRecheckDue) return "rechecking";
  if (usageSignIn.identityCheck) return "check";
  return null;
}

export function confirmIdentityParamsOf(
  usageSignIn: Pick<SignInUsageInfo, "harness" | "computerName" | "home"> | undefined,
  fallback: { harness: string; machine: string; home?: string; storeId?: string },
): { harness: string; machine: string; storeId: string } {
  const harness = usageSignIn?.harness ?? fallback.harness;
  const machine = usageSignIn?.computerName ?? fallback.machine;
  const fallbackStoreHome = fallback.storeId?.startsWith("home:")
    ? fallback.storeId.slice("home:".length).trim()
    : undefined;
  const home = usageSignIn?.home?.trim() || fallback.home?.trim() || fallbackStoreHome || undefined;
  const storeId = home ? `home:${home}` : fallback.storeId === "file" ? "file" : "default";
  return { harness, machine, storeId };
}

function labelForExistingSignIn(snapshot: ProviderUsageSnapshot): string {
  const signIn = snapshot.signIn;
  const custom = signIn?.customName?.trim();
  if (custom) return custom;
  const email = signIn?.email?.trim().toLowerCase();
  const accountLabel = snapshot.accountLabel?.trim();
  if (accountLabel && accountLabel.toLowerCase() !== email) {
    return accountLabel;
  }
  const computer = signIn?.computerName?.trim();
  const home = signIn?.home?.trim();
  if (computer) {
    return home ? `${computer} (~/${home})` : computer;
  }
  return snapshot.displayName?.trim() || "another sign-in";
}

/**
 * Checks whether a drifted sign-in's `seen` email already belongs to another
 * machine sign-in of the same harness (on any computer) in the current
 * `usage.status` snapshot list. Returns that other sign-in's display label so
 * the row can name it and point to Sign in again instead of offering Confirm.
 */
export function findExistingSignInForSeenEmail(
  usageSnapshots: readonly ProviderUsageSnapshot[],
  currentSnapshot: Pick<ProviderUsageSnapshot, "profileId" | "signIn"> | undefined,
): string | null {
  const current = currentSnapshot?.signIn;
  const seen = current?.identityDrift?.seen?.trim().toLowerCase();
  const harness = current?.harness?.trim().toLowerCase();
  if (!current || !seen || !harness) return null;

  const currentProfileId = currentSnapshot?.profileId?.trim() || undefined;
  const currentNodeId = current.nodeId?.trim() || undefined;
  const currentHome = current.home?.trim() || "";

  for (const other of usageSnapshots) {
    const otherSignIn = other.signIn;
    if (!otherSignIn) continue;
    if (otherSignIn.harness?.trim().toLowerCase() !== harness) continue;

    const otherProfileId = other.profileId?.trim() || undefined;
    if (currentProfileId && otherProfileId && otherProfileId === currentProfileId) continue;
    if (
      currentNodeId &&
      otherSignIn.nodeId?.trim() === currentNodeId &&
      (otherSignIn.home?.trim() || "") === currentHome
    ) {
      continue;
    }

    const otherEmail = otherSignIn.email?.trim().toLowerCase();
    if (otherEmail && otherEmail === seen) {
      return labelForExistingSignIn(other);
    }
  }
  return null;
}
