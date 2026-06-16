/**
 * whoami / providers_info -- let an agent see which model + provider account it
 * is actually running on, and what providers are configured on this instance.
 *
 * Deliberately thin wrappers over the same in-process functions the gateway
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

import {
  checkOnboardStatus,
  backfillAccountProfiles,
  type OnboardStatus,
  type ProviderInfo,
} from "../onboard-auth.js";
import { getSessionContextUsage } from "../session-context-usage.js";
import { resolveProviderDisplay } from "../provider-display.js";
import { getStateDir } from "../openclaw-paths.js";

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
  const stateDir = getStateDir();
  const status = checkOnboardStatus(stateDir);
  try {
    await backfillAccountProfiles(stateDir, status, NOOP_LOG);
  } catch {
    // Show whatever is already stored.
  }
  return status;
}

function findProvider(status: OnboardStatus, provider: string | null): ProviderInfo | undefined {
  if (!provider) return undefined;
  const p = provider.toLowerCase();
  // Prefer the OAuth/profile entry (it carries the account); fall back to any.
  return (
    status.providers.find((x) => x.provider.toLowerCase() === p && x.source === "profile") ??
    status.providers.find((x) => x.provider.toLowerCase() === p)
  );
}

export function createWhoamiTool(registrationCtx?: { sessionKey?: string }) {
  const registrationSessionKey =
    typeof registrationCtx?.sessionKey === "string" ? registrationCtx.sessionKey : "";
  return {
    name: "whoami",
    label: "Who am I (model + account)",
    description:
      "Self-check the MODEL and PROVIDER ACCOUNT this agent is actually running on. Returns the live session model + provider, context-window fullness, and the signed-in subscription account behind that provider (email, branded plan e.g. 'Claude Max 20x' / 'ChatGPT Pro', org). This is the runtime/model identity -- NOT the chat sender (for the sender use the /whoami command). No params.",
    parameters: { type: "object", properties: {} },
    async execute(_id: string, _params: Record<string, unknown>, ctx?: any) {
      try {
        const sessionKey =
          (typeof ctx?.sessionKey === "string" && ctx.sessionKey) || registrationSessionKey;
        const usage = sessionKey ? await getSessionContextUsage(sessionKey) : null;
        const status = await loadProviderStatus();

        // Prefer the session override: it is set the instant the operator
        // switches model, whereas the last-run fields (usage.model/.modelProvider)
        // only catch up after the next completed turn. Without this, whoami
        // reports the PREVIOUS model right after a switch.
        const lastRunModel = usage?.model ?? null;
        const model = usage?.modelOverride ?? lastRunModel;
        const provider =
          (usage?.modelOverride ? (usage?.providerOverride ?? usage?.modelProvider) : usage?.modelProvider) ??
          null;
        const switchPending = !!usage?.modelOverride && usage.modelOverride !== lastRunModel;

        const match = findProvider(status, provider);
        const account = match?.account ?? null;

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
        if (switchPending) {
          notes.push(
            `Model was just switched to ${model}; no turn has completed on it yet, so the ` +
              `context-window figures still reflect the previous model (${lastRunModel ?? "unknown"}).`,
          );
        }

        const display = provider ? resolveProviderDisplay(provider) : null;
        return ok({
          sessionKey: sessionKey || null,
          model,
          provider, // raw id, e.g. "openai-codex"
          providerName: display?.name ?? null, // brand, e.g. "ChatGPT" -- matches the UI pickers
          vendor: display?.vendor ?? null, // company, e.g. "OpenAI"
          providerTitle: display?.productTitle ?? null, // product, e.g. "ChatGPT Subscription"
          contextWindow: usage?.contextWindow ?? null,
          contextPct: usage?.pct ?? null,
          contextBucket: usage?.bucket ?? null,
          providerType: match?.type ?? match?.source ?? null,
          account,
          note: notes.length > 0 ? notes.join(" ") : undefined,
        });
      } catch (e) {
        return err("whoami_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

export function createProvidersInfoTool() {
  return {
    name: "providers_info",
    label: "Providers + accounts",
    description:
      "List every configured model provider on this instance and the signed-in account behind each OAuth subscription -- the raw onboard.status data (email, branded plan, org, rate tier, and the full per-provider `details` bag). Use to see what providers/accounts exist, or to read a field that whoami's summary omits. No params.",
    parameters: { type: "object", properties: {} },
    async execute(_id: string, _params: Record<string, unknown>) {
      try {
        const status = await loadProviderStatus();
        // Enrich each provider with the friendly names the UI pickers use
        // (brand + vendor + product title) so the agent can choose how to refer
        // to it -- "Claude" vs "Anthropic" vs "Claude Code".
        const providers = status.providers.map((p) => {
          const d = resolveProviderDisplay(p.provider);
          return {
            ...p,
            name: d.name, // brand, e.g. "Claude"
            vendor: d.vendor ?? null, // company, e.g. "Anthropic"
            productTitle: d.productTitle ?? null, // product, e.g. "Claude Code"
          };
        });
        return ok({ hasCredentials: status.hasCredentials, providers });
      } catch (e) {
        return err("providers_info_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}
