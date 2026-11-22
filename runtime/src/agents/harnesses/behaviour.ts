import type { HarnessId } from "../../canon/harnesses/index.js";
import { CLAUDE_BEHAVIOUR } from "./claude.js";
import { CODEX_BEHAVIOUR } from "./codex.js";
import { COPILOT_BEHAVIOUR } from "./copilot.js";
import { GEMINI_BEHAVIOUR } from "./gemini.js";
import { KIMI_BEHAVIOUR } from "./kimi.js";
import { OPENCODE_BEHAVIOUR } from "./opencode.js";
import { PI_BEHAVIOUR } from "./pi.js";
import type { HarnessBehaviour } from "./types.js";

const BEHAVIOURS: Readonly<Record<HarnessId, HarnessBehaviour>> = {
  claude: CLAUDE_BEHAVIOUR,
  codex: CODEX_BEHAVIOUR,
  kimi: KIMI_BEHAVIOUR,
  opencode: OPENCODE_BEHAVIOUR,
  pi: PI_BEHAVIOUR,
  gemini: GEMINI_BEHAVIOUR,
  copilot: COPILOT_BEHAVIOUR,
};

/** What a harness does with its definition: its endpoint settings and what readies its own login. */
export function harnessBehaviour(id: HarnessId): HarnessBehaviour {
  return BEHAVIOURS[id];
}
