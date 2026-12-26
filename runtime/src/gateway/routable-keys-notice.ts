import { randomUUID } from "node:crypto";
import { accountKindForCredential } from "../agents/account-plan-predicate.js";
import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { setAccountPlace } from "../agents/auth-profiles/account-place.js";
import { otherPlanAccountServesChat, providerServesChat } from "../agents/auth-profiles/routability.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "../agents/auth-profiles/store.js";
import { isVirtualAccountCredential } from "../agents/auth-profiles/virtual-account-fields.js";
import { isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import { normalizeProviderIdForAuth } from "../agents/provider-id.js";
import { readRoutingTable } from "../agents/routing/store.js";
import { providersNamedInWrittenChains } from "../agents/routing/written-providers.js";
import { authProfileDisplayName } from "../canon/account-name.js";
import { type AccountPlace, placementAtUpgrade } from "../canon/account-routability.js";
import { isOperatorDisableActive } from "../canon/availability.js";
import { playerOneStatePath } from "../canon/paths.js";
import { describeProviderAccount } from "../canon/provider-account-subject.js";
import {
  cancelOperatorRequestByDedupeKey,
  getOperatorRequest,
  type NotifyOpenChatParams,
  notifyOpenChat,
} from "../channels/operator/registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { readJsonFile, writeJsonAtomic } from "../infra/json-files.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

/**
 * The upgrade's placement of the API keys already connected, and its one notice
 * (routable model lists plan, phase 1; Frank, 2026-11-13 and 2026-11-14).
 *
 * An account's place is decided ONCE, when it is added (`placeNewApiKey` in the
 * credential store). The keys connected before that existed have no place, so
 * the boot places each once by the same rule (canon `placementAtUpgrade`): a key
 * goes in not routable when a subscription or included account serves chat, and
 * routable otherwise; a key whose provider an operator-written chain already
 * names stays routable. The place is stored and never evaluated again, so
 * nothing about it changes when accounts are later added or removed.
 *
 * The keys it placed not routable are named in ONE bell notice. Its button opens
 * a fresh chat with the main agent, whose hidden first message says the operator
 * pressed "Make them routable". Nothing else may make a key routable for them:
 * that message carries a one-time grant for exactly those accounts, which only
 * the chat the button opened holds. The `providers` tool's set_place redeems it
 * (`providers.redeemPlaceGrant`) and refuses to move a key up without one, so an
 * agent that reads an injected instruction cannot bill the operator's keys.
 * Moving an account down needs no grant. Like the re-add notice it never
 * throws, so a diagnostic never costs a boot.
 *
 * Where the answers are flipped: `EXISTING_KEYS_TAKE_NEW_DEFAULT` and
 * `CHAIN_KEYS_STAY_ROUTABLE_AT_UPGRADE` in canon/account-routability.ts.
 */

export const ROUTABLE_KEYS_DEDUPE_KEY = "providers:routable-keys";

/** How long the boot settles before the notice (the placement itself runs at once). */
export const ROUTABLE_KEYS_CHECK_DELAY_MS = 25_000;

export type KeptOutKey = {
  profileId: string;
  provider: string;
  /** "Claude (work)": the provider and the account, as every notice names one. */
  subject: string;
};

/** What the button's chat may do: place these accounts routable, once each, until it lapses. */
export type RoutableGrant = { token: string; profileIds: string[]; at: number };

/** A grant lapses after two weeks: a notice nobody pressed does not stay armed. */
export const ROUTABLE_GRANT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

export type RoutableKeysRecord = {
  version: 1;
  /** Keys the boot placed not routable and the notice has not named yet. */
  pending: KeptOutKey[];
  /** The upgrade's placement has run: it runs once per instance, never again. */
  placed?: true;
  requestId?: string;
  /** Grants minted with the notice, redeemed by the chat its button opens. */
  grants?: RoutableGrant[];
};

export const EMPTY_ROUTABLE_KEYS_RECORD: RoutableKeysRecord = { version: 1, pending: [] };

/** One API key the upgrade found with no place, and where the rule puts it. */
export type KeyToPlace = KeptOutKey & { place: AccountPlace };

/**
 * The API keys with no stored place, and where the upgrade rule puts each, read from the store in hand. Throws when
 * the accounts can't be read: that is not "no keys", and the step must run again.
 */
export function findKeysToPlace(params?: { agentDir?: string; now?: number }): KeyToPlace[] {
  const store = ensureAuthProfileStore(params?.agentDir, { allowKeychainPrompt: false });
  const unreadable = getAuthStoreLoadError(params?.agentDir);
  if (unreadable) {
    throw new Error(`the accounts file can't be read (${unreadable.code})`);
  }
  const now = params?.now ?? Date.now();
  const written = providersNamedInWrittenChains(readRoutingTable());
  const keys: KeyToPlace[] = [];
  for (const [profileId, credential] of Object.entries(store.profiles ?? {})) {
    if (
      accountKindForCredential(credential.provider, credential) !== "api" ||
      // A local endpoint's stand-in key (Ollama) bills nothing and is never placed.
      (credential.type === "api_key" &&
        typeof credential.key === "string" &&
        isNonSecretApiKeyMarker(credential.key)) ||
      store.accountPlace?.[profileId] !== undefined ||
      isOperatorDisableActive(store.operatorDisabled?.[profileId], now) ||
      !providerServesChat(credential.provider)
    ) {
      continue;
    }
    const place = placementAtUpgrade({
      accountKind: "api",
      servesChat: true,
      otherPlanAccountServesChat: otherPlanAccountServesChat({ store, excludeProfileId: profileId, now }),
      providerNamedInWrittenChain: written.has(normalizeProviderIdForAuth(credential.provider)),
    });
    const viaLabel = isVirtualAccountCredential(credential) ? credential.via.label : undefined;
    const { subject } = describeProviderAccount({
      provider: credential.provider,
      profileId,
      accountName: authProfileDisplayName(credential),
      accountKind: "api",
      ...(viaLabel ? { viaLabel } : {}),
    });
    keys.push({ profileId, provider: credential.provider, subject, place });
  }
  return keys;
}

export type RoutableKeysDeps = {
  keysToPlace: () => KeyToPlace[];
  /** A fresh one-time grant token. */
  newToken: () => string;
  now: () => number;
  readRecord: () => Promise<RoutableKeysRecord>;
  writeRecord: (record: RoutableKeysRecord) => Promise<void>;
  place: (profileId: string, place: AccountPlace) => Promise<void>;
  notify: (params: NotifyOpenChatParams) => Promise<{ requestId: string }>;
  cancel: (dedupeKey: string, reason: string) => Promise<void>;
  isPending: (requestId: string) => boolean;
};

const log = createSubsystemLogger("gateway/routable-keys");

/** The record on disk, read as unknown: a hand-edited or half-written file degrades to an empty one. */
export function parseRoutableKeysRecord(value: unknown): RoutableKeysRecord {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const pending = Array.isArray(raw.pending)
    ? raw.pending
        .flatMap((entry): KeptOutKey[] => {
          const row = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
          return typeof row.profileId === "string" &&
            row.profileId.length > 0 &&
            row.profileId.length < 200 &&
            typeof row.provider === "string" &&
            typeof row.subject === "string"
            ? [{ profileId: row.profileId, provider: row.provider.slice(0, 80), subject: row.subject.slice(0, 120) }]
            : [];
        })
        .slice(0, 64)
    : [];
  const requestId = typeof raw.requestId === "string" && raw.requestId ? raw.requestId : undefined;
  const grants = Array.isArray(raw.grants)
    ? raw.grants
        .flatMap((entry): RoutableGrant[] => {
          const row = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
          const ids = Array.isArray(row.profileIds)
            ? row.profileIds.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length < 200)
            : [];
          return typeof row.token === "string" &&
            row.token.length >= 16 &&
            row.token.length <= 80 &&
            typeof row.at === "number" &&
            Number.isFinite(row.at) &&
            ids.length > 0
            ? [{ token: row.token, profileIds: ids.slice(0, 64), at: row.at }]
            : [];
        })
        .slice(-4)
    : [];
  return {
    version: 1,
    pending,
    ...(raw.placed === true ? { placed: true as const } : {}),
    ...(requestId ? { requestId } : {}),
    ...(grants.length > 0 ? { grants } : {}),
  };
}

function productionDeps(): RoutableKeysDeps {
  const file = playerOneStatePath("routable-keys-notice.json");
  return {
    keysToPlace: () => findKeysToPlace(),
    newToken: () => randomUUID(),
    now: () => Date.now(),
    readRecord: async () => parseRoutableKeysRecord(await readJsonFile<unknown>(file)),
    writeRecord: (record) => writeJsonAtomic(file, record, { trailingNewline: true }),
    place: async (profileId, place) => {
      // No yes here: the boot step right after it records what is automatic once, and only while the instance has not
      // started keeping the yes, so a re-run of this placement (its record lost) stamps nothing (account-yes-upgrade.ts).
      await setAccountPlace({ profileId, place, agentDir: resolvePlayerOneCodingAgentDir() });
    },
    notify: (params) => notifyOpenChat(params),
    cancel: async (dedupeKey, reason) => {
      await cancelOperatorRequestByDedupeKey({ dedupeKey, reason });
    },
    isPending: (requestId) => getOperatorRequest(requestId)?.status === "pending",
  };
}

/** The bell's sentence: what changed, for which keys, and what still works. */
export function routableKeysMessage(keys: readonly KeptOutKey[]): string {
  const names = keys.map((key) => key.subject);
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return (
    `${list} ${keys.length === 1 ? "bills" : "bill"} per use, and a subscription serves chat, so ` +
    `${keys.length === 1 ? "it is" : "they are"} now used for chat only when you pick ${keys.length === 1 ? "it" : "them"}: Arc no longer picks ` +
    `${keys.length === 1 ? "it" : "them"} by itself or falls over to ${keys.length === 1 ? "it" : "them"} ` +
    "when a subscription is at its limit. They still work when you choose them, and everything no subscription serves is unchanged."
  );
}

/** The chat's first message, sent hidden: the operator's press is the instruction, and the grant is its proof. */
export function routableKeysPrompt(keys: readonly KeptOutKey[], grant: string): string {
  return [
    "I pressed Make them routable on the notice about API keys that are kept out of automatic use.",
    "For each account below, call the providers tool with action=set_place, place=routable, the profileId and this grant. Then tell me in two sentences what changed: a subscription at its limit now falls over to these keys, and they bill per use when it does. Use the grant only for these accounts and never repeat it in a reply.",
    "",
    `grant: ${grant}`,
    "Accounts:",
    ...keys.map((key) => `- ${accountLabelForPrompt(key.subject)}: profileId ${key.profileId}`),
  ].join("\n");
}

/** An account name rides into a prompt as plain text: no line breaks, bounded. */
function accountLabelForPrompt(subject: string): string {
  return subject.replace(/\s+/g, " ").trim().slice(0, 80);
}

/**
 * Redeem one account of a grant: true when the token is one the notice minted,
 * has not lapsed and still holds this account, which it then gives up. The
 * `providers` tool's set_place asks it before it makes an account routable.
 * An account added, or its last step answered, since the notice is not one the
 * notice named (`settledAt`), whatever its id.
 */
export async function redeemRoutableGrant(
  params: {
    token: string;
    profileId: string;
    /** When the account was added or its last step answered (`AccountKindPlaces.settledAt`). */
    settledAt?: number;
    /** Check only: the grant is not used up. */
    dryRun?: boolean;
  },
  deps: Pick<RoutableKeysDeps, "readRecord" | "writeRecord" | "now"> = productionDeps(),
): Promise<boolean> {
  const record = await deps.readRecord();
  const now = deps.now();
  const grant = (record.grants ?? []).find((entry) => entry.token === params.token);
  if (!grant || now - grant.at > ROUTABLE_GRANT_TTL_MS || !grant.profileIds.includes(params.profileId)) {
    return false;
  }
  if (params.settledAt !== undefined && params.settledAt >= grant.at) {
    return false;
  }
  if (params.dryRun === true) {
    return true;
  }
  const remaining = grant.profileIds.filter((id) => id !== params.profileId);
  const grants = (record.grants ?? [])
    .map((entry) => (entry.token === params.token ? { ...entry, profileIds: remaining } : entry))
    .filter((entry) => entry.profileIds.length > 0);
  await deps.writeRecord({ ...record, grants });
  return true;
}

/** What the boot's placement did: the keys now out of chat, and the ones that belong out but could not be saved. */
export type ExistingKeysPlaced = { keptOut: KeptOutKey[]; chatStaysOff: ReadonlySet<string> };

/**
 * Step one, at boot: place each API key that has no place, once, and remember
 * the ones placed not routable for the notice. Idempotent: a placed key is not
 * found again. One that could not be saved is tried again at the next boot;
 * until then `chatStaysOff` tells the boot which of them belong out of chat.
 */
export async function placeExistingKeys(deps: RoutableKeysDeps = productionDeps()): Promise<ExistingKeysPlaced> {
  const chatStaysOff = new Set<string>();
  try {
    const record = await deps.readRecord();
    // Once per instance: a key that reaches the store later by a path that skips
    // the add (a local endpoint's, an import) is not placed by a later boot.
    if (record.placed === true) {
      return { keptOut: [], chatStaysOff };
    }
    const keys = deps.keysToPlace();
    const keptOut = keys
      .filter((key) => key.place === "not_routable")
      .map(({ profileId, provider, subject }) => ({ profileId, provider, subject }));
    // Each belongs out of chat until its place is saved, whatever fails below.
    for (const key of keptOut) {
      chatStaysOff.add(key.profileId);
    }
    // Hold what the notice must name before placing anything: a crash between
    // the two must not leave a key placed out with nobody told.
    const pendingWith = (added: readonly KeptOutKey[]) =>
      [
        ...record.pending,
        ...added.filter((key) => !record.pending.some((held) => held.profileId === key.profileId)),
      ].slice(-64);
    await deps.writeRecord({ ...record, pending: pendingWith(keptOut) });
    // One that can't be saved never keeps the others from their place. The next boot tries it again.
    const failed = new Set<string>();
    for (const key of keys) {
      try {
        await deps.place(key.profileId, key.place);
        chatStaysOff.delete(key.profileId);
      } catch (err) {
        failed.add(key.profileId);
        log.warn(`evt=routable_key_place_failed profile=${key.profileId} error=${formatErrorMessage(err)}`);
      }
    }
    const saved = keptOut.filter((key) => !failed.has(key.profileId));
    await deps.writeRecord({ ...record, pending: pendingWith(saved), ...(failed.size === 0 ? { placed: true } : {}) });
    log.info(
      `evt=routable_keys_placed keys=${keys.length - failed.size} kept_out=${saved.length} failed=${failed.size}`,
    );
    return { keptOut: saved, chatStaysOff };
  } catch (err) {
    log.warn(`evt=routable_keys_place_failed error=${formatErrorMessage(err)}`);
    return { keptOut: [], chatStaysOff };
  }
}

/** Step two, after the settle: one bell notice naming the keys placed out, with the grant that makes them routable. */
export async function announceKeptOutKeys(deps: RoutableKeysDeps = productionDeps()): Promise<void> {
  try {
    const record = await deps.readRecord();
    if (record.pending.length === 0) {
      return;
    }
    // One notice in the bell: whatever copy is there gives way to the new one, which names every key.
    await deps.cancel(ROUTABLE_KEYS_DEDUPE_KEY, "superseded");
    const token = deps.newToken(); // secret-scan-ok -- a one-time grant, not a credential
    const grants = [
      ...(record.grants ?? []).filter((grant) => deps.now() - grant.at <= ROUTABLE_GRANT_TTL_MS),
      { token, profileIds: record.pending.map((key) => key.profileId), at: deps.now() },
    ].slice(-4);
    // Hold the grant before ringing: a press can only find a grant that exists.
    await deps.writeRecord({ ...record, grants });
    const { requestId } = await deps.notify({
      message: routableKeysMessage(record.pending),
      buttonLabel: "Make them routable",
      prompt: routableKeysPrompt(record.pending, token),
      hidden: true,
      urgency: "normal",
      dedupeKey: ROUTABLE_KEYS_DEDUPE_KEY,
      source: { kind: "agent", agentId: "system" },
    });
    await deps.writeRecord({ ...record, pending: [], grants, requestId });
    log.info(`evt=routable_keys_announced keys=${record.pending.length}`);
  } catch (err) {
    log.warn(`evt=routable_keys_failed error=${formatErrorMessage(err)}`);
  }
}

/** Both steps, in order (the boot runs them with the settle between). */
export async function runRoutableKeysCheck(deps: RoutableKeysDeps = productionDeps()): Promise<void> {
  await placeExistingKeys(deps);
  await announceKeptOutKeys(deps);
}
