/**
 * The harnesses a harness agent can be made on today: Claude Code and Codex.
 * The others are verified through Arc's provider first (plan `harness-agents`,
 * decision 23), and Gemini CLI stays out until it can use Arc's endpoint.
 * Data only, so the creation tools' schemas can name it without loading the
 * creation path.
 */

import type { HarnessId } from "../../canon/harnesses/index.js";

export const CREATABLE_HARNESSES = ["claude", "codex"] as const satisfies readonly HarnessId[];
