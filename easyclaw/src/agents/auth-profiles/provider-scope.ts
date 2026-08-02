export type ProviderScopedAuthProfile = {
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
};

/** Keep a persisted account binding only while the candidate stays on its provider. */
export function resolveProviderScopedAuthProfile(params: {
  provider: string;
  primaryProvider: string;
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
}): ProviderScopedAuthProfile {
  const authProfileId =
    params.provider === params.primaryProvider ? params.authProfileId : undefined;
  return {
    authProfileId,
    authProfileIdSource: authProfileId ? params.authProfileIdSource : undefined,
  };
}
