import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { setAccountPlace } from "../agents/auth-profiles/account-place.js";
import { chatRoutabilityOfProfile } from "../agents/auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import { accountKindForCredential } from "../agents/account-plan-predicate.js";
import { EXISTING_KEYS_TAKE_NEW_DEFAULT } from "../canon/account-routability.js";
import { authProfileDisplayName } from "../canon/account-name.js";
import { isOperatorDisableActive } from "../canon/availability.js";
import { isVoiceOnlyProvider } from "../canon/player-one-voice.js";
import { describeProviderAccount } from "../canon/provider-account-subject.js";
import { curatedAutoModelRows } from "../catalog/curated-models.js";
import {
  cancelOperatorRequestByDedupeKey,
  getOperatorRequest,
  type NotifyOpenChatParams,
  notifyOpenChat,
} from "../channels/operator/registry.js";
import { playerOneStatePath } from "../canon/paths.js";
import { formatErrorMessage } from "../infra/errors.js";
import { readJsonFile, writeJsonAtomic } from "../infra/json-files.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

/**
 * The routable-keys notice (routable model lists plan, phase 1; Frank's
 * recommendation of 2026-11-13: "keys already connected take the new default at
 * the upgrade, with one notice naming each and one click to make it routable").
 *
 * Run once per boot after the settle: it finds the API keys the default now
 * keeps out of chat's automatic use (a key beside a subscription that serves
 * chat), and raises ONE bell notice naming each key that has not been named
 * before. Its button opens a fresh chat with the main agent, whose hidden first
 * message says the operator pressed "Make them routable", so the agent places
 * each key (`providers` action=set_place) and says what changed. A key the
 * operator places by hand, either way, is never named: the default does not
 * apply to it. Like the re-add notice it never throws, so a diagnostic never
 * costs a boot.
 *
 * Where the answer is flipped: `EXISTING_KEYS_TAKE_NEW_DEFAULT` in
 * canon/account-routability.ts. Set to false, this check keeps each existing
 * key routable (writes its place) and raises no notice.
 */

export const ROUTABLE_KEYS_DEDUPE_KEY = "providers:routable-keys";

/** How long the boot settles before the check reads the store (after the re-add check's own settle). */
export const ROUTABLE_KEYS_CHECK_DELAY_MS = 25_000;

export type KeptOutKey = {
  profileId: string;
  provider: string;
  /** "Anthropic (work)": the provider and the account, as every notice names one. */
  subject: string;
};

export type RoutableKeysRecord = {
  version: 1;
  /** Profile ids the notice has already named, so a key is named once. */
  announced: string[];
  requestId?: string;
};

export const EMPTY_ROUTABLE_KEYS_RECORD: RoutableKeysRecord = { version: 1, announced: [] };

export type RoutableKeysDecision =
  | { action: "none" }
  | { action: "notify"; keys: KeptOutKey[]; record: RoutableKeysRecord }
  | { action: "keep_routable"; keys: KeptOutKey[]; record: RoutableKeysRecord };

/** Pure: what to do about the keys the default keeps out, given what was named before. */
export function decideRoutableKeysNotice(params: {
  record: RoutableKeysRecord;
  keys: readonly KeptOutKey[];
  takeNewDefault?: boolean;
}): RoutableKeysDecision {
  const fresh = params.keys.filter((key) => !params.record.announced.includes(key.profileId));
  if (fresh.length === 0) {
    return { action: "none" };
  }
  const record: RoutableKeysRecord = {
    ...params.record,
    announced: [...params.record.announced, ...fresh.map((key) => key.profileId)].slice(-64),
  };
  return (params.takeNewDefault ?? EXISTING_KEYS_TAKE_NEW_DEFAULT)
    ? { action: "notify", keys: fresh, record }
    : { action: "keep_routable", keys: fresh, record };
}

/** The API keys the default keeps out of chat's automatic use, read from the store in hand. */
export function findKeptOutKeys(params?: { agentDir?: string; now?: number }): KeptOutKey[] {
  const store = ensureAuthProfileStore(params?.agentDir, { allowKeychainPrompt: false });
  const now = params?.now ?? Date.now();
  const servesChat = (provider: string) => !isVoiceOnlyProvider(provider) && curatedAutoModelRows(provider).length > 0;
  const keys: KeptOutKey[] = [];
  for (const [profileId, credential] of Object.entries(store.profiles ?? {})) {
    if (
      accountKindForCredential(credential.provider, credential) !== "api" ||
      store.accountPlace?.[profileId] !== undefined ||
      isOperatorDisableActive(store.operatorDisabled?.[profileId], now) ||
      !servesChat(credential.provider)
    ) {
      continue;
    }
    const answer = chatRoutabilityOfProfile({ store, profileId, servesChat, now });
    if (answer && !answer.routable) {
      const { subject } = describeProviderAccount({
        provider: credential.provider,
        profileId,
        accountName: authProfileDisplayName(credential),
        email: credential.email,
      });
      keys.push({ profileId, provider: credential.provider, subject });
    }
  }
  return keys;
}

export type RoutableKeysDeps = {
  keys: () => KeptOutKey[];
  readRecord: () => Promise<RoutableKeysRecord>;
  writeRecord: (record: RoutableKeysRecord) => Promise<void>;
  keepRoutable: (profileId: string) => Promise<void>;
  notify: (params: NotifyOpenChatParams) => Promise<{ requestId: string }>;
  cancel: (dedupeKey: string, reason: string) => Promise<void>;
  isPending: (requestId: string) => boolean;
};

const log = createSubsystemLogger("gateway/routable-keys");

/** The record on disk, read as unknown: a hand-edited or half-written file degrades to an empty one. */
export function parseRoutableKeysRecord(value: unknown): RoutableKeysRecord {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const announced = Array.isArray(raw.announced)
    ? raw.announced.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length < 200).slice(-64)
    : [];
  const requestId = typeof raw.requestId === "string" && raw.requestId ? raw.requestId : undefined;
  return { version: 1, announced, ...(requestId ? { requestId } : {}) };
}

function productionDeps(): RoutableKeysDeps {
  const file = playerOneStatePath("routable-keys-notice.json");
  return {
    keys: () => findKeptOutKeys(),
    readRecord: async () => parseRoutableKeysRecord(await readJsonFile<unknown>(file)),
    writeRecord: (record) => writeJsonAtomic(file, record, { trailingNewline: true }),
    keepRoutable: async (profileId) => {
      await setAccountPlace({ profileId, place: "routable", agentDir: resolvePlayerOneCodingAgentDir() });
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
    `${list} ${keys.length === 1 ? "bills" : "bill"} per token, so Player One no longer picks ` +
    `${keys.length === 1 ? "it" : "them"} by itself or falls over to ${keys.length === 1 ? "it" : "them"} ` +
    "when a subscription is at its limit. They still work when you choose them, and everything no subscription serves is unchanged."
  );
}

/** The chat's first message, sent hidden: the operator's press is the instruction. */
export function routableKeysPrompt(keys: readonly KeptOutKey[]): string {
  return [
    "I pressed Make them routable on the notice about API keys that are kept out of automatic use.",
    "For each account below, call the providers tool with action=set_place, place=routable and the profileId. Then tell me in two sentences what changed: a subscription at its limit now falls over to these keys, and they bill per token when it does.",
    "",
    "Accounts:",
    ...keys.map((key) => `- ${key.subject}: profileId ${key.profileId}`),
  ].join("\n");
}

export async function runRoutableKeysCheck(deps: RoutableKeysDeps = productionDeps()): Promise<void> {
  try {
    const record = await deps.readRecord();
    const decision = decideRoutableKeysNotice({ record, keys: deps.keys() });
    if (decision.action === "none") {
      return;
    }
    if (decision.action === "keep_routable") {
      for (const key of decision.keys) {
        await deps.keepRoutable(key.profileId);
      }
      await deps.writeRecord(decision.record);
      log.info(`evt=routable_keys_kept keys=${decision.keys.length}`);
      return;
    }
    // One notice in the bell: whatever copy is there gives way to the new one, which names every key.
    await deps.cancel(ROUTABLE_KEYS_DEDUPE_KEY, "superseded");
    const { requestId } = await deps.notify({
      message: routableKeysMessage(decision.keys),
      buttonLabel: "Make them routable",
      prompt: routableKeysPrompt(decision.keys),
      hidden: true,
      urgency: "normal",
      dedupeKey: ROUTABLE_KEYS_DEDUPE_KEY,
      source: { kind: "agent", agentId: "system" },
    });
    await deps.writeRecord({ ...decision.record, requestId });
    log.info(`evt=routable_keys_announced keys=${decision.keys.length}`);
  } catch (err) {
    log.warn(`evt=routable_keys_failed error=${formatErrorMessage(err)}`);
  }
}
