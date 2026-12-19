import type { KindDrop, KindOrder } from "../../agents/routing/kind-resolver.js";
import type { VoiceAnswer, VoicePassedBy } from "./answer.js";

const BLOCK_WORDS: Readonly<Record<string, string>> = {
  "not-connected": "not connected",
  "switched-off": "switched off",
  unavailable: "no account that can serve right now",
  "needs-api-key": "connected by a sign-in, and voice needs an API key",
  "kept-out": "its account is not used automatically for this",
  // A row refused for this turn's use (T-1207, "Other people's use covers side calls").
  "not-for-others": "not used for other people's work (its account window can turn it on)",
  "not-for-unattended": "not used for unattended work (its account window can turn it on)",
  // Its account for this use can't serve, and the others are used only when picked (T-1207).
  "only-when-picked": "its account for this can't serve, and the others are used only when picked",
  // The pool the turn pays from holds none of its accounts (the seam's `not-in-pool`): never another pool's.
  "not-in-pool": "not in this chat's account pool",
};

/**
 * The same two turn refusals as an outsider reads them (T-1207 Done Gate): the reason only, with no account window and
 * no "turn it on", since the reader cannot turn anything on.
 */
const OUTSIDER_TURN_WORDS: Readonly<Record<string, string>> = {
  "not-for-others": "not used for other people's chats",
  "not-for-unattended": "not used for unattended work",
};

/**
 * An explanation's passed-by words for whoever reads it: for an outsider (`outside`), a row passed by for this turn's
 * use reads the reason only. The operator's words are kept for anyone else.
 */
export function passedByForReader(answers: readonly VoiceAnswer[], reader: { outside: boolean }): void {
  if (!reader.outside) {
    return;
  }
  for (const answer of answers) {
    for (const step of answer.steps) {
      step.passedBy = step.passedBy.map((entry) => {
        const reason = Object.keys(OUTSIDER_TURN_WORDS).find((key) => BLOCK_WORDS[key] === entry.why);
        return reason ? { ...entry, why: OUTSIDER_TURN_WORDS[reason] } : entry;
      });
    }
  }
}

/** Why a list row was passed by, in a few fixed words (`use` names the use: "spoken replies", "live calls"). */
export function dropWords(drop: KindDrop, use: string): string {
  switch (drop.drop) {
    case "provider_unavailable":
      return BLOCK_WORDS[drop.detail] ?? drop.detail;
    case "model_ignored":
      return "its model is ignored";
    case "model_off":
      return `it is turned off for ${use}`;
    case "account_not_routable":
      return `its account is not used automatically for ${use}`;
    case "model_not_routable":
      return "it is used only when picked";
  }
}

/** The rows a list passed by, with why, in list order. */
export function passedByOf(passedOver: KindOrder["passedOver"], use: string): VoicePassedBy[] {
  return passedOver.map((entry) => ({ key: entry.row.key, why: dropWords(entry, use) }));
}
