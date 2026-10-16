/**
 * Canon fact: what the product calls the operator and the main agent before
 * either has a name (operator ruling of 2026-10-16).
 *
 * The operator is **Player One** until they give a name: the product's name,
 * because the person at the controls is player one. The main agent is
 * **Ready** until the operator names it, which is the first thing onboarding
 * asks (`ONBOARDING_OPENING_LINE` in `platform/onboarding-kickoff.ts`).
 *
 * DEFAULTS, NEVER MIGRATIONS. Both apply only where no name is set: a fresh
 * install's seed config and built-in profile, an operator card that still
 * holds a placeholder, an agent entry with no name. A name an instance already
 * has is kept, "Player One" on an older install's main agent included.
 *
 * The copies that cannot import this module are pinned by
 * `default-names.test.ts`: the seed config (`ops/deploy/1p.json`), the main
 * agent's built-in profile and the first-run playbook
 * (`ops/deploy/templates/BOOTSTRAP.md`).
 */

import { DEFAULT_AGENT_ID } from "../routing/session-key.js";
import { PRODUCT_NAME } from "./product-name.js";

/** The operator's name until they give one: the product's own. */
export const DEFAULT_OPERATOR_NAME = PRODUCT_NAME;

/** The main agent's name until the operator names it. */
export const DEFAULT_MAIN_AGENT_NAME = "Ready";

/**
 * The name an agent shows while it has none of its own: Ready for the main
 * agent, undefined for any other (each reader keeps its own last resort, such
 * as the agent id).
 */
export function defaultAgentName(agentId: string | null | undefined): string | undefined {
  return agentId?.trim().toLowerCase() === DEFAULT_AGENT_ID ? DEFAULT_MAIN_AGENT_NAME : undefined;
}
