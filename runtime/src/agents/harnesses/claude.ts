import { CLAUDE_HARNESS } from "../../canon/harnesses/index.js";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import type { HarnessEndpointModel, HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";
import type { HarnessBehaviour } from "./types.js";

const { env, models: naming, slots, foreignModels } = CLAUDE_HARNESS.endpoint;

/** The most models a session's model picker settings describe: a profile on a large provider serves hundreds. */
const MAX_PICKER_OPTIONS = 40;

/**
 * How Claude Code names a served model: the bare id on its own strict surface, the qualified `provider/model` on the
 * translating one, which takes nothing else (`docs/technical/reference/llm-endpoint.md`).
 */
function sendsAs(models: HarnessEndpointModels, model: { id: string; provider?: string }): string {
  const provider = model.provider ?? models.provider;
  return models.surface && provider ? `${provider}/${model.id}` : model.id;
}

/**
 * The variables that point Claude Code's model and its aliases at the ids the endpoint serves. Behind a gateway it runs
 * its own release's default (`claude-opus-4-8` for Claude Code 2.1), which the endpoint does not serve: every turn of
 * roll 120 on mai was a 404. So it is handed the session's model, and for each alias it picks by itself (background
 * work, subagents) the served model the catalogue names by that alias, or the session's own when none is; the older
 * small-fast variable is set with the Haiku one. Arc sets no `CLAUDE_CODE_SUBAGENT_MODEL`, which would override a
 * subagent's own choice. On the translating surface every id is qualified, and a session on a model Claude Code does
 * not describe (a GPT one) is told that model's real window, since it would otherwise assume 200k.
 */
export function claudeCodeModelEnvironment(models: HarnessEndpointModels | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!models) {
    return out;
  }
  const main = models.main
    ? models.served.find((model) => model.id === models.main && isOwnProvider(models, model))
    : undefined;
  const mainId = models.main ? sendsAs(models, main ?? { id: models.main }) : undefined;
  if (mainId) {
    out[slots.main] = mainId;
  }
  for (const [alias, variable] of Object.entries(slots.aliases)) {
    const served = models.served.find((model) => model.names[naming.key] === alias);
    const id = served ? sendsAs(models, served) : mainId;
    if (id) {
      out[variable] = id;
    }
  }
  const smallFast = out[slots.aliases[slots.smallFast.alias]];
  if (smallFast) {
    out[slots.smallFast.env] = smallFast;
  }
  if (models.surface && main && main.names[naming.key] === undefined && main.contextWindow) {
    out[foreignModels.windowEnv] = String(main.contextWindow);
  }
  return out;
}

/** Whether a served model is from the session model's provider (every one is, unless its profile spans several). */
function isOwnProvider(models: HarnessEndpointModels, model: HarnessEndpointModel): boolean {
  return model.provider === undefined || model.provider === models.provider;
}

/**
 * Claude Code's model picker settings for a session on the translating surface: each served model it does not describe,
 * the session's own first, mapped to the catalogue's model of its own family that it handles as (`behavesAs`), so it
 * keeps its normal prompt profile rather than its unknown-model one, which puts the agent roster in a `system` message.
 * None on the strict surface, where every model is one it knows.
 */
export function claudeCodeForeignModelSettings(
  models: HarnessEndpointModels | undefined,
): Record<string, unknown> | undefined {
  if (!models?.surface) {
    return undefined;
  }
  const behavesAs = curatedRowsForProvider(CLAUDE_HARNESS.provider).find(
    (row) => row.harnessNames?.[naming.key] === foreignModels.behavesAsAlias,
  )?.id;
  const foreign = models.served.filter((model) => model.names[naming.key] === undefined);
  const ordered = [
    ...foreign.filter((model) => model.id === models.main && isOwnProvider(models, model)),
    ...foreign.filter((model) => !(model.id === models.main && isOwnProvider(models, model))),
  ].slice(0, MAX_PICKER_OPTIONS);
  if (!behavesAs || ordered.length === 0) {
    return undefined;
  }
  return {
    modelPicker: {
      options: ordered.map((model) => ({ model: sendsAs(models, model), label: sendsAs(models, model), behavesAs })),
    },
  };
}

/**
 * Claude Code deletes a conversation's transcript once it is older than `cleanupPeriodDays` (30 by default), and a
 * conversation is what Arc resumes a harness's session from, by its id. Its config folder is Arc's and holds no settings
 * of Arc's, and on a paired computer Claude Code reads only the project's settings, so the person's own
 * `~/.claude/settings.json` (36500 on Frank's PC) never reached it (25 Nov 2026, Frank: "do we switch off claude code's
 * recycling/archiving of old sessions properly?"). It is handed to each session's Claude Code with its own settings.
 */
export const CLAUDE_CODE_KEEP_CONVERSATIONS = { cleanupPeriodDays: 36_500 } as const;

/**
 * Claude Code reads the base URL and a bearer token from its environment, and the token outranks a saved sign-in. It
 * runs in a config folder of Arc's (`CLAUDE_CONFIG_DIR`, `<state>/claude/arc-endpoint`, or Arc's folder for it on a
 * paired computer), never the gateway user's `~/.claude`, where the toolbox projection keeps the operator's own Claude
 * sign-in for their own use of the CLI (re-review of lane W, A): every harness has a home of its own. The folder holds
 * no settings of Arc's, so the installer only makes it, owner-only. A per-session key goes in the environment, and what
 * a session alone needs of its settings (its foreign models' picker entries) goes in the settings the adapter hands
 * that session's Claude Code.
 */
export const CLAUDE_BEHAVIOUR: HarnessBehaviour = {
  endpoint: {
    environment: ({ baseUrl, token, models }, home) => ({
      [CLAUDE_HARNESS.settings.homeEnv]: home.dir,
      [env.baseUrl]: baseUrl,
      [env.token]: token, // secret-scan-ok: hands the session's key on, no literal
      ...claudeCodeModelEnvironment(models),
    }),
    files: async () => ({}),
    sessionSettings: ({ models }) => ({ ...CLAUDE_CODE_KEEP_CONVERSATIONS, ...claudeCodeForeignModelSettings(models) }),
  },
};
