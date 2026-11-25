/**
 * The harness's reporting settings as its session starts, read from its stored record (`reporting.ts` says what they
 * are), and the write of the operator's choice.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { HarnessSettingChoice } from "./list.js";
import { readHarnessPoolRecord, writeHarnessPoolRecord } from "./list-store.js";
import { type HarnessSessionReporting, resolveHarnessSessionReporting, withHarnessSetting } from "./reporting.js";

const log = createSubsystemLogger("gateway/harness-pool");

/**
 * Both settings for a session of `harness` starting now. A record that cannot be read gives both off, the default:
 * the opt-outs are set, so a failed read never sends what the operator has not turned on.
 */
export function readHarnessSessionReporting(harness: string): HarnessSessionReporting {
  try {
    return resolveHarnessSessionReporting(readHarnessPoolRecord(harness));
  } catch (error) {
    log.warn(`evt=harness-reporting-unread harness=${harness} error=${String(error)}`);
    return { reporting: false, connectors: false };
  }
}

/** The operator's choice for one setting of a harness, or its default back (`"default"`). */
export function writeHarnessSetting(
  harness: string,
  setting: "reporting" | "connectors",
  value: HarnessSettingChoice | "default",
): void {
  writeHarnessPoolRecord(harness, withHarnessSetting(readHarnessPoolRecord(harness), setting, value));
}
