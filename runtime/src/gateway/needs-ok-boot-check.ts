/**
 * The startup check for stored state that disagrees with the operator's consent (Frank, 2026-11-16: nothing that can
 * bill is used automatically until the operator said yes, for that use). A model's "Use automatically" switch and its
 * account's place for the kind are stored apart, and before 4.0.34 allowing a model did not place its account, so an
 * instance can hold a model allowed for a kind on a key never allowed for it (mai's xAI image row).
 *
 * Nothing is written: the operator's switches and the accounts' places stay exactly as they chose them. The rule
 * (canon `resolveRowRoutability`) already holds such a row out of every automatic choice and marks it `needsOk`, and
 * every page draws it as "Needs your OK" from that verdict, so there is no second record to drift. This asks every
 * kind's list once, as the pages do, so each held row is logged once at boot (`consent-held.ts`), with one summary.
 */

import { gainedBillingKinds } from "../agents/auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import { heldChatRows } from "../agents/routing/chat-row-routability.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { PurposeLists } from "./server-methods/model-purpose-lists.js";
import { modelPurposesPayload, type ModelPurposesPayload } from "./server-methods/model-purposes.js";

const log = createSubsystemLogger("model-router");

/** The event name of the summary, for a log sweep and the test that asserts it. */
export const NEEDS_OK_BOOT_CHECK_EVENT = "needs_ok_boot_check";

/** The rows held for the operator's OK in a purposes answer, as `kind-page-key` strings. */
export function heldRowsOf(payload: ModelPurposesPayload): string[] {
  const lists: Array<[string, PurposeLists | undefined]> = [
    ...Object.entries(payload.purposes).map(
      ([purpose, answer]) => [purpose, answer.lists] as [string, PurposeLists | undefined],
    ),
    ["live-voice", payload.liveVoice?.lists],
    ["pdf-reading", payload.pdfReading?.lists],
  ];
  return lists.flatMap(([purpose, answer]) =>
    (answer?.notRoutable ?? []).filter((row) => row.needsOk === true).map((row) => `${purpose}:${row.key}`),
  );
}

/** The event name of the gained-kinds census, for a log sweep. */
export const GAINED_KINDS_EVENT = "account_kinds_gained";

/** The accounts' kinds gained after their places were stored, held while they bill, as `provider:kind` (no account ids). */
function gainedKindsOfStore(): string[] {
  try {
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    return gainedBillingKinds(store).flatMap((entry) => entry.kinds.map((kind) => `${entry.provider}:${kind}`));
  } catch {
    return [];
  }
}

/** Run the check: every kind's list and chat's allowed models, once. Returns how many rows wait for the operator's OK. */
export function checkNeedsOkAtBoot(
  deps: { payload?: () => ModelPurposesPayload; chat?: () => string[]; gained?: () => string[] } = {},
): number {
  try {
    const kinds = heldRowsOf((deps.payload ?? modelPurposesPayload)());
    const chat = (deps.chat ?? heldChatRows)().map((key) => `chat:${key}`);
    const held = [...kinds, ...chat];
    log.info(`evt=${NEEDS_OK_BOOT_CHECK_EVENT} held=${held.length}${held.length > 0 ? ` rows=${held.join(",")}` : ""}`);
    // How many uses an account gained after its places were stored are held until the operator's yes (item 5).
    const gained = (deps.gained ?? gainedKindsOfStore)();
    log.info(`evt=${GAINED_KINDS_EVENT} held=${gained.length}${gained.length > 0 ? ` uses=${gained.join(",")}` : ""}`);
    return held.length;
  } catch (err) {
    log.warn(`evt=${NEEDS_OK_BOOT_CHECK_EVENT} failed error=${formatErrorMessage(err)}`);
    return 0;
  }
}
