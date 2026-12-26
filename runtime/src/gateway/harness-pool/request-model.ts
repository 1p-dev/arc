/**
 * The endpoint's safety net for a harness's key on the OpenAI surface (chat completions and Responses alike): a model
 * the endpoint does not serve, named by a harness session's key, is served as the model its session was started on
 * (`harnessSessionModelOfKey`), logged `evt=harness-model-mapped`, rather than answered 404. A harness behind the
 * endpoint is handed only served ids (the acpx plugin's `harness-endpoint.ts`), so this catches what it names all the
 * same: a release's own default, a background model its settings did not reach. Only on the provider the request
 * named, since the pool, its sticky account and its limits were opened for that one. A served id is served as named,
 * and any other key's 404 stands. A chat whose model was named with an account has that one as its own
 * (`HarnessCaller.named`), never the one it started on.
 *
 * A model the catalogue has moved to a successor is served as that successor first, when the endpoint serves it and
 * its row is no bigger than the session model's (no dearer, nor more powerful at an equal price), as a stored pin on
 * it is moved: the size the harness asked for, never a bigger model than the operator chose. A harness's own background calls name its
 * release's models, which no setting reaches: codex-acp's thread title asks for `gpt-5.6-luna` (a constant in its
 * TitleGenerator), and Codex's memory and approval-review calls name `gpt-5.6-luna` and `gpt-5.6-terra`. On roll 133 on
 * mai the title was served as the session's GPT-6.2 Sol, where the catalogue moves `gpt-5.6-luna` to `gpt-6-luna`.
 */

import { blendedPricePerMillion } from "../../catalog/catalogue-format.js";
import { curatedRowsForProvider, curatedSuccessor } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { harnessSessionModelOfKey } from "../../seat-keys/harness-session-registry.js";
import { parseProtocolProxyModel } from "../protocol-proxy-endpoints.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import type { ProtocolProxyModel } from "../protocol-proxy-inference.js";
import type { HarnessCaller } from "./caller.js";
import type { EffectiveHarnessPoolResult } from "./effective-pool.js";
import { logHarnessModelMapped, qualifyHarnessModel } from "./model-id.js";
import { type EndpointWire, refusalForReader } from "./no-account-why.js";
import { unservedEntryStop } from "./unserved-entry.js";
import { unservedModelStop } from "./unserved-model.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A `provider/model`'s blended list price and power grade from its row, each undefined where the row says none. */
function sizeOf(ref: string): { price?: number; power?: number } {
  const parsed = parseProtocolProxyModel(ref);
  const row = parsed && curatedRowsForProvider(parsed.provider).find((candidate) => candidate.id === parsed.model);
  return { price: row?.cost ? blendedPricePerMillion(row.cost) : undefined, power: row?.grades?.power };
}

/**
 * Whether `moved` is no bigger a model than `own`, by their rows: no dearer, and at an equal price (every row of a plan
 * surface costs nothing per token) no more powerful, so a plan's quota is not spent faster either. A fact a row does
 * not give holds nothing back.
 */
function noBiggerThan(moved: string, own: string): boolean {
  const [a, b] = [sizeOf(moved), sizeOf(own)];
  if (a.price !== undefined && b.price !== undefined && a.price !== b.price) {
    return a.price < b.price;
  }
  return a.power === undefined || b.power === undefined || a.power <= b.power;
}

type ResolveParams = {
  request: unknown;
  caller: HarnessCaller | undefined;
  keyId: string | undefined;
  cfg: PlayerOneConfig | undefined;
  /** What pays for a harness's chat, as the endpoint's first check read it (`api-key-policy.ts`). */
  effectivePool?: EffectiveHarnessPoolResult;
  /** The wire the request came in on; without it, the lookup's own answer stands for want of an account. */
  wire?: EndpointWire;
  resolve: (request: unknown) => Promise<ProtocolProxyModel>;
};

/**
 * `resolve` the request's model, falling back to the session's own for a harness's key the endpoint 404s. When neither
 * is served and its routing entry names an account, the request stops at that entry (`entry-account.ts`).
 */
export async function resolveHarnessRequestModel(params: ResolveParams): Promise<ProtocolProxyModel> {
  const asked = isRecord(params.request) ? String(params.request.model) : "";
  try {
    return await resolveOrOwn(params);
  } catch (error) {
    // The session's own model was put on the request when it was tried in the asked one's place.
    const tried = isRecord(params.request) ? String(params.request.model) : asked;
    const { caller, wire } = params;
    const chat = {
      caller,
      ...(params.effectivePool ? { effectivePool: params.effectivePool } : {}),
      ...(params.cfg ? { cfg: params.cfg } : {}),
    };
    const stop =
      unservedEntryStop({ error, asked, triedOwn: tried !== asked, ...chat }) ??
      (wire ? await unservedModelStop({ error, asked: tried, wire, ...chat }) : undefined) ??
      error;
    // A refusal (the provider switched off, the entry's account) says what to change, which not every reader may read.
    throw refusalForReader({ error: stop, ...chat });
  }
}

async function resolveOrOwn(params: ResolveParams): Promise<ProtocolProxyModel> {
  const { request, caller, keyId, cfg } = params;
  try {
    return await params.resolve(request);
  } catch (error) {
    const main = caller?.named ?? (caller?.harness && keyId ? harnessSessionModelOfKey(keyId) : undefined);
    const own = main
      ? main.provider
        ? `${main.provider}/${main.id}`
        : qualifyHarnessModel(main.id, caller, cfg)
      : undefined;
    const asked = isRecord(request) ? String(request.model) : "";
    const requested = parseProtocolProxyModel(asked);
    const sameProvider = own !== undefined && parseProtocolProxyModel(own)?.provider === requested?.provider;
    if (
      !(error instanceof ProtocolRequestError) ||
      error.status !== 404 ||
      !keyId ||
      !own ||
      !sameProvider ||
      own === asked ||
      !isRecord(request)
    ) {
      throw error;
    }
    const successor = requested ? curatedSuccessor(requested.provider, requested.model) : undefined;
    const moved = requested && successor ? `${requested.provider}/${successor}` : undefined;
    if (moved && moved !== asked && moved !== own && noBiggerThan(moved, own)) {
      request.model = moved;
      try {
        const served = await params.resolve(request);
        logHarnessModelMapped({ keyId, asked, served: moved });
        return served;
      } catch (movedError) {
        if (!(movedError instanceof ProtocolRequestError) || movedError.status !== 404) {
          throw movedError;
        }
      }
    }
    request.model = own;
    const served = await params.resolve(request);
    logHarnessModelMapped({ keyId, asked, served: own });
    return served;
  }
}
