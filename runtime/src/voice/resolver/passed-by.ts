import type { KindDrop, KindOrder } from "../../agents/routing/kind-resolver.js";
import type { VoicePassedBy } from "./answer.js";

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
};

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
