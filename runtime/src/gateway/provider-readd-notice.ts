import {
  cancelOperatorRequestByDedupeKey,
  getOperatorRequest,
  type NotifyOpenChatParams,
  notifyOpenChat,
} from "../channels/operator/registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { retiredVoiceKeyStoreProviders } from "../voice/retired-key-store.js";
import { KIND_PICK_SETTINGS } from "./kind-lists-seed.js";
import {
  choiceFindings,
  decideProviderReadd,
  findingKey,
  type ReaddFinding,
  type ReaddRecord,
  type RetiredSetting,
  type SavedDefault,
  savedDefaultFindings,
} from "./provider-readd-check.js";
import { type ReaddRecordStore, readdRecordStore } from "./provider-readd-record.js";
import { modelPurposesPayload } from "./server-methods/model-purposes.js";

/**
 * The re-add notice: run once per boot, after the config has loaded, it raises
 * ONE bell notice when a feature lost its provider as its own settings were
 * retired for the provider's one connection, and its click opens a fresh chat
 * with the main agent, which loads the `providers-readd` skill (plan
 * one-provider-connection, phase 2; operator, 2026-11-12: "no migration,
 * operators simply re-add"). The decision is provider-readd-check.ts and the
 * record provider-readd-record.ts; this file rings the bell and remembers what
 * it said. It never throws: a diagnostic must never cost a boot.
 */

/** The bell keeps one pending copy of this notice, whatever raises it. */
export const PROVIDER_READD_DEDUPE_KEY = "providers:readd";

/** How long the boot settles before the check reads the providers and the purposes. */
export const PROVIDER_READD_CHECK_DELAY_MS = 20_000;

/** The skill the chat's agent loads. */
export const PROVIDER_READD_SKILL = "providers-readd";

export type ProviderReaddDeps = ReaddRecordStore & {
  /** `models.purposes`, as the admin model pages read it. */
  purposes: () => ReturnType<typeof modelPurposesPayload>;
  /** The voice providers the retired voice key store held a key for (names only). Absent: none. */
  voiceKeyStoreProviders?: () => string[];
  /** The saved defaults `models.purposes` does not answer. Absent: none; since phase 5 every default is a purpose. */
  savedDefaults?: () => SavedDefault[];
  /** The settings the seed carries into the kinds' lists, which are no loss. Absent: none. */
  carriedPickSettings?: () => ReadonlySet<string>;
  /** The clock, for the marker that the notice was shown. Absent: the wall clock. */
  now?: () => Date;
  isPending: (requestId: string) => boolean;
  notify: (params: NotifyOpenChatParams) => Promise<{ requestId: string }>;
  cancel: (dedupeKey: string, reason: string) => Promise<void>;
};

const log = createSubsystemLogger("gateway/provider-readd");

function productionDeps(): ProviderReaddDeps {
  return {
    ...readdRecordStore(),
    purposes: () => modelPurposesPayload(),
    voiceKeyStoreProviders: () => retiredVoiceKeyStoreProviders(),
    carriedPickSettings: () => KIND_PICK_SETTINGS,
    isPending: (requestId) => getOperatorRequest(requestId)?.status === "pending",
    notify: (params) => notifyOpenChat(params),
    cancel: async (dedupeKey, reason) => {
      // `not_found` is the usual answer: nothing of ours is in the bell.
      await cancelOperatorRequestByDedupeKey({ dedupeKey, reason });
    },
  };
}

/** One line per finding, in the values the skill reads: the purpose, then the provider and the seam's reason, or the retired setting. */
function findingLine(finding: ReaddFinding): string {
  return finding.kind === "choice"
    ? `- ${finding.purpose}: saved choice ${finding.provider}, reason ${finding.reason}`
    : `- ${finding.purpose}: retired setting ${finding.setting}`;
}

/** The chat's first message, sent hidden so the agent opens the conversation in the operator's own words. */
export function readdPrompt(findings: readonly ReaddFinding[]): string {
  return [
    "Providers are now set up in one place, on the Providers page: one connection for each provider serves every kind of model it offers, and no feature keeps a key, an endpoint or a provider list of its own.",
    `The boot check found features that lost their provider in that change. Load the \`${PROVIDER_READD_SKILL}\` skill with skills_load, then re-add them yourself where you can, and ask me only for what you can't.`,
    "",
    "Found:",
    ...findings.map(findingLine),
  ].join("\n");
}

/**
 * The record without the picks an earlier build's seed held as retired
 * settings: they were carried into the kinds' lists, not lost, and a notice
 * that names only them is taken out of the bell at the next boot.
 */
function withoutCarriedPicks(record: ReaddRecord, carried: ReadonlySet<string>): ReaddRecord {
  const retired = record.retired.filter((setting) => !carried.has(setting.setting));
  if (retired.length === record.retired.length) {
    return record;
  }
  const dropped = new Set(
    record.retired
      .filter((setting) => carried.has(setting.setting))
      .map((setting) => findingKey({ kind: "retired", ...setting })),
  );
  const announced = record.announced.filter((key) => !dropped.has(key));
  // A record whose notice named only carried picks was never raised for anything lost: it has not been shown.
  const { raisedAt: _shown, ...rest } = record;
  return { ...(announced.length > 0 ? record : rest), retired, announced };
}

/**
 * Run the check once. `retiredAtLoad`: the retired settings this boot found in
 * the config and the agents' files (captureRetiredProviderSettings), which the
 * record already holds; passed so a setting still in an agent's file counts as
 * found now and is not settled while it is there.
 */
export async function runProviderReaddCheck(
  params: { retiredAtLoad: readonly RetiredSetting[] },
  deps: ProviderReaddDeps = productionDeps(),
): Promise<void> {
  try {
    const record = withoutCarriedPicks(await deps.readRecord(), deps.carriedPickSettings?.() ?? new Set());
    const noticePending = record.requestId ? deps.isPending(record.requestId) : false;
    const decision = decideProviderReadd({
      record,
      noticePending,
      choices: [
        ...choiceFindings(deps.purposes(), deps.voiceKeyStoreProviders?.() ?? []),
        ...savedDefaultFindings(deps.savedDefaults?.() ?? []),
      ],
      retiredNow: params.retiredAtLoad,
    });
    if (decision.action === "clear") {
      if (decision.cancelPending) {
        await deps.cancel(PROVIDER_READD_DEDUPE_KEY, "resolved");
        log.info("evt=provider_readd_cleared");
      }
      if (JSON.stringify(decision.record) !== JSON.stringify(record)) {
        // What was announced, and the marker that it was shown, stay: a loss that comes back is not a new record.
        await deps.writeRecord(decision.record);
      }
      return;
    }
    if (decision.action === "keep") {
      if (JSON.stringify(decision.record) !== JSON.stringify(record)) {
        await deps.writeRecord(decision.record);
      }
      return;
    }
    // The notice is raised once per record: mark the record shown, with what it names,
    // BEFORE ringing, so a restart cannot lose the marker and ring a second time.
    const raisedAt = (deps.now?.() ?? new Date()).toISOString();
    await deps.writeRecord({ ...decision.record, raisedAt });
    // One notice in the bell: whatever copy is there (this record's, or an earlier record's)
    // gives way to the new one, which lists everything.
    await deps.cancel(PROVIDER_READD_DEDUPE_KEY, "superseded");
    let requestId: string;
    try {
      ({ requestId } = await deps.notify({
        message: "Providers are now set up in one place, and some features need their provider added again.",
        buttonLabel: "Re-add providers",
        prompt: readdPrompt(decision.findings),
        hidden: true,
        urgency: "normal",
        dedupeKey: PROVIDER_READD_DEDUPE_KEY,
        source: { kind: "agent", agentId: "system" },
      }));
    } catch (err) {
      // Nothing was shown, so the record is not marked shown: the next boot may raise it.
      await deps.writeRecord({
        version: 1,
        announced: record.announced,
        retired: decision.record.retired,
        ...(record.raisedAt ? { raisedAt: record.raisedAt } : {}),
      });
      throw err;
    }
    await deps.writeRecord({ ...decision.record, raisedAt, requestId });
    log.info(`evt=provider_readd_announced findings=${decision.findings.length}`);
  } catch (err) {
    log.warn(`evt=provider_readd_failed error=${formatErrorMessage(err)}`);
  }
}
