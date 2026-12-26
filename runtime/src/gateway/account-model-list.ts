/**
 * Whether an account's own model list names a model: `GET /v1/models` at the provider's own service, with the credential
 * and headers the account's calls already carry. It runs no model.
 *
 * It is evidence for the default-move offer alone (`default-model-move.ts`): a direct Claude account has no router to
 * list its models, and one that never called a new model has no served call to go by. It is kept out of
 * `canon/model-account-refusal.ts`, because a model an account lists can still be refused to it.
 *
 * Anthropic documents the list for an API key. For a Claude sign-in it documents nothing: a refusal there, like any
 * answer that can't be read, is no evidence.
 *
 * Each account is asked at most once a day, across restarts, and one that says yes ends the round.
 */

import { resolveApiKeyForProfile } from "../agents/auth-profiles.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../agents/auth-profiles/virtual-account-fields.js";
import { resolveModelAsync } from "../agents/pi-embedded-runner/model.js";
import { assertSignInDestination } from "../agents/providers/sign-in-destination.js";
import { readModelListReads, writeModelListReads } from "../agents/routing/store.js";
import { isModelNotFoundForAccount, isModelRefusedByAccount } from "../canon/model-account-refusal.js";
import type { PlayerOneConfig } from "../config/config.js";
import { withTimeout } from "../infra/timeout.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveProviderMessagesForward } from "../plugins/provider-runtime.js";

const log = createSubsystemLogger("gateway/account-model-list");

const READ_EVERY_MS = 24 * 60 * 60_000;
const READ_TIMEOUT_MS = 15_000;

/** The list as the account's connection answers it, or undefined when it isn't one this can read. Throws on a failure. */
async function readModelIds(params: {
  cfg: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  modelId: string;
  profileId: string;
}): Promise<string[] | undefined> {
  const { cfg, store, provider, modelId, profileId } = params;
  const { model } = await resolveModelAsync(provider, modelId, undefined, cfg);
  if (model?.api !== "anthropic-messages" || !model.baseUrl) {
    return undefined;
  }
  // The address rule a chat asks for a sign-in, held here for a key too: an address the config names otherwise is sent
  // nothing. Asked first, so that a sign-in that may not go is not refreshed either.
  assertSignInDestination(model, "oauth");
  const access = await resolveApiKeyForProfile({ cfg, store, profileId });
  if (!access?.apiKey) {
    return undefined;
  }
  const base: Record<string, string> = { accept: "application/json", "anthropic-version": "2023-06-01" };
  for (const [name, value] of Object.entries(model.headers ?? {})) {
    if (typeof value === "string") {
      base[name.toLowerCase()] = value;
    }
  }
  const own = resolveProviderMessagesForward({ provider, api: model.api, model, config: cfg })?.requestHeaders?.({
    model,
    credential: access.apiKey, // secret-scan-ok: handed to the provider's hook, never logged
    route: "messages",
    headers: base,
    callerHeaders: {},
  });
  const headers: Record<string, string> = { ...base, ...own?.headers };
  if (own?.authHeader === "authorization-bearer") {
    headers.authorization = `Bearer ${access.apiKey}`;
    // Never two credentials on one request, as on a call; the config refuses a key among a provider's headers already.
    delete headers["x-api-key"];
  } else {
    headers["x-api-key"] = access.apiKey;
  }
  const url = `${model.baseUrl.replace(/\/+$/u, "")}/v1/models?limit=1000`;
  return await withTimeout(
    async (signal) => {
      // Never followed: the credential goes only to the provider's own service.
      const response = await fetch(url, { headers, redirect: "manual", signal });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`status ${response.status}`);
      }
      const body = (await response.json()) as { data?: unknown } | null;
      if (!Array.isArray(body?.data)) {
        throw new Error("not a model list");
      }
      return body.data.flatMap((row: { id?: unknown } | null) => (typeof row?.id === "string" ? [row.id] : []));
    },
    { timeoutMs: READ_TIMEOUT_MS, label: "the account's model list" },
  );
}

/** Whether one of these accounts lists the model, by today's reading of each or a new one. Never throws. */
export async function anAccountListsModel(params: {
  cfg: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  modelId: string;
  profileIds: readonly string[];
}): Promise<boolean> {
  const { store, provider, modelId } = params;
  // A router's synced account answers by its router's list, which Arc holds already.
  const asked = params.profileIds.filter((profileId) => {
    const credential = store.profiles[profileId];
    const ref = { provider, modelId, profileId };
    return (
      credential &&
      !isVirtualAccountCredential(credential) &&
      !isModelRefusedByAccount(ref) &&
      !isModelNotFoundForAccount(ref)
    );
  });
  const now = Date.now();
  const reads = readModelListReads(modelId);
  const readToday = (profileId: string) => {
    const read = reads[profileId];
    return read !== undefined && read.at <= now && now - read.at < READ_EVERY_MS ? read : undefined;
  };
  if (asked.some((profileId) => readToday(profileId)?.lists)) {
    return true;
  }
  for (const profileId of asked) {
    if (readToday(profileId)) {
      continue;
    }
    try {
      // Written before the request goes out, so a restart in the middle doesn't ask again today.
      reads[profileId] = { at: now, lists: false };
      writeModelListReads(modelId, reads);
      const ids = await readModelIds({ ...params, profileId });
      if (ids?.some((id) => id.toLowerCase() === modelId.toLowerCase())) {
        reads[profileId] = { at: now, lists: true };
        writeModelListReads(modelId, reads);
        return true;
      }
    } catch (err) {
      // The name of what went wrong only: an answer's text can carry the account's details.
      const reason = err instanceof Error && /^status \d+$/u.test(err.message) ? err.message : "unreadable";
      log.info(`evt=account_model_list_unread provider=${provider} reason="${reason}"`);
    }
  }
  return false;
}
