import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import type { RoutingKind } from "../../canon/routing-kinds.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PurposeLists } from "./model-purpose-lists.js";
import type { ModelPurposesPayload } from "./model-purposes.js";

/**
 * Where a provider comes in each kind's order, for an account's Used for row
 * ("First choice"): the order is the kind resolver's, as `models.purposes`
 * answers it for every kind's page, read here rather than built again. A
 * kind's order lists models (or providers) in the order a call tries them;
 * a provider's place is where its first row stands among the providers of the
 * upper list, 1 first.
 *
 * The page reads one account at a time, so the providers' orders are read once
 * and kept for a moment: every account of one page load reads the same answer.
 * A write to an account's place forgets them, so the next read is fresh.
 */

const log = createSubsystemLogger("gateway/providers");

/** Where each kind's lists are in the `models.purposes` answer. Chat's order is a chain of models, not of accounts. */
const LISTS_OF_KIND: Partial<Record<RoutingKind, (payload: ModelPurposesPayload) => PurposeLists | undefined>> = {
  judgement: (payload) => payload.purposes.judgement?.lists,
  "web-search": (payload) => payload.purposes["web-search"]?.lists,
  "image-generation": (payload) => payload.purposes["image-generation"]?.lists,
  "image-description": (payload) => payload.purposes["image-description"]?.lists,
  "video-description": (payload) => payload.purposes["video-description"]?.lists,
  transcription: (payload) => payload.purposes.transcription?.lists,
  "spoken-replies": (payload) => payload.purposes.speech?.lists,
  "live-voice": (payload) => payload.liveVoice?.lists,
  // Realtime, a call's own list, drawn on the realtime-voice purpose.
  realtime: (payload) => payload.purposes["realtime-voice"]?.lists,
  // Listening on calls, a call's own list, drawn on the realtime-transcription purpose.
  "call-listening": (payload) => payload.purposes["realtime-transcription"]?.lists,
  embedding: (payload) => payload.purposes.embedding?.lists,
  "pdf-reading": (payload) => payload.pdfReading?.lists,
};

const KEEP_MS = 1_000;
let kept: { at: number; orders: Map<RoutingKind, string[]> } | undefined;
let inFlight: Promise<Map<RoutingKind, string[]>> | undefined;
let epoch = 0;

/** Each kind's providers, in the order its upper list tries them, each once. */
export function providerOrdersOfKinds(payload: ModelPurposesPayload): Map<RoutingKind, string[]> {
  const orders = new Map<RoutingKind, string[]>();
  for (const [kind, listsOf] of Object.entries(LISTS_OF_KIND) as Array<
    [RoutingKind, (p: ModelPurposesPayload) => PurposeLists | undefined]
  >) {
    const lists = listsOf(payload);
    if (!lists) {
      continue;
    }
    const providers: string[] = [];
    for (const row of lists.routable) {
      const provider = normalizeProviderIdForAuth(row.provider);
      if (!providers.includes(provider)) {
        providers.push(provider);
      }
    }
    orders.set(kind, providers);
  }
  return orders;
}

/**
 * The kinds' provider orders, read once a moment; none when the answer cannot be
 * read. `models.purposes`' builder is loaded when first asked, so a module that
 * reads an account's place does not carry every kind's chooser in its imports.
 */
export async function currentProviderOrders(
  deps: { now?: number; read?: () => ModelPurposesPayload | Promise<ModelPurposesPayload> } = {},
): Promise<Map<RoutingKind, string[]>> {
  const now = deps.now ?? Date.now();
  if (kept && now - kept.at < KEEP_MS) {
    return kept.orders;
  }
  if (inFlight) {
    return inFlight;
  }
  const myEpoch = epoch;
  let settled = false;
  let run: Promise<Map<RoutingKind, string[]>> | undefined;
  run = (async (): Promise<Map<RoutingKind, string[]>> => {
    try {
      const read = deps.read ?? (async () => (await import("./model-purposes.js")).modelPurposesPayload());
      const orders = providerOrdersOfKinds(await read());
      if (epoch === myEpoch) {
        kept = { at: now, orders };
      }
      return orders;
    } catch (err) {
      // No position is said rather than a wrong one; the Used for rows stand without it.
      log.debug(`evt=used_for_positions_unread error=${String(err)}`);
      return new Map();
    } finally {
      settled = true;
      if (inFlight && inFlight === run) {
        inFlight = undefined;
      }
    }
  })();
  if (!settled) {
    inFlight = run;
  }
  return run;
}

/** After a write to an account's place: the next read builds the orders again. */
export function forgetProviderOrders(): void {
  epoch += 1;
  kept = undefined;
  inFlight = undefined;
}

/** Where `provider` comes in `kind`'s order, 1 first; undefined when it is not in its upper list or the kind has none. */
export function providerPosition(
  orders: Map<RoutingKind, string[]>,
  kind: RoutingKind,
  provider: string,
): number | undefined {
  const index = orders.get(kind)?.indexOf(normalizeProviderIdForAuth(provider)) ?? -1;
  return index >= 0 ? index + 1 : undefined;
}
