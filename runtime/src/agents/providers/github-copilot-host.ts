import { PAID_EXTRA_METADATA_KEY } from "../../canon/billing-phrase.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { updateAuthProfileStoreWithLock } from "../auth-profiles/store.js";
import { COPILOT_DEFAULT_API_BASE_URL, readCopilotAccount } from "./github-copilot-api.js";
import {
  forgetCopilotHost,
  lastCopilotHost,
  rememberCopilotHost,
  rememberedCopilotHost,
} from "./github-copilot-request.js";

/**
 * The API host a GitHub token's Copilot requests go to, read from GitHub's account read and remembered per token for a
 * while (`github-copilot-request.ts`), so a turn does not wait on GitHub each time. The token itself is the bearer
 * there, unchanged: the older exchange for a short-lived Copilot token answers 404 for a fine-grained token (probed
 * 22 Nov 2026). Called before a dispatch, by the plugin's `prepareRuntimeAuth` for an agent's turn and by Arc's
 * endpoint (`gateway/protocol-proxy-inference.ts`).
 *
 * A token GitHub refuses fails the dispatch with a sentence naming Accounts, never the token; a read that could not be
 * made keeps the last host known for the token, else an individual plan's. Each read also refreshes the account's
 * stored answer to "does usage past the plan bill" (`PAID_EXTRA_METADATA_KEY`) when it changed, so a budget turned on
 * since the connect is seen (security review of lane O, finding 2).
 */

const log = createSubsystemLogger("providers/github-copilot");

export class CopilotTokenRefusedError extends Error {
  constructor(status: number | undefined) {
    super(
      `GitHub refused this token for Copilot${status ? ` (HTTP ${status})` : ""}. Connect GitHub Copilot again on Accounts with a fine-grained token that has the Copilot Requests permission.`,
    );
    this.name = "CopilotTokenRefusedError";
  }
}

export type CopilotHostDeps = {
  fetchFn?: typeof fetch;
  now?: () => number;
  /** Stores the account's paid-extra answer when it differs; the auth store's locked writer unless a test gives one. */
  recordPaidExtra?: (params: { profileId: string; agentDir?: string; paidExtra: boolean }) => Promise<void>;
};

export async function resolveCopilotApiBase(
  params: { githubToken: string; profileId?: string; agentDir?: string },
  deps: CopilotHostDeps = {},
): Promise<{ token: string; baseUrl: string }> {
  const token = params.githubToken.trim(); // secret-scan-ok: runtime value, no literal
  const now = (deps.now ?? Date.now)();
  const fresh = rememberedCopilotHost(token, now);
  if (fresh) {
    return { token, baseUrl: fresh };
  }
  const read = await readCopilotAccount({ token, ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}) });
  if (!read.ok) {
    if (read.refused) {
      forgetCopilotHost(token);
      throw new CopilotTokenRefusedError(read.status);
    }
    return { token, baseUrl: lastCopilotHost(token) ?? COPILOT_DEFAULT_API_BASE_URL };
  }
  rememberCopilotHost(token, read.account.apiBaseUrl, now);
  if (params.profileId) {
    const record = deps.recordPaidExtra ?? recordPaidExtra;
    await record({
      profileId: params.profileId,
      ...(params.agentDir ? { agentDir: params.agentDir } : {}),
      paidExtra: read.account.paidExtra,
    }).catch((error: unknown) => {
      log.warn(
        `evt=copilot-paid-extra-unrecorded profile=${params.profileId} error=${error instanceof Error ? error.name : "error"}`,
      );
    });
  }
  return { token, baseUrl: read.account.apiBaseUrl };
}

/** Writes the account's paid-extra answer into its credential's metadata, only when it changed. */
async function recordPaidExtra(params: { profileId: string; agentDir?: string; paidExtra: boolean }): Promise<void> {
  const value = params.paidExtra ? "on" : "off";
  await updateAuthProfileStoreWithLock({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (store) => {
      const credential = store.profiles[params.profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
      if (!credential || credential.metadata?.[PAID_EXTRA_METADATA_KEY] === value) {
        return false;
      }
      credential.metadata = { ...credential.metadata, [PAID_EXTRA_METADATA_KEY]: value };
      log.info(`evt=copilot-paid-extra-changed profile=${params.profileId} paidExtra=${value}`);
      return true;
    },
  });
}
