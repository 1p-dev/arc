import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import {
  COPILOT_MODELS_METADATA_KEY,
  COPILOT_REQUEST_HEADERS,
  errorClassOf,
  GITHUB_COPILOT_PROVIDER_ID,
} from "./github-copilot-api.js";

const log = createSubsystemLogger("providers/github-copilot");

/**
 * Which of GitHub Copilot's models an account's plan serves through the API, from GitHub's own answers (Frank's live
 * bug on host.example.com, 22 Nov 2026: main on Copilot Free was sent Claude Sonnet 5.5, then Gemini 4 Argon, and GitHub
 * answered "The requested model is not supported" and "model_not_supported").
 *
 * The model list (`GET {api}/models` with the token and `COPILOT_REQUEST_HEADERS`) names every model for every plan,
 * each with `policy.state` (the account's own: `enabled` when its plan and its Copilot settings let it use the model)
 * and `billing.restricted_to` (the plans it is for). The account read names the plan (`access_type_sku`). Read on a
 * Copilot Free account on 22 Nov 2026, seven models were `enabled`, but the API answered only GPT-4.1, the one of them
 * that draws no AI credits: Free reaches its others only through auto selection in GitHub's own apps. So a model is
 * served when it is enabled for the account, its plan is among those it is restricted to (where Arc can name the
 * plan), and, on Free, it draws no credits.
 */

export { COPILOT_MODELS_METADATA_KEY } from "./github-copilot-api.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * The version of GitHub's model list Arc reads. Without one the list carries no `billing` at all (live on host.example.com, 22
 * Nov 2026: every model then read as priced, so Copilot Free was served none); `2026-06-01` carries the plans each
 * model is restricted to and its prices per tier under `token_prices.default`, as the recorded fixture does. Older
 * versions carry other shapes, and later dates are refused as invalid.
 */
export const COPILOT_MODELS_API_VERSION = "2026-06-01";

/** Whether GitHub's plan name is Copilot Free (`free_limited_copilot`, read 22 Nov 2026). */
export function isCopilotFreePlan(sku: string | undefined): boolean {
  return typeof sku === "string" && sku.trim().toLowerCase().startsWith("free");
}

/** A model whose default tier prices input and output at no credits (GPT-4.1 on 22 Nov 2026). */
function drawsNoCredits(billing: Record<string, unknown> | undefined): boolean {
  const prices = record(record(billing?.token_prices)?.default);
  return prices?.input_price === 0 && prices.output_price === 0;
}

/** Why GitHub's model list gave no answer Arc stores: no list, or no billing to apply the plan's rule with. */
export type CopilotServedModelsUnread = "model_list" | "billing" | "served_models";

/**
 * The ids GitHub's model list serves an account on the plan its account read names, sorted, or why there is no answer
 * to store. An answer of none while the list enables models for the account is never stored (an empty list would
 * offer the account nothing): live on host.example.com on 22 Nov 2026 the list came without its billing block, every model
 * read as priced, and Copilot Free was served nothing. With no answer every row is offered, as for an account
 * connected before Arc read one.
 */
export function readCopilotServedModels(
  reply: unknown,
  sku: string | undefined,
): { ok: true; ids: string[] } | { ok: false; missing: CopilotServedModelsUnread } {
  const list = record(reply)?.data;
  if (!Array.isArray(list)) {
    return { ok: false, missing: "model_list" };
  }
  const free = isCopilotFreePlan(sku);
  const served = new Set<string>();
  let enabled = 0;
  let priced = 0;
  for (const entry of list) {
    const model = record(entry);
    const id = typeof model?.id === "string" ? model.id.trim() : "";
    if (!id || record(model?.policy)?.state !== "enabled") {
      continue;
    }
    enabled += 1;
    const billing = record(model?.billing);
    if (record(record(billing?.token_prices)?.default)) {
      priced += 1;
    }
    const restrictedTo = billing?.restricted_to;
    if (free && Array.isArray(restrictedTo) && !restrictedTo.includes("free")) {
      continue;
    }
    if (free && !drawsNoCredits(billing)) {
      continue;
    }
    served.add(id);
  }
  if (served.size === 0 && enabled > 0) {
    return { ok: false, missing: free && priced === 0 ? "billing" : "served_models" };
  }
  return { ok: true, ids: [...served].toSorted() };
}

/** The served ids to store, or undefined (store none, offer every row), logging why once per read. */
export function copilotServedModelIds(reply: unknown, sku: string | undefined): string[] | undefined {
  const read = readCopilotServedModels(reply, sku);
  if (!read.ok) {
    log.warn(
      `evt=copilot-served-models-unread missing=${read.missing} plan=${isCopilotFreePlan(sku) ? "free" : "paid"}`,
    );
    return undefined;
  }
  return read.ids;
}

export type CopilotModelsRead =
  | { ok: true; reply: unknown }
  /** `refused`: the host answered no for this token (400, 401, 403). Otherwise it could not be asked. */
  | { ok: false; refused: boolean; status?: number; message: string };

/**
 * GitHub's model list for a token, as Arc's requests reach the host. Never throws, follows no redirect, and names a
 * failure by its HTTP status or its error's class only, never a message a runtime may fill with the request's headers.
 */
export async function readCopilotModels(params: {
  token: string;
  baseUrl: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): Promise<CopilotModelsRead> {
  const fetchFn = params.fetchFn ?? fetch;
  try {
    const response = await fetchFn(`${params.baseUrl}/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${params.token}`,
        Accept: "application/json",
        ...COPILOT_REQUEST_HEADERS,
        "X-GitHub-Api-Version": COPILOT_MODELS_API_VERSION,
      },
      redirect: "error",
      signal: AbortSignal.timeout(params.timeoutMs ?? 8000),
    });
    if (!response.ok) {
      // 400 is how the host refuses a token it does not take ("Personal Access Tokens are not supported ...").
      const refused = response.status === 400 || response.status === 401 || response.status === 403;
      return { ok: false, refused, status: response.status, message: `HTTP ${response.status}` };
    }
    // An answer that is not JSON still accepted the token; it only names no models.
    return { ok: true, reply: await response.json().catch(() => undefined) };
  } catch (error) {
    return { ok: false, refused: false, message: errorClassOf(error) };
  }
}

/** The metadata value for a set of served ids. */
export function copilotModelsMetadataValue(ids: readonly string[]): string {
  return ids.join(",");
}

/**
 * The models the connected GitHub Copilot accounts are served, all accounts together; undefined while no account has
 * GitHub's answer stored (one connected before Arc read it), so nothing is held back on a guess.
 */
export function copilotServedModels(store: AuthProfileStore | undefined): ReadonlySet<string> | undefined {
  let served: Set<string> | undefined;
  for (const credential of Object.values(store?.profiles ?? {})) {
    if (normalizeProviderIdForAuth(credential.provider ?? "") !== GITHUB_COPILOT_PROVIDER_ID) {
      continue;
    }
    const stored = credential.metadata?.[COPILOT_MODELS_METADATA_KEY];
    if (typeof stored !== "string") {
      continue;
    }
    served ??= new Set();
    for (const id of stored.split(",")) {
      if (id.trim()) {
        served.add(id.trim());
      }
    }
  }
  return served;
}

/** Whether a GitHub Copilot model may be offered and sent: served to a connected account, or nothing known yet. */
export function copilotModelServed(modelId: string, served: ReadonlySet<string> | undefined): boolean {
  return served === undefined || served.has(modelId.trim());
}

/**
 * Whether the connected accounts serve a provider's model: GitHub Copilot's from its accounts' stored answers (served,
 * or nothing known yet); every other provider's, yes. The one question a chat model, a kind's row and a pin all ask.
 */
export function accountsServeModel(store: AuthProfileStore | undefined, provider: string, modelId: string): boolean {
  if (normalizeProviderIdForAuth(provider) !== GITHUB_COPILOT_PROVIDER_ID) {
    return true;
  }
  return copilotModelServed(modelId, copilotServedModels(store));
}

function nameOf(id: string): string {
  return curatedRowsForProvider(GITHUB_COPILOT_PROVIDER_ID).find((row) => row.id === id)?.name ?? id;
}

/** The sentence a turn pinned to a Copilot model the account is not served gets, before any request is made. */
export function copilotModelRefusal(modelId: string, served: ReadonlySet<string>): string {
  const offered = curatedRowsForProvider(GITHUB_COPILOT_PROVIDER_ID)
    .filter((row) => served.has(row.id))
    .map((row) => row.name);
  const serves =
    offered.length > 0
      ? `It serves ${offered.join(", ")}: pick one of those, or a model on another account.`
      : "It serves none of the models Arc lists for GitHub Copilot: pick a model on another account.";
  return `GitHub Copilot does not serve ${nameOf(modelId)} to the connected account: its plan, or the models turned on in its Copilot settings, leave it out. ${serves}`;
}
