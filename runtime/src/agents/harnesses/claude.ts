import { CLAUDE_HARNESS } from "../../canon/harnesses/index.js";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import type { HarnessEndpointModel, HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";
import type { HarnessBehaviour } from "./types.js";

const { env, models: naming, slots, foreignModels, wire } = CLAUDE_HARNESS.endpoint;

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
 * work, subagents) the served model the catalogue names by that alias, or the session's own when none is (for `fable`,
 * none: its own `claude-fable-5-2` is what it asked for before Arc set the variable, `slots.unsetWhenUnnamed`); the older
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
    const id = served
      ? sendsAs(models, served)
      : (slots.unsetWhenUnnamed as readonly string[]).includes(alias)
        ? undefined
        : mainId;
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
 * The catalogue row Claude Code should handle `id` as: for a row that took a name or a default from another in this
 * build (`defaultFromTaken`), the row that held it, which a Claude Code of this adapter's release knows; Arc cannot
 * tell which models the bundled Claude Code knows, so it is always the held row. Undefined for any other row.
 */
function heldRowOf(id: string): string | undefined {
  const taken = curatedRowsForProvider(CLAUDE_HARNESS.provider).find((row) => row.id === id)?.defaultFromTaken;
  return taken?.harnessNames?.[naming.key] ?? taken?.recommended;
}

/**
 * Claude Code's model picker settings for a session.
 *
 * - Each served model it has no name for, the session's own first, so it lists them and Arc may switch an open session
 *   to one (Arc sends only a model the harness lists). On the translating surface each is mapped to the catalogue's
 *   model of its own family that it handles as (`behavesAs`), so it keeps its normal prompt profile rather than its
 *   unknown-model one, which puts the agent roster in a `system` message. On its own strict surface only the session
 *   provider's are listed (a model of another provider there would be served as the session's own), and they are
 *   Anthropic's, which it handles as themselves: a row that moved off a name (Opus 5.5 once `opus` names Opus 5.6), or
 *   one the catalogue never named (Sonnet 4.6).
 * - On either surface, each served row that took a default in this build, handled as the row that held it: a newer
 *   model than the bundled Claude Code knows is otherwise handled as an unknown one (its pricing and prompt profile),
 *   whether it is the session's own model or picked. While it waits for evidence (`served-models.ts`) the entry also
 *   lists it, so a pick of it in an open session reaches it by its id, and a call it serves is the evidence.
 *
 * Probed with claude-agent-acp 0.109.0 and its bundled Claude Code against a local stand-in endpoint (22 Dec 2026):
 * unnamed rows are listed and a pick of one is asked for by its id; an entry for a model behind one of its names is not
 * listed twice, and its `behavesAs` still applies to that model, the session's own included.
 */
export function claudeCodeForeignModelSettings(
  models: HarnessEndpointModels | undefined,
): Record<string, unknown> | undefined {
  if (!models) {
    return undefined;
  }
  const strict = !models.surface;
  // On its own strict surface, only what that surface serves: the session provider's rows on its own wire. A provider
  // with rows on several wires (Player One Provider) would otherwise list a GPT row there, served as the session's own.
  const candidates = strict
    ? models.served.filter((model) => isOwnProvider(models, model) && (model.api === undefined || model.api === wire))
    : models.served;
  // Each served row that took a default, handled as the row that held it, on either surface; first, so the limit on
  // entries never drops one.
  const handledAsHeld = candidates.flatMap((model) => {
    const held = isClaudeRow(models, model) ? heldRowOf(model.id) : undefined;
    const id = sendsAs(models, model);
    return held ? [{ model: id, label: id, behavesAs: held }] : [];
  });
  const foreign = candidates.filter(
    (model) =>
      model.names[naming.key] === undefined && !handledAsHeld.some((entry) => entry.model === sendsAs(models, model)),
  );
  const ordered = [
    ...foreign.filter((model) => model.id === models.main && isOwnProvider(models, model)),
    ...foreign.filter((model) => !(model.id === models.main && isOwnProvider(models, model))),
  ].slice(0, Math.max(0, MAX_PICKER_OPTIONS - handledAsHeld.length));
  let rest: Array<{ model: string; label: string; behavesAs?: string }>;
  if (strict) {
    rest = ordered.map((model) => ({ model: model.id, label: model.id }));
  } else {
    const named = curatedRowsForProvider(CLAUDE_HARNESS.provider).find(
      (row) => row.harnessNames?.[naming.key] === foreignModels.behavesAsAlias,
    )?.id;
    const behavesAs = named ? (heldRowOf(named) ?? named) : undefined;
    rest = behavesAs
      ? ordered.map((model) => ({ model: sendsAs(models, model), label: sendsAs(models, model), behavesAs }))
      : [];
  }
  const options = [...handledAsHeld, ...rest];
  return options.length > 0 ? { modelPicker: { options } } : undefined;
}

/** Whether a served model is one of the catalogue's Claude rows (its provider is the Claude harness's). */
function isClaudeRow(models: HarnessEndpointModels, model: HarnessEndpointModel): boolean {
  return (model.provider ?? models.provider) === CLAUDE_HARNESS.provider;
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
