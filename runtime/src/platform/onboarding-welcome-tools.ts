/**
 * The tools the first-run chat is given before its first ordinary turn.
 *
 * WHY. The tool list leads the request, so a `tools_load` in the middle of a
 * chat makes the provider write the whole prompt to its cache again. A model
 * with a declared deferred universe is spared that (`compat.supportsDeferredToolUniverse`);
 * the free trial's model and most others are not, and the first full welcome
 * paid for seven such loads. The list is what a welcome uses: finishing setup,
 * reading what the operator shows, keeping what it learned, a card for the
 * first result and a reminder, looking an idea up, and a Project on their yes.
 *
 * ONLY THIS CHAT, AND ONLY WHAT ITS AGENT MAY LOAD. The names go through
 * `attachTools`, the gates and the store write `tools_load` makes, onto the
 * onboarding session's own row. A name the agent's policy leaves out is left
 * out here too, and every later turn still filters the row by that policy.
 *
 * NEVER IN THE WAY. The welcome works without it: the agent loads what it
 * lacks. So a failure is logged and the kickoff goes on.
 */
import { createSubsystemLogger } from "../logging/subsystem.js";
import { ONBOARDING_SESSION_KEY } from "./onboarding-constants.js";

const log = createSubsystemLogger("platform/onboarding-welcome-tools");

const WELCOME_AGENT_ID = "main";

export const WELCOME_TOOLS: readonly string[] = [
  "site_admin",
  "operator_notes",
  "onboarding_complete",
  "panel_command",
  "read",
  "edit",
  "write",
  "save_memory",
  "ui_show",
  "ui_update",
  "workspace_write_file",
  "oc_cron",
  "web_search",
  "web_fetch",
  "project_admin",
];

/** Load the welcome's tools into the onboarding chat. Safe to repeat; never throws. */
export async function declareWelcomeTools(): Promise<void> {
  try {
    const { attachTools } = await import("../search/hydrate/attach.runtime.js");
    const { refused } = await attachTools(
      {
        agentId: WELCOME_AGENT_ID,
        sessionKey: ONBOARDING_SESSION_KEY,
        // The onboarding chat is the operator's own. A turn that turns out not
        // to be is still refused its owner-only tools when it runs.
        senderIsOwner: true,
        forAnotherSession: true,
      },
      WELCOME_TOOLS,
    );
    if (refused.length > 0) {
      log.info("some welcome tools were left out", {
        evt: "welcome-tools-refused",
        tools: refused.map((line) => line.name),
      });
    }
  } catch (error) {
    log.warn("the welcome's tools were not declared", {
      evt: "welcome-tools-failed",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
