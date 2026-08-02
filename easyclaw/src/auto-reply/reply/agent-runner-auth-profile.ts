import { resolveProviderScopedAuthProfile } from "../../agents/auth-profiles/provider-scope.js";
import type { FollowupRun } from "./queue.js";

export { resolveProviderScopedAuthProfile } from "../../agents/auth-profiles/provider-scope.js";

export function resolveRunAuthProfile(run: FollowupRun["run"], provider: string) {
  return resolveProviderScopedAuthProfile({
    provider,
    primaryProvider: run.provider,
    authProfileId: run.authProfileId,
    authProfileIdSource: run.authProfileIdSource,
  });
}
