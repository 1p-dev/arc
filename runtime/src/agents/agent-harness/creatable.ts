/**
 * The harnesses a harness agent can be made on: Claude Code, Codex, and Kimi
 * Code and OpenCode, once lane F verified them through Arc's provider (plan
 * `harness-agents`, decision 23; the orchestrator, 21 Nov 2026). OpenCode
 * through Arc's endpoint has an open failure (arc issue #155). Gemini CLI stays
 * out until it can use Arc's endpoint. Pi is no harness any more (Frank, 22 Nov
 * 2026: Arc's own agents run on Pi's core already).
 * Data only, so the creation tools' schemas can name it without loading the
 * creation path.
 */

import type { HarnessId } from "../../canon/harnesses/index.js";

export const CREATABLE_HARNESSES = ["claude", "codex", "kimi", "opencode"] as const satisfies readonly HarnessId[];
