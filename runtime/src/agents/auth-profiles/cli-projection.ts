/**
 * Projecting a freshly connected credential into the external CLIs (Claude
 * Code, Codex) so they sign in as the same account the runtime just connected.
 *
 * Best effort by design: a CLI that is not installed, or a profile the operator
 * has not selected, is a reason to skip, never a reason to fail a sign-in that
 * already succeeded.
 */

import { textFromUnknown } from "../../shared/unknown-text.js";
import type { CliHarness } from "../claude-cli-provision.js";
import type { Logger } from "./account-identity.js";
import type { AuthProfileStore as CoreAuthProfileStore } from "./types.js";

export async function projectCliCredentials(
  harness: CliHarness,
  log: Logger,
  source: string,
  store?: CoreAuthProfileStore,
  onlyIfProfileId?: string,
): Promise<void> {
  try {
    const { provisionCliFromCanonical } = await import("../claude-cli-provision.js");
    const res = await provisionCliFromCanonical(harness, {
      ...(store ? { store } : {}),
      ...(onlyIfProfileId ? { onlyIfProfileId } : {}),
    });
    if (res.provisioned) {
      const scope = res.scopeSource ? `, scope=${res.scopeSource}` : "";
      log.info(`[${harness}-cli] login projected (${source}${scope})`);
    } else {
      log.info(`[${harness}-cli] login projection skipped (${source}): ${res.reason}`);
    }
  } catch (err) {
    log.warn(`[${harness}-cli] login projection failed (${source}), continuing: ${textFromUnknown(err)}`);
  }
}
