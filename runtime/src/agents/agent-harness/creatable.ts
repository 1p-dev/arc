/**
 * The harnesses a harness agent can be made on: Claude Code, Codex, Kimi Code,
 * OpenCode, GitHub Copilot CLI and Antigravity CLI. Pi was removed on 22 Nov
 * 2026; Gemini CLI was removed on 15 Dec 2026 (D-1215). Antigravity CLI runs on
 * the person's own Google sign-in, on the paired computer where it was made,
 * and nowhere else (Frank, 26 Nov 2026).
 * Data only, so the creation tools' schemas can name it without loading the
 * creation path.
 */

import type { HarnessId } from "../../canon/harnesses/index.js";

export const CREATABLE_HARNESSES = [
  "claude",
  "codex",
  "kimi",
  "opencode",
  "copilot",
  "antigravity",
] as const satisfies readonly HarnessId[];
