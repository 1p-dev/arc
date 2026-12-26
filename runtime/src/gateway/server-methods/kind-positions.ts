import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { accountUseOf, type RoutingKind } from "../../canon/routing-kinds.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PurposeListRow, PurposeLists } from "./model-purpose-lists.js";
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

/** A kind's providers, each once. */
export type KindProviders = {
  /** Those of the upper list, in the order it tries them. */
  automatic: string[];
  /** Those with no row in the upper list and a row the operator switched off, or set to only when picked. */
  switchedOff: string[];
  /** The rows of the upper list by their key, for a kind that lists models, without those the operator ignored. */
  automaticModels?: string[];
};

const KEEP_MS = 1_000;
let kept: { at: number; orders: Map<RoutingKind, KindProviders> } | undefined;
let inFlight: Promise<Map<RoutingKind, KindProviders>> | undefined;
let epoch = 0;

/** The providers of these rows by their catalogue id, whatever name the kind's setting has for them, each once. */
function providersOf(rows: readonly PurposeListRow[]): string[] {
  return [...new Set(rows.map((row) => normalizeProviderIdForAuth(row.provider)))];
}

/** Each kind's providers, as its page's lists have them. */
export function providerOrdersOfKinds(payload: ModelPurposesPayload): Map<RoutingKind, KindProviders> {
  const orders = new Map<RoutingKind, KindProviders>();
  for (const [kind, listsOf] of Object.entries(LISTS_OF_KIND) as Array<
    [RoutingKind, (p: ModelPurposesPayload) => PurposeLists | undefined]
  >) {
    const lists = listsOf(payload);
    if (!lists) {
      continue;
    }
    const automatic = providersOf(lists.routable);
    const switched = [...lists.notRoutable, ...lists.off].filter(
      (row) => row.switch === "never" || row.switch === "off",
    );
    orders.set(kind, {
      automatic,
      switchedOff: providersOf(switched).filter((provider) => !automatic.includes(provider)),
      automaticModels: lists.routable.filter((row) => row.ignored !== true).map((row) => row.key),
    });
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
): Promise<Map<RoutingKind, KindProviders>> {
  const now = deps.now ?? Date.now();
  if (kept && now - kept.at < KEEP_MS) {
    return kept.orders;
  }
  if (inFlight) {
    return inFlight;
  }
  const myEpoch = epoch;
  let settled = false;
  let run: Promise<Map<RoutingKind, KindProviders>> | undefined;
  run = (async (): Promise<Map<RoutingKind, KindProviders>> => {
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
  orders: Map<RoutingKind, KindProviders>,
  kind: RoutingKind,
  provider: string,
): number | undefined {
  const index = orders.get(kind)?.automatic.indexOf(normalizeProviderIdForAuth(provider)) ?? -1;
  return index >= 0 ? index + 1 : undefined;
}

/**
 * Whether the operator's switches leave nothing of `provider` used automatically for an account's use. Every list the
 * use covers is asked, since Live calls also covers a call's listening and realtime lists: a model still automatic in
 * one of them keeps the use automatic. False when the lists could not be read.
 */
export function providerModelsOff(
  orders: Map<RoutingKind, KindProviders>,
  use: RoutingKind,
  provider: string,
): boolean {
  const wanted = normalizeProviderIdForAuth(provider);
  const lists = [...orders].filter(([kind]) => accountUseOf(kind) === use).map(([, providers]) => providers);
  return (
    lists.some((providers) => providers.switchedOff.includes(wanted)) &&
    !lists.some((providers) => providers.automatic.includes(wanted))
  );
}
