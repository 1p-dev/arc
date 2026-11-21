import { CLAUDE_HARNESS } from "../../canon/harnesses/index.js";
import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";
import type { HarnessBehaviour } from "./types.js";

const { env, models: naming, slots } = CLAUDE_HARNESS.endpoint;

/**
 * The variables that point Claude Code's model and its aliases at the ids the endpoint serves. Behind a gateway it runs
 * its own release's default (`claude-opus-4-8` for Claude Code 2.1), which the endpoint does not serve: every turn of
 * roll 120 on mai was a 404. So it is handed the session's model, and for each alias it picks by itself (background
 * work, subagents) the served model the catalogue names by that alias, or the session's own when none is; the older
 * small-fast variable is set with the Haiku one. Arc sets no `CLAUDE_CODE_SUBAGENT_MODEL`, which would override a
 * subagent's own choice.
 */
export function claudeCodeModelEnvironment(models: HarnessEndpointModels | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (models?.main) {
    out[slots.main] = models.main;
  }
  for (const [alias, variable] of Object.entries(slots.aliases)) {
    const served = models?.served.find((model) => model.names[naming.harness] === alias)?.id ?? models?.main;
    if (served) {
      out[variable] = served;
    }
  }
  const smallFast = out[slots.aliases[slots.smallFast.alias]];
  if (smallFast) {
    out[slots.smallFast.env] = smallFast;
  }
  return out;
}

/**
 * Claude Code reads the base URL and a bearer token from its environment, and the token outranks a saved sign-in, so
 * the session's key serves it whatever `~/.claude` holds. Its only settings file is shared by every session and the
 * operator's own use, so a per-session key goes in the environment.
 */
export const CLAUDE_BEHAVIOUR: HarnessBehaviour = {
  endpoint: {
    environment: ({ baseUrl, token, models }) => ({
      [env.baseUrl]: baseUrl,
      [env.token]: token, // secret-scan-ok: hands the session's key on, no literal
      ...claudeCodeModelEnvironment(models),
    }),
  },
};
