import { GITHUB_COPILOT_PROVIDER_ID } from "./github-copilot-api.js";
import { resolveCopilotApiBase } from "./github-copilot-host.js";

/**
 * The providers whose accounts Arc's endpoint serves only to a harness session whose own list holds the account,
 * never to an ordinary endpoint key: a person's GitHub Copilot plan is for their own use, through Arc's own agents and
 * harnesses, and an endpoint key handed to another app would share it, which GitHub's terms forbid (section H; security
 * review of lane O, finding 5).
 */
export const ENDPOINT_HARNESS_ONLY_PROVIDERS: ReadonlySet<string> = new Set([GITHUB_COPILOT_PROVIDER_ID]);

/** Whether Arc's endpoint may serve this provider's models to the calling key. */
export function endpointServesProvider(provider: string, caller: { harness: boolean }): boolean {
  return caller.harness || !ENDPOINT_HARNESS_ONLY_PROVIDERS.has(provider);
}

/**
 * What a provider needs read before a request on an account: for GitHub Copilot, the account's API host, which the
 * dispatch seam then sends to (`provider-dispatch.ts`). Throws when the provider refuses the account's credential.
 */
export async function prepareProviderDispatch(params: {
  provider: string;
  apiKey: string;
  profileId?: string;
  agentDir?: string;
}): Promise<void> {
  if (params.provider !== GITHUB_COPILOT_PROVIDER_ID) {
    return;
  }
  await resolveCopilotApiBase({
    githubToken: params.apiKey, // secret-scan-ok: runtime value, no literal
    ...(params.profileId ? { profileId: params.profileId } : {}),
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
  });
}
