import type { ModelPurpose, ModelPurposesPayload, PurposeUnusableReason } from "./server-methods/model-purposes.js";

/**
 * The re-add check's decision (plan one-provider-connection, phase 2): which
 * features were left without a provider when their own settings were retired
 * for the provider's one connection, and whether the bell should say so now.
 * Pure: the readers and the bell are the caller's (provider-readd-notice.ts).
 *
 * Two kinds of finding, both by name and never by value:
 *
 * - A **saved choice** whose provider cannot serve: a purpose in
 *   `models.purposes` whose chosen provider is `not-connected`, or connected
 *   only by a sign-in where the part needs an API key (`needs-api-key`), and
 *   the same for a default that list does not answer (image generation's,
 *   `SavedDefault`). A provider the operator switched off is their choice, and
 *   one cooling down heals itself, so neither is a loss.
 * - A **retired setting** the config carried: found at the load whose
 *   migration removed it from `1p.json`, or for as long as an agent's file
 *   still holds it. The boot adds it to the record before anything can remove
 *   it (provider-readd-record.ts), and it is held there until the notice that
 *   announced it has left the bell, so the operator hears of it even when they
 *   first look a few restarts later.
 *
 * The notice is raised ONCE per record, and never again (operator, 2026-11-14:
 * "just make it a one-time notification - it shouldnt show 2x"). Not at the
 * next boot, not after a re-add, not because items are still open, and not
 * whether the operator dismissed it, read it or ignored it. The record keeps a
 * marker (`raisedAt`) and everything it announced, so a restart cannot lose
 * them. A later upgrade that retires a setting never announced before starts a
 * NEW record, which raises it once the same way. The notice still leaves the
 * bell once nothing is missing: that is not raising it.
 */

/**
 * The purposes whose saved choice cannot run while its provider is not
 * connected, so a saved choice on such a provider is a feature that lost it.
 * Embeddings and decision models are on the provider access seam (phase 1);
 * each later phase adds the purposes it moves onto the connection.
 */
export const READD_PURPOSES = [
  "embedding",
  "judgement",
  // Phase 5: image generation's saved choice (the first row the operator placed in its list, or the old
  // `agents.defaults.imageGenerationModel` read into it) and the video description list's.
  "image-generation",
  "video-description",
  // Image description runs on a chat model through chat's dispatch, so a
  // sign-in serves it and `models.purposes` answers `not-connected` only for a
  // provider with no account at all: a default that cannot run either
  // (operator, 2026-11-13: the bell names every purpose default that cannot).
  "image-description",
  // Phase 5: transcription of voice notes and audio files takes its key from
  // the connection (media-understanding/provider-connection.ts), and Google's
  // audio description with it.
  "transcription",
  "audio-description",
  // Phase 6: a live call, audio_say and spoken replies take their key from the
  // connection (voice/connection.ts), so a saved voice model pick on a
  // provider that is not connected is a voice that lost it.
  "speech",
  "narration",
  "realtime-transcription",
  "realtime-voice",
] as const satisfies readonly ModelPurpose[];

/**
 * The features a finding names: the purposes `models.purposes` answers, and
 * chat, which it does not list (phase 7: its inline keys, and an environment
 * key it no longer reads). Image generation and video description are
 * purposes since phase 5. The record's reader holds the full list
 * (provider-readd-record.ts).
 */
export const READD_EXTRA_FEATURES = ["chat"] as const;
export type ReaddFeature = ModelPurpose | (typeof READD_EXTRA_FEATURES)[number];

/** The seam's reasons that mean the provider has to be connected (again) for the feature to work. */
const LOST_REASONS: ReadonlySet<PurposeUnusableReason> = new Set(["not-connected", "needs-api-key"]);

/** A retired setting by its config path, and the feature it served. */
export type RetiredSetting = { purpose: ReaddFeature; setting: string };

export type ReaddFinding =
  | { kind: "choice"; purpose: ReaddFeature; provider: string; reason: PurposeUnusableReason }
  | ({ kind: "retired" } & RetiredSetting);

/** What the state directory remembers between boots. */
export type ReaddRecord = {
  version: 1;
  /** The notice last raised, while it may still be in the bell. */
  requestId?: string;
  /** The findings that notice, or an earlier one, announced, by key. Kept for good: it is what a new record is told apart by. */
  announced: string[];
  /** When the notice for this record was raised. Set before ringing, and never cleared: the record has been shown. */
  raisedAt?: string;
  /** Retired settings found and not yet settled. */
  retired: RetiredSetting[];
};

export const EMPTY_READD_RECORD: ReaddRecord = { version: 1, announced: [], retired: [] };

/** The notice has been raised for this record. A record an older build wrote has no marker but holds what it announced. */
export function readdWasRaised(record: ReaddRecord): boolean {
  return record.raisedAt !== undefined || record.announced.length > 0;
}

/** The most keys kept: a config carries far fewer, and a longer list was not written by the check. */
export const MAX_ANNOUNCED = 64;

function mergeKeys(held: readonly string[], keys: readonly string[]): string[] {
  return [...new Set([...held, ...keys])].slice(-MAX_ANNOUNCED);
}

export function findingKey(finding: ReaddFinding): string {
  return finding.kind === "choice"
    ? `choice:${finding.purpose}:${finding.provider}:${finding.reason}`
    : `retired:${finding.setting}`;
}

/** The saved choices, among the purposes the check covers, whose provider cannot serve until it is connected. */
export function savedChoiceFindings(payload: ModelPurposesPayload): ReaddFinding[] {
  return [
    ...READD_PURPOSES.flatMap((purpose) =>
      payload.purposes[purpose].providers.flatMap((entry): ReaddFinding[] =>
        entry.current && !entry.usable && entry.reason && LOST_REASONS.has(entry.reason)
          ? [{ kind: "choice", purpose, provider: entry.provider, reason: entry.reason }]
          : [],
      ),
    ),
    ...savedSearchProviderFindings(payload),
  ];
}

/**
 * Web search's saved choice is `tools.web.search.provider` (`configured`), which
 * names a search provider whether or not it runs a model, so it is read from
 * there rather than from a row: a configured search provider whose connection
 * cannot serve (one-provider-connection, phase 4).
 */
function savedSearchProviderFindings(payload: ModelPurposesPayload): ReaddFinding[] {
  const answer = payload.purposes["web-search"];
  const entry = answer.configured
    ? answer.providers.find((provider) => (provider.settingId ?? provider.provider) === answer.configured)
    : undefined;
  return entry && !entry.usable && entry.reason && LOST_REASONS.has(entry.reason)
    ? [{ kind: "choice", purpose: "web-search", provider: entry.provider, reason: entry.reason }]
    : [];
}

/**
 * The voice providers the retired voice key store held a key for
 * (voice/retired-key-store.ts), whose connection cannot serve voice now until
 * it is connected: a live call and spoken replies on them stopped when the
 * store was retired (phase 6). Read from the speech answer, which is the
 * provider access seam's; settled once the provider is connected.
 */
export function voiceKeyStoreFindings(
  payload: ModelPurposesPayload,
  storeProviders: readonly string[],
): ReaddFinding[] {
  return payload.purposes.speech.providers.flatMap((entry): ReaddFinding[] =>
    storeProviders.includes(entry.provider) && !entry.usable && entry.reason && LOST_REASONS.has(entry.reason)
      ? [{ kind: "choice", purpose: "speech", provider: entry.provider, reason: entry.reason }]
      : [],
  );
}

/**
 * A saved default `models.purposes` does not answer, as its own reader found
 * it. None today: image generation's default became a purpose with phase 5.
 * `reason` is absent while it can serve.
 */
export type SavedDefault = { purpose: ReaddFeature; provider: string; reason?: PurposeUnusableReason };

/** The saved defaults outside `models.purposes` whose provider cannot serve until it is connected. */
export function savedDefaultFindings(defaults: readonly SavedDefault[]): ReaddFinding[] {
  return defaults.flatMap((saved): ReaddFinding[] =>
    saved.reason && LOST_REASONS.has(saved.reason)
      ? [{ kind: "choice", purpose: saved.purpose, provider: saved.provider, reason: saved.reason }]
      : [],
  );
}

/** The saved choices and the voice key store's providers that lost their provider, each finding once. */
export function choiceFindings(payload: ModelPurposesPayload, voiceStoreProviders: readonly string[]): ReaddFinding[] {
  const findings: ReaddFinding[] = [];
  for (const finding of [...savedChoiceFindings(payload), ...voiceKeyStoreFindings(payload, voiceStoreProviders)]) {
    if (!findings.some((seen) => findingKey(seen) === findingKey(finding))) {
      findings.push(finding);
    }
  }
  return findings;
}

export type ReaddInputs = {
  record: ReaddRecord;
  /** The record's notice is still in the bell, not yet clicked or dismissed. */
  noticePending: boolean;
  choices: readonly ReaddFinding[];
  /**
   * Retired settings found at this load: in `1p.json` before its migration, or
   * still in an agent's file. One found now is never settled, so a file that
   * keeps it is not announced again every other boot.
   */
  retiredNow: readonly RetiredSetting[];
};

export type ReaddDecision =
  /** A record not yet raised, or a retired setting never announced (a new upgrade's record): raise once, for every finding. */
  | { action: "announce"; findings: ReaddFinding[]; record: Omit<ReaddRecord, "requestId"> }
  /** Nothing to raise: leave the bell as it is, however much is still open. */
  | { action: "keep"; record: ReaddRecord }
  /** Nothing is missing: take the notice out of the bell. What was announced, and the marker, stay. */
  | { action: "clear"; cancelPending: boolean; record: ReaddRecord };

export function decideProviderReadd(inputs: ReaddInputs): ReaddDecision {
  const { record, noticePending } = inputs;
  const announced = new Set(record.announced);
  const foundNow = new Set(inputs.retiredNow.map((setting) => setting.setting));
  const settled = (setting: RetiredSetting) =>
    announced.has(findingKey({ kind: "retired", ...setting })) && !noticePending && !foundNow.has(setting.setting);
  const retired: RetiredSetting[] = [];
  for (const setting of [...record.retired.filter((held) => !settled(held)), ...inputs.retiredNow]) {
    if (!retired.some((seen) => seen.setting === setting.setting)) {
      retired.push(setting);
    }
  }
  const findings: ReaddFinding[] = [
    ...inputs.choices,
    ...retired.map((setting): ReaddFinding => ({ kind: "retired", ...setting })),
  ];
  if (findings.length === 0) {
    return {
      action: "clear",
      cancelPending: noticePending,
      record: {
        version: 1,
        ...(record.raisedAt ? { raisedAt: record.raisedAt } : {}),
        announced: record.announced,
        retired: [],
      },
    };
  }
  const keys = findings.map(findingKey);
  const unannounced = findings.filter((finding) => !announced.has(findingKey(finding)));
  // A retired setting no record has named is a new upgrade's: it may raise the notice once for its own record.
  // Anything else (a loss that came later, a re-add that left items open) never raises a record already raised.
  const newRecord = unannounced.some((finding) => finding.kind === "retired");
  if (unannounced.length > 0 && (!readdWasRaised(record) || newRecord)) {
    return {
      action: "announce",
      findings,
      record: { version: 1, announced: mergeKeys(record.announced, keys), retired },
    };
  }
  return { action: "keep", record: { ...record, announced: mergeKeys(record.announced, keys), retired } };
}
