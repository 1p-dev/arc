import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ProviderAuthResult } from "../plugins/types.js";

/** Build the standard auth result payload for OAuth-style provider login flows. */
export function buildOauthProviderAuthResult(params: {
  providerId: string;
  /** The model to seed as the default. Absent (a catalogue with no row for the provider) seeds none. */
  defaultModel?: string;
  access: string;
  refresh?: string | null;
  expires?: number | null;
  email?: string | null;
  profilePrefix?: string;
  credentialExtra?: Record<string, unknown>;
  configPatch?: Partial<PlayerOneConfig>;
  notes?: string[];
}): ProviderAuthResult {
  const email = params.email ?? undefined;
  const profilePrefix = params.profilePrefix ?? params.providerId;
  const profileId = `${profilePrefix}:${email ?? "default"}`;

  const credential: AuthProfileCredential = {
    type: "oauth",
    provider: params.providerId,
    access: params.access,
    ...(params.refresh ? { refresh: params.refresh } : {}),
    ...(Number.isFinite(params.expires) ? { expires: params.expires as number } : {}),
    ...(email ? { email } : {}),
    ...params.credentialExtra,
  } as AuthProfileCredential;

  return {
    profiles: [{ profileId, credential }],
    configPatch:
      params.configPatch ??
      (params.defaultModel
        ? ({
            agents: {
              defaults: {
                models: {
                  [params.defaultModel]: {},
                },
              },
            },
          } as Partial<PlayerOneConfig>)
        : undefined),
    ...(params.defaultModel ? { defaultModel: params.defaultModel } : {}),
    notes: params.notes,
  };
}
