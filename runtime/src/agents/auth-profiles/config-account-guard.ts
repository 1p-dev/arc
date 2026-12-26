/**
 * Which account a model set in the config names is a person's to say: what runs on such a setting (a helper's default
 * model, a pick for a need, a hook's model, the summary of a spoken reply) runs as the operator's choice. So an agent
 * may set a model there and never newly name an account with it (`provider/model@account`, or a media model's
 * `profile`). An agent reaches the config through `site_admin` and the config RPCs, and both ask here.
 *
 * Every model setting is read, not a list of them, so a new setting is covered when it is added: any text under a key
 * that names a model, a configured model's own ref, and an alias that stands for one. A provider's own definition (`models.providers`) chooses no account. By value and pure, as
 * `placement-stop-guard.ts` is.
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { ownField } from "../../signed-requests/mcp-auth.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";

const MODEL_KEY = /model/iu;
/** A media model's own fields for its account (`tools.media`). */
const MEDIA_ACCOUNT_KEYS: ReadonlySet<string> = new Set(["profile", "preferredProfile"]);

/** The configured models by ref, each with its `alias`: a model setting may name one by either. */
const MODELS_BY_REF = "agents.defaults.models";

const accountRef = (value: string): string | undefined => {
  const ref = splitTrailingThinkingLevel(value).ref.trim();
  return splitTrailingAuthProfile(ref).profile ? ref : undefined;
};

/** The aliases, in lower case, of the configured models whose ref names an account. */
function aliasesNamingAccounts(config: unknown): Map<string, string> {
  const models = ownField(ownField(ownField(config, "agents"), "defaults"), "models");
  const aliases = new Map<string, string>();
  for (const [key, model] of Object.entries(models && typeof models === "object" ? models : {})) {
    const ref = accountRef(key);
    const alias = ownField(model, "alias");
    if (ref && typeof alias === "string" && alias.trim()) {
      aliases.set(alias.trim().toLowerCase(), ref);
    }
  }
  return aliases;
}

/** `path` to the accounts named at it, one entry for each time, so naming one again in a second place is seen. */
function accountsNamed(config: unknown): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const aliases = aliasesNamingAccounts(config);
  const add = (path: string, named: string) => found.set(path, [...(found.get(path) ?? []), named]);
  const visit = (value: unknown, path: readonly string[], underModel: boolean): void => {
    const at = path.join(".");
    if (typeof value === "string") {
      const bare = splitTrailingThinkingLevel(value).ref.trim().toLowerCase();
      const ref = underModel ? (accountRef(value) ?? aliases.get(bare)) : undefined;
      if (ref && path.at(-1) !== "alias") {
        add(at, ref);
      } else if (at.startsWith("tools.media.") && MEDIA_ACCOUNT_KEYS.has(path.at(-1) ?? "") && value.trim()) {
        add(at, value.trim());
      }
      return;
    }
    if (Array.isArray(value)) {
      // An item goes by its id where it has one, so its place in the list says nothing.
      for (const item of value) {
        const id = (item as { id?: unknown } | null | undefined)?.id;
        visit(item, typeof id === "string" ? [...path, id] : path, underModel);
      }
      return;
    }
    if (value && typeof value === "object" && at !== "models.providers") {
      for (const [key, child] of Object.entries(value)) {
        const keyRef = at === MODELS_BY_REF ? accountRef(key) : undefined;
        if (keyRef) {
          add(at, keyRef);
        }
        visit(child, [...path, key], underModel || MODEL_KEY.test(key));
      }
    }
  };
  visit(config, [], false);
  return found;
}

/** The settings an agent's write would newly name an account in. Empty when there are none. */
export function newlyNamedConfigAccountPaths(before: unknown, after: unknown): string[] {
  const had = accountsNamed(before);
  return [...accountsNamed(after)].flatMap(([path, named]) => {
    const left = [...(had.get(path) ?? [])];
    const isNew = named.some((account) => {
      const index = left.indexOf(account);
      return index < 0 || left.splice(index, 1).length === 0;
    });
    return isNew ? [path] : [];
  });
}

export const CONFIG_ACCOUNT_AGENT_WRITE_REFUSAL =
  "which account a model in the config runs on (provider/model@account) is the operator's to say; an agent sets the model there without an account";
