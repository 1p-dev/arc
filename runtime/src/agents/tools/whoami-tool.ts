/**
 * whoami / providers_info -- let an agent see which model + provider account it
 * is actually running on, and what providers are configured on this instance.
 *
 * Deliberately thin wrappers over the same in-process functions the runtime
 * already uses -- no reimplementation of model resolution or auth parsing:
 *   - getSessionContextUsage(sessionKey): the model + provider for this session
 *     (read from the session store -- the session's modelOverride when the operator
 *     has switched models, else the model the session last ran with), plus
 *     context-window fullness. Same source that backs oc_context_usage.
 *   - checkOnboardStatus(stateDir) + backfillAccountProfiles(): the configured
 *     providers and the parsed signed-in account behind each OAuth subscription
 *     (email, branded plan, org, raw `details`) -- exactly what onboard.status
 *     hands the settings UI. The access token is never exposed; only the parsed
 *     profile is.
 */

import { accountDisplayName } from "../../canon/account-name.js";
import { ownerBillingToPhrase, resolveOwnerBilling } from "../../canon/owner-billing.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { providerConsumerLabel } from "../../canon/provider-account-subject.js";
import { getSessionContextUsage, readSessionModelCompactionPolicy } from "../../sessions/context-usage.js";
import { harnessContextWords } from "../../sessions/harness-context-report.js";
import { resolveSessionAccount } from "../../sessions/session-account.js";
import { loadSessionMeta } from "../../sessions/session-files.js";
import { backfillAccountProfiles } from "../auth-profiles/account-identity.js";
import { checkOnboardStatus, type OnboardStatus, type ProviderInfo } from "../auth-profiles/onboard-status.js";
import { autoChoiceWords } from "../auto-model/precedence.js";
import { resolveContextWindowInfo } from "../context-window-guard.js";
import { lookupContextTokens } from "../context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { resolveProviderDisplay } from "../providers/provider-display.js";
import { formatRouterDegradationNotices, getCachedRouterCapabilities } from "../providers/router-capabilities.js";
import { currentTurnUseScope, effectiveTurnUseContext } from "../turn-use-scope.js";
import { readAccountUsage } from "./account-usage-load.js";
import {
  automaticRoutingStatus,
  findRoutingUnavailable,
  readRoutingUnavailableModels,
} from "./model-routing-status.js";
import {
  stripSandboxedAccountProfile,
  stripSandboxedAccountRow,
  stripSandboxedRouterAccount,
} from "./providers-sandbox-emails.js";
import { billingWords } from "./routing-row-words.js";
import { unknownSandboxedAccount, withSandboxedProfileIds } from "./sandboxed-profile-ids.js";
import { getResolvedSessionEffort } from "./session-effort.js";
import { readWhoamiServedBy } from "./whoami-served-by.js";

const NOOP_LOG = { info: () => {}, warn: () => {}, error: () => {} };

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/** Configured providers + their (freshly backfilled) accounts -- the
 *  onboard.status data, resolved in-process. Best-effort on the backfill so a
 *  flaky provider endpoint never fails the tool. */
async function loadProviderStatus(): Promise<OnboardStatus> {
  const stateDir = resolvePlayerOneStateDir();
  const status = checkOnboardStatus(stateDir);
  try {
    await backfillAccountProfiles(stateDir, status, NOOP_LOG);
  } catch {
    // Show whatever is already stored.
  }
  return status;
}

function findProvider(status: OnboardStatus, provider: string | null): ProviderInfo | undefined {
  if (!provider) {
    return undefined;
  }
  const p = provider.toLowerCase();
  // Prefer the OAuth/profile entry (it carries the account); fall back to any.
  return (
    status.providers.find((x) => x.provider.toLowerCase() === p && x.source === "profile") ??
    status.providers.find((x) => x.provider.toLowerCase() === p)
  );
}

/** The exact account (auth profile) by its id, e.g. "anthropic:default". */
function findProviderById(status: OnboardStatus, profileId: string | null): ProviderInfo | undefined {
  if (!profileId) {
    return undefined;
  }
  return status.providers.find((x) => x.id === profileId);
}

/** The fields of the plugin tool context (`PlayerOnePluginToolContext`) whoami reads; it is handed the whole context. */
export type WhoamiRegistrationContext = {
  sessionKey?: string;
  modelProvider?: string;
  modelId?: string;
  /** The account serving the attempt that built this tool: authoritative during a fallback or an account move. */
  authProfileId?: string;
  /** A sandboxed session reads no account email: `servedBy` names a router account by its plan and number. */
  sandboxed?: boolean;
};

function cleanText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sameModelIdentity(
  providerA: string | null | undefined,
  modelA: string | null | undefined,
  providerB: string | null | undefined,
  modelB: string | null | undefined,
): boolean {
  const mA = cleanText(modelA)?.toLowerCase();
  const mB = cleanText(modelB)?.toLowerCase();
  if (!mA || !mB || mA !== mB) {
    return false;
  }
  const pA = cleanText(providerA)?.toLowerCase();
  const pB = cleanText(providerB)?.toLowerCase();
  if (pA && pB && pA !== pB) {
    return false;
  }
  return true;
}

export function createWhoamiTool(registrationCtx?: WhoamiRegistrationContext) {
  const registrationSessionKey = typeof registrationCtx?.sessionKey === "string" ? registrationCtx.sessionKey : "";
  const registrationModelProvider = cleanText(registrationCtx?.modelProvider);
  const registrationModelId = cleanText(registrationCtx?.modelId);
  const registrationAuthProfileId = cleanText(registrationCtx?.authProfileId);
  return {
    name: "whoami",
    label: "Who am I (model + account)",
    description:
      "Self-check the MODEL and PROVIDER ACCOUNT this agent is actually running on. Returns the live session model + provider, whether automatic routing currently skips that model, what Arc chose for this chat and by which route (`auto`), the session's effort (thinking) level and fast-mode toggle, context-window fullness, and the signed-in subscription account behind that provider (email, branded plan e.g. 'Claude Max 20x' / 'ChatGPT Pro', org), and how that account bills (`billing`: In your plan, Included, Free, Pay per use, or Plan, can cost extra; providers action=used_for says what else it is used for), and every usage value Arc holds for that account (`usage`: each limit window such as 5h and Week with its used percent, reset time and whether it blocks the whole account, limits the provider says are reached, extra usage, balance, when it was read and whether it is stale, the latest refresh issue, and any cooldown; a value the provider does not give reads 'not reported'), and, for a turn served through a CLIProxyAPI router, which account behind it served the last turn (`servedBy`). This is the runtime/model identity -- NOT the chat sender (for the sender use the /whoami command). No params.",
    parameters: { type: "object", properties: {} },
    async execute(_id: string, _params: Record<string, unknown>, ctx?: any) {
      try {
        const sessionKey = (typeof ctx?.sessionKey === "string" && ctx.sessionKey) || registrationSessionKey;
        const [usage, resolvedEffort, unavailableModels, meta] = await Promise.all([
          sessionKey ? getSessionContextUsage(sessionKey) : Promise.resolve(null),
          sessionKey ? getResolvedSessionEffort(sessionKey) : Promise.resolve(null),
          readRoutingUnavailableModels(),
          sessionKey ? loadSessionMeta(sessionKey).catch(() => undefined) : Promise.resolve(undefined),
        ]);
        // Started beside the provider read: a bounded transcript tail plus an in-memory lookup, never throws.
        // An outsider's turn (or an unknown one, judged outside) reads no account of the operator's either (T-1207 Done
        // Gate): no email, router label or ref, no custom name and no profile id, as a sandboxed session reads none.
        // A bare call with no run around it (a test, the operator's own HTTP call) keeps today's answer.
        const outsideTurn = currentTurnUseScope() !== undefined && effectiveTurnUseContext(undefined).outside;
        const sandboxed = ctx?.sandboxed === true || registrationCtx?.sandboxed === true || outsideTurn;
        const servedByRead = readWhoamiServedBy({ sessionKey, meta, sandboxed });
        const status = await loadProviderStatus();
        const servedBy = await servedByRead;

        // The registration context comes from the attempt that constructed this
        // tool, so it remains authoritative during fallback. Session fields are
        // persisted only after that attempt completes.
        const runtimeModelId = cleanText(ctx?.modelId) ?? registrationModelId;
        const runtimeModelProvider = cleanText(ctx?.modelProvider) ?? registrationModelProvider;
        const lastRunModel = usage?.model ?? null;
        const lastRunProvider = usage?.modelProvider ?? null;
        const selectedModel = usage?.modelOverride ?? lastRunModel;
        const selectedProvider =
          (usage?.modelOverride ? (usage?.providerOverride ?? usage?.modelProvider) : usage?.modelProvider) ?? null;
        const model = runtimeModelId ?? selectedModel;
        const provider = runtimeModelProvider ?? selectedProvider;
        const routingUnavailable = findRoutingUnavailable(unavailableModels, provider, model);
        const compactedOnCurrentModel =
          usage?.contextWindowSource === "dispatch-model-policy" &&
          sameModelIdentity(provider, model, selectedProvider, selectedModel);
        const measuredModel = usage?.usageModel ?? lastRunModel;
        const measuredProvider = usage?.usageModel ? usage.usageModelProvider : lastRunProvider;
        const usageOnPreviousModel =
          Boolean(model && measuredModel) &&
          !compactedOnCurrentModel &&
          !sameModelIdentity(provider, model, measuredProvider, measuredModel);
        const switchPending =
          usageOnPreviousModel || (!runtimeModelId && !!usage?.modelOverride && usage.modelOverride !== lastRunModel);

        // Never surface the previous model's context window as the active model's:
        // when the session switched (idle or mid-turn before the first reply lands),
        // read the active model's live compaction policy or resolve its window directly.
        let contextWindow: number | null = usage?.contextWindow ?? null;
        let contextWindowEstimated = usage?.contextWindowEstimated === true;
        let contextPct: number | null = usage?.pct ?? null;
        let contextBucket: string | null = usage?.bucket ?? null;
        if (usageOnPreviousModel) {
          contextPct = null;
          contextBucket = "unknown";
          if (usage?.harnessContext) {
            // The window is the harness's to report, and it has not reported one on this model yet.
            contextWindow = null;
          } else if (
            typeof usage?.dispatchContextWindow === "number" &&
            usage.dispatchContextWindow > 0 &&
            sameModelIdentity(provider, model, selectedProvider, selectedModel)
          ) {
            contextWindow = usage.dispatchContextWindow;
            contextWindowEstimated = usage.dispatchContextWindowEstimated === true;
          } else {
            const livePolicy =
              sessionKey && model ? readSessionModelCompactionPolicy({ sessionKey, provider, model }) : undefined;
            if (livePolicy) {
              contextWindow = livePolicy.contextWindowTokens;
              contextWindowEstimated = livePolicy.contextWindowEstimated === true;
            } else if (provider && model) {
              const resolved = resolveContextWindowInfo({
                cfg: undefined,
                provider,
                modelId: model,
                modelContextWindow: lookupContextTokens(provider, model, { allowAsyncLoad: false }),
                defaultTokens: DEFAULT_CONTEXT_TOKENS, // secret-scan-ok -- token count
              });
              contextWindow = resolved.tokens;
              contextWindowEstimated = resolved.estimated === true;
            } else {
              contextWindow = null;
              contextWindowEstimated = false;
            }
          }
        }

        // Which ACCOUNT (auth profile) under this provider is live? A provider can
        // hold several accounts (e.g. two Claude subscriptions). Resolve to the
        // specific profile id instead of grabbing the first-listed account:
        //   0. the account the attempt running this call is served on ("session"), which the runner hands the tool.
        //   1. the session's own account, from its row (sessions/session-account.ts):
        //      its override ("session"), else a harness session's endpoint pin
        //      ("harness-pin"), else the account its last request went out on
        //      ("last-request"). The per-session signal.
        //   2. else the provider's last-good account ("last-served"): the profile
        //      that served the provider's most recent request, for any session.
        //   3. else the first matching provider entry ("first-match"): a guess.
        // The attempt running this call names its own account: it beats the row, whose override may be a pin the
        // attempt yielded from at a limit, or another provider's account during a model fallback.
        const runtimeMatch = findProviderById(status, cleanText(ctx?.authProfileId) ?? registrationAuthProfileId);
        // With no live account (a call from outside a run's attempt), the account the last turn was served on for this
        // provider comes before a pin it yielded from, which is shown beside it (`accountOverride`).
        const sessionAccount = runtimeMatch ? undefined : resolveSessionAccount(meta, provider, { servedFirst: true });
        const lastGoodId = provider ? (status.lastGood?.[provider.toLowerCase()] ?? null) : null;
        const sessionMatch = runtimeMatch ?? findProviderById(status, sessionAccount?.profileId ?? null);
        let match = sessionMatch ?? findProviderById(status, lastGoodId);
        let accountSource: "session" | "harness-pin" | "last-request" | "last-served" | "first-match" | null =
          runtimeMatch
            ? "session"
            : sessionMatch && sessionAccount
              ? sessionAccount.source === "harness-pin"
                ? "harness-pin"
                : sessionAccount.source === "last-turn"
                  ? "last-request"
                  : "session"
              : match
                ? "last-served"
                : null;
        if (!match) {
          match = findProvider(status, provider);
          accountSource = match ? "first-match" : null;
        }
        // A sandboxed session reads no account email, personal names, provider ids, or router label/ref.
        const ownAccount = match?.account ?? null;
        const account = sandboxed && ownAccount ? stripSandboxedAccountProfile(ownAccount) : ownAccount;
        const routerAccount = match?.routerAccount
          ? sandboxed
            ? stripSandboxedRouterAccount(match.routerAccount)
            : match.routerAccount
          : undefined;
        const providerAccountCount = provider
          ? status.providers.filter(
              (x) => x.provider.toLowerCase() === provider.toLowerCase() && x.source === "profile",
            ).length
          : 0;
        // Every usage value held for the account, only when it is this session's own: the last-served account or a
        // first match can be another session's, and its figures would answer for the wrong account.
        const accountUsage = !match
          ? null
          : accountSource === "session"
            ? readAccountUsage({ refresh: [match.provider] })(match)
            : {
                reported: false as const,
                reason:
                  "not reported: this session has not resolved its own account yet, so the account shown is a guess and its usage could be another session's. providers action=list shows every account's usage.",
              };

        const notes: string[] = [];
        if (!model) {
          notes.push("No model resolved for this session yet (no turns run, or session not indexed).");
        } else if (!match) {
          notes.push(`Provider "${provider}" is not in the configured provider list.`);
        } else if (!account) {
          notes.push(
            match.type === "oauth"
              ? "OAuth provider, but no account captured yet -- re-sign-in to populate it."
              : "No per-user account behind this credential (API key / env var).",
          );
        }
        if (providerAccountCount > 1 && accountSource === "first-match") {
          notes.push(
            `${provider} has ${providerAccountCount} accounts and this session hasn't resolved one yet, ` +
              `so the account shown is the first listed, not necessarily the live one.`,
          );
        }
        if (switchPending) {
          notes.push(
            runtimeModelId
              ? `Model switched to ${model}; this turn has not completed yet, so context usage is not yet measured on ${model} (previous model: ${measuredModel ?? "unknown"}).`
              : `Model was just switched to ${model}; no turn has completed on it yet, so context usage is not yet measured on ${model} (previous model: ${measuredModel ?? "unknown"}).`,
          );
        }
        if (usage?.harnessContext && !usageOnPreviousModel) {
          notes.push(harnessContextWords(usage.harnessContext));
        }
        if (contextWindowEstimated) {
          notes.push("Context window is an estimated default because the model/provider did not report one.");
        }
        const routerCapabilities = provider ? getCachedRouterCapabilities(provider, match?.id) : undefined;
        if (routerCapabilities) {
          const routerNotices =
            routerCapabilities.notices.length > 0
              ? routerCapabilities.notices
              : formatRouterDegradationNotices(routerCapabilities);
          for (const notice of routerNotices) {
            if (!notes.includes(notice)) {
              notes.push(notice);
            }
          }
        }

        const resolvedOwnerBilling = match?.ownerBilling
          ? resolveOwnerBilling(match.ownerBilling, model ?? undefined)
          : undefined;
        const effectiveBillingPhrase =
          resolvedOwnerBilling && resolvedOwnerBilling.mode !== "not_set"
            ? ownerBillingToPhrase(resolvedOwnerBilling.mode)
            : match?.billing;
        const display = provider ? resolveProviderDisplay(provider) : null;
        return ok({
          sessionKey: sessionKey || null,
          model,
          provider, // raw id, e.g. "openai-codex"
          providerName: display?.name ?? null, // brand, e.g. "ChatGPT" -- matches the UI pickers
          vendor: display?.vendor ?? null, // company, e.g. "OpenAI"
          providerTitle: display?.productTitle ?? null, // product, e.g. "ChatGPT Subscription"
          automaticRouting: automaticRoutingStatus(routingUnavailable?.reason),
          // What Auto decided for this chat, once, and by which route, when the chat started on Auto or its route
          // is an Auto pick: the answer to "why this model?".
          auto: autoChoiceWords((meta as { autoModelChoice?: unknown } | undefined)?.autoModelChoice) ?? null,
          // Effective effort plus provenance. The raw session-store value is
          // retained as a compatibility fallback for older runtimes.
          thinkingLevel: resolvedEffort?.thinkingLevel ?? usage?.thinkingLevel ?? null,
          thinkingLevelIsOverride: resolvedEffort?.isOverride ?? (usage?.thinkingLevel ? true : null),
          // Which tier of the thinking ladder answered: session, entry (a routing
          // chain entry's own level), agent-default, model-default, global-default, catalogue.
          thinkingLevelSource: resolvedEffort?.source ?? null,
          fastMode: usage?.fastMode ?? null,
          contextWindow,
          ...(contextWindowEstimated ? { contextWindowEstimated: true } : {}),
          contextPct,
          contextBucket,
          providerType: match?.type ?? match?.source ?? null,
          account,
          // How this model on its account bills, in the words the pages show, as the runtime answers it (including
          // per-model owner billing overrides on routers/custom connections). Not said for an account that is only a
          // guess among several of the provider's: the guess could bill differently.
          billing:
            accountSource === "first-match" && providerAccountCount > 1
              ? null
              : (billingWords(effectiveBillingPhrase) ?? null),
          // The specific account this resolved to, so multi-account providers are
          // unambiguous: the profile id (e.g. "anthropic:default"), its label, and
          // how it was resolved ("session" = this session's account, "last-served"
          // = the provider's last successful account, "first-match" = a guess).
          // Withheld for sandboxed callers and outside turns: a profile id is an internal handle.
          accountId: sandboxed ? null : (match?.id ?? null),
          // The account's name the one way every surface says it: the operator's name, else the email, else the provider's.
          // A sandboxed session or an outside turn reads neither of the first two.
          accountLabel: match
            ? match.routerAccount && (sandboxed || !match.customName)
              ? // An account derived from one behind a router (cliproxy:a1) is named as the router names it.
                `${(sandboxed ? undefined : match.routerAccount.label) ?? [providerConsumerLabel(match.provider), routerAccount?.prefix].filter(Boolean).join(" ")} (via ${providerConsumerLabel(match.provider)})`
              : accountDisplayName({
                  accountName: sandboxed ? undefined : match.customName,
                  email: account?.email,
                  providerName: providerConsumerLabel(match.provider),
                })
            : null,
          // That account's place behind the router: its prefix, type and plan, and whether the router switched it off.
          ...(routerAccount ? { routerAccount } : {}),
          accountSource,
          // The row's override (the user's pin or the placer's account) when the account named above served instead:
          // the account the next turn tries first. Withheld when sandboxed/outside since profileId can carry an identity slug.
          ...(!sandboxed && sessionAccount?.override ? { accountOverride: sessionAccount.override } : {}),
          providerAccountCount,
          // Every usage value Arc holds for this account: each window (used share, reset, whether it blocks the
          // whole account), limits reached, extra usage, balance, the reading's age, a refresh issue, the cooldown.
          usage: accountUsage,
          ...(routerCapabilities ? { routerCapabilities } : {}),
          // Which account behind a CLIProxyAPI router served this session's latest routed turn (B-5c).
          ...(servedBy ? { servedBy } : {}),
          note: notes.length > 0 ? notes.join(" ") : undefined,
        });
      } catch (e) {
        return err("whoami_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

export function createProvidersInfoTool(ctx?: { sandboxed?: unknown }) {
  const sandboxed = ctx?.sandboxed === true;
  const tool = {
    name: "providers_info",
    label: "Providers + accounts",
    description:
      "List every configured model provider on this instance and the signed-in account behind each OAuth subscription -- the raw onboard.status data (email, branded plan, org, rate tier, and the full per-provider `details` bag), and each account's `usage`: every usage value Arc holds for it, as whoami's `usage` (limit windows with used percent and reset, limits reached, extra usage, balance, the reading's age, refresh issue, cooldown; 'not reported' where the provider gives no value). Use to see what providers/accounts exist, or to read a field that whoami's summary omits. No params.",
    parameters: { type: "object", properties: {} },
    async execute(_id: string, _params: Record<string, unknown>) {
      try {
        const status = await loadProviderStatus();
        const usageOf = readAccountUsage({ refresh: "all" });
        // Enrich each provider with the friendly names the UI pickers use
        // (brand + vendor + product title) so the agent can choose how to refer
        // to it -- "Claude" vs "Anthropic" vs "Claude Code".
        const providers = status.providers.map((p) => {
          const d = resolveProviderDisplay(p.provider);
          // Mark the account that most recently served this provider (store.lastGood)
          // so a multi-account provider shows WHICH account is live, not just the list.
          const current = status.lastGood?.[p.provider.toLowerCase()] === p.id;
          return {
            // A sandboxed caller reads the row as `providers` action=list gives it: no name, email or provider id.
            ...(sandboxed ? stripSandboxedAccountRow({ ...p }) : p),
            name: d.name, // brand, e.g. "Claude"
            vendor: d.vendor ?? null, // company, e.g. "Anthropic"
            productTitle: d.productTitle ?? null, // product, e.g. "Claude Code"
            current, // true = the last account that served a request for this provider
            usage: usageOf(p), // every usage value Arc holds for this account, as whoami's `usage`
          };
        });
        return ok({
          hasCredentials: status.hasCredentials,
          providers,
          note: "`current: true` marks the account that most recently served a request for its provider (the live one for a multi-account provider). The order accounts are tried in is their account pool's: `routing` action=pools.",
        });
      } catch (e) {
        return err("providers_info_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
  // Its account ids that may name the person are stood in; it takes none.
  return withSandboxedProfileIds(tool, sandboxed, {}, unknownSandboxedAccount);
}
