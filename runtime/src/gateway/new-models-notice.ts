import { accountUsedFor, profileIdsOfProvider } from "../agents/auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { isOperatorDisableActive } from "../canon/availability.js";
import { BILLING_PHRASE_LABELS, type BillingPhrase } from "../canon/billing-phrase.js";
import { playerOneStatePath } from "../canon/paths.js";
import { providerConsumerLabel } from "../canon/provider-account-subject.js";
import type { RoutingKind } from "../canon/routing-kinds.js";
import { currentCatalogue } from "../catalog/catalogue-holder.js";
import {
  cancelOperatorRequestByDedupeKey,
  type NotifyOpenChatParams,
  notifyOpenChat,
} from "../channels/operator/registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { readJsonFile, writeJsonAtomic } from "../infra/json-files.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { type CatalogueModel, catalogueModelsByProvider } from "./new-models-catalogue.js";

/**
 * One notice when a provider's catalogue brings new models to an account used
 * automatically (the routing experience, section 05: "a model nobody touched
 * follows its account, and so does a model the provider adds later, with one
 * notice that names the new models").
 *
 * A new model has no switch of its own, so it follows its account: where the
 * account is used automatically for a kind the model serves, Player One may now
 * pick it by itself. The operator hears that once for each catalogue change,
 * in the bell, on the pattern of the routable-keys and re-add notices: one
 * notice under its own dedupe key, whose button opens a chat with the main
 * agent. Nothing is switched by it.
 *
 * What the instance has seen is kept in the state directory: the newest
 * catalogue revision checked and every model id seen for each provider, which
 * only grows, so a catalogue in hand that is older than one seen (a cache
 * cleared, an older image) names nothing, and a model seen once is never new
 * again. The first check on an instance records what is there and names
 * nothing, and so does a check of the revision already seen: a model that
 * shows up without a new revision (a code change in how rows are read) is
 * recorded quietly, so the next revision, whatever it brings, never names it.
 * It runs after the boot settles and after each catalogue refresh that
 * changes the catalogue, one at a time, and never throws.
 */

export const NEW_MODELS_DEDUPE_KEY = "models:new-on-automatic-accounts";

/** How long the boot settles before the check (the bell and the credential store are in place). */
export const NEW_MODELS_CHECK_DELAY_MS = 30_000;

/** At most this many models are named in the bell; the rest are counted. */
const NAMED_IN_MESSAGE = 6;

export type NewModelsRecord = {
  version: 1;
  /** The newest catalogue revision checked. */
  revision: number;
  /** Every model id seen for each provider, sorted. */
  known: Record<string, string[]>;
  /** When the notice for `revision` was raised: written before the bell rings, so a change never rings twice. */
  raisedAt?: number;
  requestId?: string;
};

/** A new model on an account used automatically for at least one kind it serves. */
export type NewAutomaticModel = {
  provider: string;
  id: string;
  name: string;
  /** The kinds it serves that an account of its provider is used automatically for. */
  kinds: RoutingKind[];
  /** How it bills there: the phrase of the first account used automatically for one of those kinds. */
  billing: BillingPhrase;
};

/** For one provider, each kind an account is used automatically for, and how the first such account bills. */
export type AutomaticKinds = ReadonlyMap<RoutingKind, BillingPhrase>;

export type NewModelsDecision = {
  /** The record to write: undefined when nothing changed. */
  record?: NewModelsRecord;
  announce: NewAutomaticModel[];
};

/**
 * What a check does, decided from the record, the catalogue in hand and each
 * provider's automatic kinds. Pure: the effects are the runner's.
 */
export function decideNewModels(inputs: {
  record: NewModelsRecord | undefined;
  revision: number;
  catalogue: ReadonlyMap<string, readonly CatalogueModel[]>;
  automaticKinds: (provider: string) => AutomaticKinds;
}): NewModelsDecision {
  const { record, revision, catalogue } = inputs;
  if (record && revision < record.revision) {
    return { announce: [] };
  }
  // The revision already checked: whatever shows up now is recorded quietly.
  const quiet = !record || revision === record.revision;
  const known: Record<string, string[]> = { ...record?.known };
  const announce: NewAutomaticModel[] = [];
  let grew = false;
  for (const [provider, models] of catalogue) {
    const seen = new Set(known[provider] ?? []);
    const automatic = quiet ? new Map<RoutingKind, BillingPhrase>() : inputs.automaticKinds(provider);
    for (const model of models) {
      if (seen.has(model.id)) {
        continue;
      }
      seen.add(model.id);
      grew = true;
      const kinds = model.kinds.filter((kind) => automatic.has(kind));
      const billing = kinds.length > 0 ? automatic.get(kinds[0]) : undefined;
      if (billing) {
        announce.push({ provider, id: model.id, name: model.name, kinds, billing });
      }
    }
    known[provider] = [...seen].toSorted();
  }
  if (record && revision === record.revision) {
    return grew ? { record: { ...record, known }, announce: [] } : { announce: [] };
  }
  return {
    record: { version: 1, revision, known, ...(record?.requestId ? { requestId: record.requestId } : {}) },
    announce,
  };
}

/** Each kind a provider's accounts are used automatically for, from the credential store in hand. */
export function automaticKindsOf(store: AuthProfileStore, provider: string, now: number): AutomaticKinds {
  const kinds = new Map<RoutingKind, BillingPhrase>();
  for (const profileId of profileIdsOfProvider(store, provider)) {
    if (isOperatorDisableActive(store.operatorDisabled?.[profileId], now)) {
      continue;
    }
    for (const row of accountUsedFor({ store, profileId, now }) ?? []) {
      if (kinds.has(row.kind)) {
        continue;
      }
      if (row.planInUse) {
        // The key is on for this plan's models only, which it does not bill for.
        if (row.planInUse.provider === provider.trim().toLowerCase()) {
          kinds.set(row.kind, "in_your_plan");
        }
      } else if (row.routable) {
        kinds.set(row.kind, row.phrase);
      }
    }
  }
  return kinds;
}

/** The bell's sentence: which new models Player One may now pick by itself, where, how each bills, and the way out. */
export function newModelsMessage(models: readonly NewAutomaticModel[]): string {
  const named = models
    .slice(0, NAMED_IN_MESSAGE)
    .map(
      (model) => `${model.name} on ${providerConsumerLabel(model.provider)} (${BILLING_PHRASE_LABELS[model.billing]})`,
    );
  const rest = models.length - named.length;
  const list = rest > 0 ? `${named.join(", ")} and ${rest} more` : joinAnd(named);
  const one = models.length === 1;
  return (
    `New ${one ? "model" : "models"} arrived on accounts Arc uses by itself: ${list}. ` +
    `Arc may now pick ${one ? "it" : "them"} like the account's other models. ` +
    `To keep ${one ? "it" : "one"} out, switch it off on its kind's page, such as Routing & Models → Chat & Rules for chat.`
  );
}

/** The chat's first message, sent hidden: the operator's press is the question, and nothing is to be changed. */
export function newModelsPrompt(models: readonly NewAutomaticModel[]): string {
  return [
    "I pressed Ask about them on the notice about new models on accounts Arc uses by itself.",
    "For each model below, use the models tool to tell me in one line what it is good for and how it bills, then say in one sentence where I can switch one off if I want to. Change nothing unless I ask.",
    "",
    "Models:",
    ...models.map((model) => `- ${model.provider}/${model.id}: ${model.kinds.join(", ")}`),
  ].join("\n");
}

function joinAnd(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

export type NewModelsDeps = {
  now: () => number;
  revision: () => number;
  catalogue: () => ReadonlyMap<string, readonly CatalogueModel[]>;
  automaticKinds: () => (provider: string) => AutomaticKinds;
  readRecord: () => Promise<NewModelsRecord | undefined>;
  writeRecord: (record: NewModelsRecord) => Promise<void>;
  notify: (params: NotifyOpenChatParams) => Promise<{ requestId: string }>;
  cancel: (dedupeKey: string, reason: string) => Promise<void>;
};

const log = createSubsystemLogger("gateway/new-models-notice");

const RECORD_FILE = "new-models-notice.json";

/** The record on disk, read as unknown: a hand-edited or half-written file reads as none, which names nothing. */
export function parseNewModelsRecord(value: unknown): NewModelsRecord | undefined {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  if (!raw || typeof raw.revision !== "number" || !raw.known || typeof raw.known !== "object") {
    return undefined;
  }
  const known: Record<string, string[]> = {};
  for (const [provider, ids] of Object.entries(raw.known as Record<string, unknown>)) {
    if (Array.isArray(ids)) {
      known[provider] = ids.filter((id): id is string => typeof id === "string");
    }
  }
  return {
    version: 1,
    revision: raw.revision,
    known,
    ...(typeof raw.raisedAt === "number" ? { raisedAt: raw.raisedAt } : {}),
    ...(typeof raw.requestId === "string" ? { requestId: raw.requestId } : {}),
  };
}

function productionDeps(): NewModelsDeps {
  const file = playerOneStatePath(RECORD_FILE);
  return {
    now: () => Date.now(),
    revision: () => currentCatalogue().revision,
    catalogue: catalogueModelsByProvider,
    automaticKinds: () => {
      const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      const now = Date.now();
      return (provider) => automaticKindsOf(store, provider, now);
    },
    readRecord: async () => parseNewModelsRecord(await readJsonFile<unknown>(file)),
    writeRecord: (record) => writeJsonAtomic(file, record, { trailingNewline: true }),
    notify: (params) => notifyOpenChat(params),
    cancel: async (dedupeKey, reason) => {
      await cancelOperatorRequestByDedupeKey({ dedupeKey, reason });
    },
  };
}

async function checkNewModels(deps: NewModelsDeps): Promise<void> {
  try {
    const previous = await deps.readRecord();
    const decision = decideNewModels({
      record: previous,
      revision: deps.revision(),
      catalogue: deps.catalogue(),
      automaticKinds: deps.automaticKinds(),
    });
    if (!decision.record) {
      return;
    }
    if (decision.announce.length === 0) {
      await deps.writeRecord(decision.record);
      return;
    }
    // One notice in the bell: an older copy nobody opened gives way to this one.
    await deps.cancel(NEW_MODELS_DEDUPE_KEY, "superseded");
    // Raised once, as every upgrade notice is (engram 2026-11-14, upgrade notices raised once): the change is
    // marked raised before the bell rings, so a crash after the mark costs this notice and never rings it twice.
    const raised: NewModelsRecord = { ...decision.record, raisedAt: deps.now() };
    await deps.writeRecord(raised);
    let requestId: string;
    try {
      ({ requestId } = await deps.notify({
        message: newModelsMessage(decision.announce),
        buttonLabel: "Ask about them",
        prompt: newModelsPrompt(decision.announce),
        hidden: true,
        urgency: "fyi",
        dedupeKey: NEW_MODELS_DEDUPE_KEY,
        source: { kind: "agent", agentId: "system" },
      }));
    } catch (err) {
      // A bell that throws showed nothing: the mark is rolled back, so the next check tells this change.
      if (previous) {
        await deps.writeRecord(previous);
      }
      throw err;
    }
    await deps.writeRecord({ ...raised, requestId });
    log.info(`evt=new_models_announced revision=${decision.record.revision} models=${decision.announce.length}`);
  } catch (err) {
    log.warn(`evt=new_models_check_failed error=${formatErrorMessage(err)}`);
  }
}

/** One check at a time: the boot's and a refresh's never both read the same record. */
let running: Promise<void> = Promise.resolve();

/** Check the catalogue in hand against what the instance has seen, and ring once for new models it may now pick. */
export function runNewModelsCheck(deps: NewModelsDeps = productionDeps()): Promise<void> {
  running = running.then(() => checkNewModels(deps));
  return running;
}
