/**
 * What a person is told when a harness's stored settings (`list-store.ts`) can't be read: what is wrong, and what ends
 * it. One wording for every stop: a start, a resume, an edit and the `harness_pools` tool.
 */

import { harnessDisplayName } from "../../canon/harnesses/index.js";

/**
 * `damaged`: read and broken, so only the operator's reset ends it (`settings-reset.ts`). `unavailable`: the store could
 * not be read just now, and the settings may be fine.
 */
export type HarnessSettingsFault = "damaged" | "unavailable";

export type HarnessSettingsFaultWords = {
  /** What is wrong, with no full stop: it goes on in a sentence. */
  why: string;
  /** What to do about it, in whole sentences. */
  fix: string;
};

export function harnessSettingsFaultWords(harness: string, fault: HarnessSettingsFault): HarnessSettingsFaultWords {
  const name = harnessDisplayName(harness);
  return fault === "damaged"
    ? {
        why: `${name}'s saved settings are damaged`,
        fix: "The operator can reset these settings on Admin, Harnesses.",
      }
    : {
        why: `Arc can't read ${name}'s settings right now`,
        fix: "Try again in a moment. If this keeps happening, restart Arc.",
      };
}

/** The accounts a harness's chat may use can't be told, since stored settings of a harness can't be read. */
export class HarnessSettingsUnreadableError extends Error {
  readonly words: HarnessSettingsFaultWords;
  constructor(harness: string, fault: HarnessSettingsFault) {
    const words = harnessSettingsFaultWords(harness, fault);
    super(`${words.why}. ${words.fix}`);
    this.name = "HarnessSettingsUnreadableError";
    this.words = words;
  }
}

/** The fault a strict read of the settings found (`HarnessPoolRecordReadResult`). */
export function harnessSettingsFaultOf(status: "malformed" | "unavailable"): HarnessSettingsFault {
  return status === "malformed" ? "damaged" : "unavailable";
}
