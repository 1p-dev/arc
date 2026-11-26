/**
 * The harnesses a harness agent can be made on: Claude Code, Codex, and Kimi
 * Code and OpenCode, once lane F verified them through Arc's provider (plan
 * `harness-agents`, decision 23; the orchestrator, 21 Nov 2026), then Gemini CLI
 * and GitHub Copilot CLI (Frank, 22 Nov 2026: "yes"). OpenCode through Arc's
 * endpoint has an open failure (arc issue #155). Gemini CLI runs on its own
 * sign-in only, a Gemini API key from the Vault, since Arc's endpoint does not
 * serve its wire. Pi is no harness any more (Frank, 22 Nov 2026: Arc's own
 * agents run on Pi's core already). Antigravity CLI runs on the person's own
 * Google sign-in, on the paired computer where it was made, and nowhere else
 * (Frank, 26 Nov 2026).
 * Data only, so the creation tools' schemas can name it without loading the
 * creation path.
 */

import type { HarnessId } from "../../canon/harnesses/index.js";

export const CREATABLE_HARNESSES = [
  "claude",
  "codex",
  "kimi",
  "opencode",
  "gemini",
  "copilot",
  "antigravity",
] as const satisfies readonly HarnessId[];
