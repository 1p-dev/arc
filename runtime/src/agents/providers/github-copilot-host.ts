import { PAID_EXTRA_METADATA_KEY } from "../../canon/billing-phrase.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { updateAuthProfileStoreWithLock } from "../auth-profiles/store.js";
import { COPILOT_DEFAULT_API_BASE_URL, readCopilotAccount } from "./github-copilot-api.js";
import {
  COPILOT_MODELS_METADATA_KEY,
  copilotModelsMetadataValue,
  copilotServedModelIds,
  readCopilotModels,
} from "./github-copilot-models.js";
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
 * made keeps the last host known for the token, else an individual plan's. Each read of a stored account also
 * refreshes its stored facts when they changed: whether usage past the plan bills (`PAID_EXTRA_METADATA_KEY`, so a
 * budget turned on since the connect is seen; security review of lane O, finding 2), and the models its plan is
 * served (`COPILOT_MODELS_METADATA_KEY`, from the host's model list, so a plan changed since is seen).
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
  /** Stores the account's facts where they differ; the auth store's locked writer unless a test gives one. */
  /** Undefined for a fact removes it. */
  recordFacts?: (params: {
    profileId: string;
    agentDir?: string;
    facts: Record<string, string | undefined>;
  }) => Promise<void>;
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
    const facts: Record<string, string | undefined> = {
      [PAID_EXTRA_METADATA_KEY]: read.account.paidExtra ? "on" : "off",
    };
    const models = await readCopilotModels({
      token,
      baseUrl: read.account.apiBaseUrl,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    });
    if (models.ok) {
      // A list Arc cannot apply the plan's rule to clears the stored answer, so every row is offered rather than none.
      const served = copilotServedModelIds(models.reply, read.account.sku);
      facts[COPILOT_MODELS_METADATA_KEY] = served ? copilotModelsMetadataValue(served) : undefined;
    }
    const record = deps.recordFacts ?? recordCopilotAccountFacts;
    await record({
      profileId: params.profileId,
      ...(params.agentDir ? { agentDir: params.agentDir } : {}),
      facts,
    }).catch((error: unknown) => {
      log.warn(
        `evt=copilot-account-facts-unrecorded profile=${params.profileId} error=${error instanceof Error ? error.name : "error"}`,
      );
    });
  }
  return { token, baseUrl: read.account.apiBaseUrl };
}

/** Writes an account's facts into its credential's metadata, only those that changed. */
export async function recordCopilotAccountFacts(params: {
  profileId: string;
  agentDir?: string;
  /** Undefined for a fact removes it. */
  facts: Record<string, string | undefined>;
}): Promise<void> {
  await updateAuthProfileStoreWithLock({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (store) => {
      const credential = store.profiles[params.profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
      const changed = Object.keys(params.facts).filter((key) => credential?.metadata?.[key] !== params.facts[key]);
      if (!credential || changed.length === 0) {
        return false;
      }
      const metadata: Record<string, string> = { ...credential.metadata };
      for (const [key, value] of Object.entries(params.facts)) {
        if (value === undefined) {
          delete metadata[key];
        } else {
          metadata[key] = value;
        }
      }
      credential.metadata = metadata;
      log.info(`evt=copilot-account-facts-changed profile=${params.profileId} facts=${changed.join(",")}`);
      return true;
    },
  });
}
