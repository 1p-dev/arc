import {
  ANTIGRAVITY_UPSTREAM as ANTIGRAVITY,
  readRouterUpstreamChannel as readCliProxyUpstreamChannel,
  ROUTER_CHANNEL_MAKER_BY_PREFIX as MAKER_BY_PREFIX,
  type RouterChannelReading as CliProxyChannelReading,
} from "player-one/plugin-sdk/router-model-map";
import type {
  EnrichedRouterModel,
  ProviderDescribeUpstreamsContext,
  RouterManagementAccount,
  RouterManagementView,
  RouterModelUpstream,
  RouterUpstream,
  RouterUpstreamAccount,
  RouterUpstreamKind,
} from "player-one/plugin-sdk/router-provider";
import { cliProxyAccountStatus } from "./account-status.js";

export { readCliProxyUpstreamChannel, type CliProxyChannelReading };

/** `owned_by` values that name a company, with what a person reads for it. */
const COMPANIES: Readonly<Record<string, { company: string; label: string }>> = {
  anthropic: { company: "anthropic", label: "Anthropic" },
  claude: { company: "anthropic", label: "Anthropic" },
  openai: { company: "openai", label: "OpenAI" },
  google: { company: "google", label: "Google" },
  gemini: { company: "google", label: "Google" },
  xai: { company: "xai", label: "xAI" },
  "x-ai": { company: "xai", label: "xAI" },
  moonshot: { company: "moonshot", label: "Moonshot" },
  moonshotai: { company: "moonshot", label: "Moonshot" },
  mistral: { company: "mistral", label: "Mistral" },
  deepseek: { company: "deepseek", label: "DeepSeek" },
  zai: { company: "zai", label: "Z.AI" },
  minimax: { company: "minimax", label: "MiniMax" },
  meta: { company: "meta", label: "Meta" },
  cognition: { company: "cognition", label: "Cognition" },
};

const SLUG_RE = /[^a-z0-9]+/g;

/**
 * What is behind a CLIProxyAPI router, read from its own model list (source
 * `model-list`): Antigravity's own ids under Antigravity, a sign-in plan the
 * router names; every other id under the company its `owned_by` names, with the
 * plan not known (kind `unknown`), since a client key cannot see which plan or
 * account serves it. A bare id the list says Antigravity owns goes under its
 * maker's company instead, for the reason above. An `owned_by` that names no
 * company (an openai-compatibility entry) gets an upstream of its own.
 */
export function describeCliProxyUpstreamsFromModelList(
  ctx: Pick<ProviderDescribeUpstreamsContext, "models">,
): RouterUpstream[] {
  const byId = new Map<string, RouterUpstream>();
  const add = (seed: Omit<RouterUpstream, "models" | "accounts" | "source">, modelId: string) => {
    const existing = byId.get(seed.id);
    if (existing) {
      existing.models.push(modelId);
      return;
    }
    byId.set(seed.id, { ...seed, accounts: [], models: [modelId], source: "model-list" });
  };
  for (const raw of ctx.models) {
    const id = raw.id.trim();
    if (!id) {
      continue;
    }
    if (readCliProxyUpstreamChannel(raw)) {
      add({ id: ANTIGRAVITY.kind, company: "google", kind: "subscription", label: ANTIGRAVITY.label }, id);
      continue;
    }
    const ownedBy = raw.ownedBy?.trim().toLowerCase() ?? "";
    const named = COMPANIES[ownedBy];
    const maker =
      ownedBy === ANTIGRAVITY.kind
        ? MAKER_BY_PREFIX.find(([prefix]) => id.toLowerCase().startsWith(prefix))?.[1]
        : undefined;
    const company = named ?? (maker ? COMPANIES[maker] : undefined);
    if (company) {
      add({ id: company.company, company: company.company, kind: "unknown", label: company.label }, id);
      continue;
    }
    const slug = ownedBy
      .replace(SLUG_RE, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 31);
    if (!slug) {
      continue;
    }
    add({ id: `compat:${slug}`, company: slug, kind: "unknown", label: raw.ownedBy?.trim().slice(0, 40) ?? slug }, id);
  }
  return [...byId.values()];
}

type UpstreamSeed = { id: string; label: string; kind: RouterUpstreamKind };

/**
 * CLIProxyAPI's credential types as upstreams (plan-v2 B0's table): a sign-in is its plan (`claude` is Claude Code), a
 * key is the company's API (a `claude` key is the Anthropic API). An API upstream keeps the model-list source's
 * company id (`anthropic`, `openai`, `xai`), and Antigravity keeps `antigravity`, so ids stay stable across sources
 * where they mean the same thing; a sign-in plan the model list can't see gets its own id (`claude-code`, `codex`).
 */
const CREDENTIAL_TYPES: Readonly<Record<string, { company: string; signIn: UpstreamSeed; key: UpstreamSeed }>> = {
  claude: {
    company: "anthropic",
    signIn: { id: "claude-code", label: "Claude Code", kind: "subscription" },
    key: { id: "anthropic", label: "Anthropic API", kind: "api" },
  },
  codex: {
    company: "openai",
    signIn: { id: "codex", label: "Codex", kind: "subscription" },
    key: { id: "openai", label: "OpenAI API", kind: "api" },
  },
  antigravity: {
    company: "google",
    signIn: { id: "antigravity", label: "Antigravity", kind: "subscription" },
    key: { id: "antigravity", label: "Antigravity", kind: "subscription" },
  },
  xai: {
    company: "xai",
    signIn: { id: "grok", label: "Grok", kind: "subscription" },
    key: { id: "xai", label: "xAI API", kind: "api" },
  },
  kimi: {
    company: "moonshot",
    signIn: { id: "kimi-code", label: "Kimi Code", kind: "subscription" },
    key: { id: "moonshot", label: "Kimi API", kind: "api" },
  },
  gemini: {
    company: "google",
    signIn: { id: "gemini", label: "Gemini", kind: "subscription" },
    key: { id: "gemini-api", label: "Gemini API", kind: "api" },
  },
  "gemini-cli": {
    company: "google",
    signIn: { id: "gemini-cli", label: "Gemini CLI", kind: "subscription" },
    key: { id: "gemini-cli", label: "Gemini CLI", kind: "subscription" },
  },
  vertex: {
    company: "google",
    signIn: { id: "vertex", label: "Vertex AI", kind: "api" },
    key: { id: "vertex", label: "Vertex AI", kind: "api" },
  },
  aistudio: {
    company: "google",
    signIn: { id: "aistudio", label: "AI Studio", kind: "api" },
    key: { id: "aistudio", label: "AI Studio", kind: "api" },
  },
};

/** An openai-compatibility entry's credential type: `openai-compatibility` or `openai-compatibility-<name>`. */
const COMPAT_TYPE_RE = /^openai-compatibility(?:-(?<name>.+))?$/u;

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(SLUG_RE, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 31);
}

export type CliProxyCredentialUpstream = UpstreamSeed & { company: string };

/** The upstream one account belongs to, by its credential type; an unknown type is its own, kind unknown. */
function upstreamSeedFor(
  account: Pick<RouterManagementAccount, "type" | "signIn">,
): CliProxyCredentialUpstream | undefined {
  const known = CREDENTIAL_TYPES[account.type];
  if (known) {
    return { ...(account.signIn ? known.signIn : known.key), company: known.company };
  }
  const compat = COMPAT_TYPE_RE.exec(account.type);
  if (compat) {
    const name = slug(compat.groups?.name ?? "openai-compatibility");
    return name
      ? { id: `compat:${name}`, label: compat.groups?.name ?? "OpenAI-compatible", kind: "api", company: name }
      : undefined;
  }
  const name = slug(account.type);
  return name ? { id: name, label: account.type.slice(0, 40), kind: "unknown", company: name } : undefined;
}

/**
 * Resolve the canonical upstream family (`id`, `label`, `kind`, `company`) for a CLIProxyAPI credential entry,
 * sharing the single `CREDENTIAL_TYPES` mapping used by model-picker grouping (`describeCliProxyUpstreamsFromManagement`).
 */
export function resolveCliProxyCredentialUpstream(
  type: string,
  signIn: boolean,
): CliProxyCredentialUpstream | undefined {
  return upstreamSeedFor({ type, signIn });
}

/** What a person reads for one account: a sign-in's label or email; a key by its plan and number, never itself. */
function accountLabel(account: RouterManagementAccount, planLabel: string, keyNumber: number): string {
  return account.signIn ? (account.label ?? account.email ?? planLabel) : `${planLabel} key ${keyNumber}`;
}

/**
 * What is behind a CLIProxyAPI router from its management API (source `management`): one upstream per plan, with its
 * accounts and the models those accounts serve. A model two plans serve (Claude Opus on Claude Code and Antigravity)
 * is in both. A listed id no account claims falls back to the model-list reading, unless that would land it in a plan
 * the router didn't name for it.
 */
export function describeCliProxyUpstreamsFromManagement(
  management: RouterManagementView,
  listed: ProviderDescribeUpstreamsContext["models"],
): RouterUpstream[] {
  const byId = new Map<string, RouterUpstream>();
  const keyNumbers = new Map<string, number>();
  const plans = new Map<string, Set<string | undefined>>();
  for (const account of management.accounts) {
    const seed = upstreamSeedFor(account);
    if (!seed) {
      continue;
    }
    let upstream = byId.get(seed.id);
    if (!upstream) {
      upstream = {
        id: seed.id,
        company: seed.company,
        kind: seed.kind,
        label: seed.label,
        accounts: [],
        models: [],
        source: "management",
      };
      byId.set(seed.id, upstream);
    }
    const keyNumber = account.signIn ? 0 : (keyNumbers.get(seed.id) ?? 0) + 1;
    keyNumbers.set(seed.id, keyNumber);
    const { status, retryAt } = cliProxyAccountStatus(account, management.observedAt);
    const entry: RouterUpstreamAccount = {
      ref: account.ref,
      label: accountLabel(account, seed.label, keyNumber),
      status,
      ...(retryAt !== undefined ? { retryAt } : {}),
    };
    upstream.accounts.push(entry);
    plans.set(seed.id, (plans.get(seed.id) ?? new Set()).add(account.plan));
    for (const model of account.models) {
      if (!upstream.models.includes(model.id)) {
        upstream.models.push(model.id);
      }
    }
  }
  // The plan's own name (Codex `plus`) only when every account on it says the same.
  for (const [id, named] of plans) {
    const [only] = [...named];
    const upstream = byId.get(id);
    if (upstream && named.size === 1 && only) {
      upstream.plan = only;
    }
  }
  const claimed = new Set([...byId.values()].flatMap((upstream) => upstream.models));
  const leftover = listed.filter((raw) => !claimed.has(raw.id.trim()));
  for (const fallback of describeCliProxyUpstreamsFromModelList({ models: leftover })) {
    const existing = byId.get(fallback.id);
    if (!existing) {
      byId.set(fallback.id, fallback);
    } else if (fallback.kind !== "unknown" && existing.kind === fallback.kind) {
      // The list itself names the plan (Antigravity's own ids): the router says this plan serves them.
      existing.models.push(...fallback.models.filter((id) => !existing.models.includes(id)));
    }
    // Otherwise the id would claim a plan the router didn't name for it: those rows go under "Other".
  }
  return [...byId.values()];
}

/**
 * What is behind a CLIProxyAPI router: from its management API when core read it (a management key is linked), else
 * from its own model list.
 */
export function describeCliProxyUpstreams(ctx: ProviderDescribeUpstreamsContext): RouterUpstream[] {
  return ctx.management
    ? describeCliProxyUpstreamsFromManagement(ctx.management, ctx.models)
    : describeCliProxyUpstreamsFromModelList(ctx);
}
