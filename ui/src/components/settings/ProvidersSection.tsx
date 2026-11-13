import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { GripVertical, Info, Link2, Loader2, Plus, Shield, Trash2, Key, Globe, Zap, Check, X, RefreshCw, ChevronRight, ChevronLeft, Snowflake, Image as ImageIcon, Scale, UserX, Ban, Power, PowerOff, LogIn, MoreVertical, type LucideIcon } from "lucide-react";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useRoutingApi } from "@/gateway/routing";
import {
  invalidateProviderUsage,
  clearAccountCooldown,
  providerHealthIndicatesSignedOut,
  providerUsageIndicatesSignedOut,
  type ProviderIssue,
} from "@/gateway/providerUsage";
import { useProviderCooldowns, useProviderHealth, useProviderUsage } from "@/gateway/jobsApi";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import { ProviderSetupScreen } from "@/components/setup/ProviderSetupScreen";
import { ProviderLogo } from "@/components/ProviderLogo";
import { usageBarColor } from "@/components/UsageBar";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import { ProviderOffersLine } from "@/components/ProviderOffersLine";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { UpdateRoutingButton } from "@/components/settings/UpdateRoutingButton";
import { MigrateConsentDialog } from "@/components/settings/MigrateConsentDialog";
import { useReorderDrag } from "@/hooks/useReorderDrag";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useRegisterProviderAddTrigger } from "@/components/settings/provider-add-trigger";
import {
  MODEL_ROW_DRAGGING_FILL,
  MODEL_ROW_DRAG_OVER_FILL,
} from "@/components/model-row-surface";
// The choosing surfaces' shared presentation module owns availability copy and
// tones (ruling 23). This row states an ACCOUNT-scoped sentence the module's
// model-scoped one cannot, but the deadline FORMAT is the same fact on every
// surface, so it is imported rather than restated -- a 12-hour clock, or any
// other change, then moves everywhere at once.
import {
  availabilityToneClasses,
  formatAvailabilityUntil,
  GROUP_SWITCHED_OFF_ROW_CLASSES,
  SWITCHED_OFF_LOGO_CLASSES,
} from "@/lib/modelAvailability";
import { isDisableStanding } from "@/gateway/providerAccounts";
import { parseAccountNotes, type ProviderAccountNotes } from "@/lib/providerConnectCards";
import type { AccountKind } from "@/lib/accountKind";
import { accountKindFor, type AccountKindEvidence } from "@/lib/providerAccountKind";
import { parseProviderLinks, type ProviderPageLinks } from "@/lib/provider-links";
import { kindsServedByAccount, parseProviderOfferKinds, type ProviderOfferKind } from "@/lib/provider-kinds";
import { formatLocalInstant, formatTimeUntil } from "@/lib/duration";
import { signInNoAnswerMessage } from "@/lib/signInErrors";
import { useMinuteNow } from "@/hooks/useMinuteNow";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parsed account identity attached to an OAuth provider by the runtime. */
type AccountProfile = {
  provider: string;
  profileSource: "oauth" | "api_key";
  email?: string;
  name?: string;
  plan?: string;
  planLabel?: string;
  orgName?: string;
  rateTier?: string;
  accountId?: string;
  fetchedAt: number;
  /** Raw provider-specific fields (subscription status, billing type, etc.). */
  details?: Record<string, unknown>;
};

type ProviderInfo = {
  /** #488 projection: the operator switched this whole provider off. Computed
   *  runtime-side through the canon derivation with the alias-aware normaliser
   *  (kimi-code -> kimi), so the UI consumes an ANSWER and never re-derives it.
   *  Always present on every row kind; `false` is a real "on", not an absence. */
  providerSwitchedOff?: boolean;
  id: string;
  provider: string;
  source: "profile" | "env" | "config";
  type?: string;
  /** config rows: the entry holds no key (a keyless local endpoint). */
  keyless?: true;
  preview?: string;
  account?: AccountProfile;
  /** Operator-defined name for this exact provider connection. */
  customName?: string;
  /** Standing operator disable for this account, from onboard.status. `until`
   *  null = permanent (until re-enabled); otherwise epoch ms. The runtime
   *  derives expiry at read time rather than sweeping the store, so a lapsed
   *  entry can still appear here -- see standingOperatorDisable. */
  disabled?: { until: number | null; setAt: number; note?: string };
  /** Canonical provider id for env rows (e.g. GEMINI_API_KEY -> "google"). */
  canonicalProvider?: string;
  /** env rows: "config" = 1p.json env.vars (config-removable); "process" =
   *  baked container/systemd env (migratable to the store, not config-removable). */
  envSource?: "config" | "process";
  /** env rows: true when this legacy env credential can be migrated to the store. */
  migratable?: boolean;
  /** The operator marked this account as on a plan when connecting it. */
  accountPlan?: true;
  /** The catalogue's terms and billing notes for this row's provider,
   *  resolved runtime-side (onboard.status) so the UI never maps ids. */
  catalogueAccount?: ProviderAccountNotes;
  /** The catalogue's links to the provider's own pages, parsed so only https URLs remain. */
  catalogueLinks?: ProviderPageLinks;
  /** The kinds of model the row's provider offers, from its catalogue file
   *  (onboard.status), parsed so only kinds this build can name remain. */
  catalogueKinds?: ProviderOfferKind[];
  /** This account's kind ("API", "Subscription" or "Included"), from its own
   *  credential and its provider's catalogue facts, read before the account
   *  block is cut down to its notes. */
  accountKind?: AccountKind;
  /** Its last sign-in attempt, when that failed or never finished within the
   *  last day and nothing has signed it in since (onboard.status, from the
   *  runtime's durable sign-in record). `summary` is the runtime's words. */
  lastSignIn?: LastSignIn;
};

type LastSignIn = { at: string; status: "failed" | "unfinished"; summary: string };

/** A well-formed `lastSignIn` from the wire, or nothing. */
function parseLastSignIn(value: unknown): LastSignIn | undefined {
  const v = value as Partial<LastSignIn> | null | undefined;
  if (
    typeof v?.at !== "string" ||
    !Number.isFinite(Date.parse(v.at)) ||
    (v.status !== "failed" && v.status !== "unfinished") ||
    typeof v.summary !== "string"
  ) {
    return undefined;
  }
  return { at: v.at, status: v.status, summary: v.summary };
}

const DISMISSED_SIGN_INS_KEY = "player-one.providers.dismissedSignIns";

function readDismissedSignIns(): Record<string, string> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(DISMISSED_SIGN_INS_KEY) ?? "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeDismissedSignIns(value: Record<string, string>): void {
  try {
    window.localStorage.setItem(DISMISSED_SIGN_INS_KEY, JSON.stringify(value));
  } catch {
    // A convenience only; the note simply shows again next time.
  }
}

/** "Last sign-in attempt failed (Mon, 28 Sep, 11:05 CEST): <why>." One shape
 *  for both kinds: the runtime's summary already says which it was. */
function describeLastSignIn(attempt: LastSignIn): string {
  return `Last sign-in attempt failed (${formatLocalInstant(Date.parse(attempt.at))}): ${attempt.summary}.`;
}

type TestResult = {
  // "media" => a specialist provider with no chat model to probe -- fal's image
  // generation, TypeSafe's decision models. The chat credential test does not
  // apply; the API is NOT called. `verifyHint` names the honest next step, and
  // `specialist` says which kind so the icon and tooltip match.
  status: "idle" | "testing" | "ok" | "fail" | "media";
  specialist?: "media" | "judgement";
  model?: string;
  reply?: string;
  latencyMs?: number;
  error?: string;
  issue?: ProviderIssue;
  verifyHint?: string;
};

type ModelEntry = {
  id: string;
  provider: string;
  name?: string;
  /** Stamped by models.list: this provider's derived connectivity-test pick
   *  (canon test-model.ts owns the derivation; at most one row per provider). */
  testModel?: boolean;
  /** Curated role grades; chat:"unsupported" rows can't serve a probe turn. */
  capabilities?: Record<string, "native" | "limited" | "unsupported">;
};

/**
 * The operator disable this account is actually under, or null.
 *
 * A timed disable ends by DERIVATION -- the runtime never sweeps the stored
 * entry -- so onboard.status can still carry one whose moment has passed. The
 * row must read a lapsed entry as not disabled, or it would keep claiming
 * "Disabled until 14:00" at half past.
 */
function standingOperatorDisable(p: ProviderInfo): NonNullable<ProviderInfo["disabled"]> | null {
  return isDisableStanding(p.disabled) ? (p.disabled ?? null) : null;
}

/** The durations the disable menu offers. The operator asked for "2 hours" and
 *  "permanently" by name; the rest bracket them. `durationMs` omitted =
 *  permanent, which is how the RPC spells it. All sit inside the runtime's
 *  1 minute .. 1 year bounds. */
const DISABLE_DURATIONS: { label: string; durationMs?: number }[] = [
  { label: "For 1 hour", durationMs: 60 * 60_000 },
  { label: "For 2 hours", durationMs: 2 * 60 * 60_000 },
  { label: "For 8 hours", durationMs: 8 * 60 * 60_000 },
  { label: "For 24 hours", durationMs: 24 * 60 * 60_000 },
  { label: "Until I turn it back on" },
];

/** "Time left" on a cooldown tag. The rule lives in lib/duration; this keeps
 *  only the wording for a countdown that has run out, which is this surface's
 *  to choose ("expiring" reads better on a tag than "Now"). */
export function formatCooldownRemaining(until: number, now: number = Date.now()): string {
  return formatTimeUntil(until, now) || "expiring";
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

const PROVIDER_DISPLAY: Record<string, { name: string; color: string }> = {
  // Names only: whether an account is an API key or a subscription is its own
  // fact, shown beside the name by AccountKindLabel. "Claude Subscription"
  // named an Anthropic API-key account a subscription.
  anthropic: { name: "Claude", color: "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]" },
  "openai-codex": { name: "ChatGPT", color: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]" },
  openai: { name: "OpenAI", color: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]" },
  openrouter: { name: "OpenRouter", color: "bg-brand-icon/12 text-brand-icon" },
  gemini: { name: "Google Gemini", color: "bg-blue-500/10 text-blue-600" },
  google: { name: "Google", color: "bg-blue-500/10 text-blue-600" },
  "google-vertex": { name: "Google Vertex", color: "bg-blue-500/10 text-blue-600" },
  mistral: { name: "Mistral", color: "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]" },
  cohere: { name: "Cohere", color: "bg-pink-500/10 text-pink-600" },
  together: { name: "Together", color: "bg-cyan-500/10 text-cyan-600" },
  deepseek: { name: "DeepSeek", color: "bg-indigo-500/10 text-indigo-600" },
  groq: { name: "Groq", color: "bg-destructive/12 text-destructive" },
  perplexity: { name: "Perplexity", color: "bg-teal-500/10 text-teal-600" },
  xai: { name: "xAI", color: "bg-neutral-500/10 text-neutral-600" },
  "cloud-ollama": { name: "Ollama Cloud", color: "bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))]" },
  fal: { name: "fal (image generation)", color: "bg-sky-500/10 text-sky-600" },
  typesafe: { name: "TypeSafe (decision models)", color: "bg-emerald-500/10 text-emerald-600" },
  voyage: { name: "Voyage AI (embedding models)", color: "bg-neutral-500/10 text-neutral-600" },
  kimi: { name: "Kimi Code", color: "bg-teal-500/10 text-teal-600" },
  "kimi-code": { name: "Kimi Code", color: "bg-teal-500/10 text-teal-600" },
  "kimi-coding": { name: "Kimi Code", color: "bg-teal-500/10 text-teal-600" },
  moonshot: { name: "Kimi API", color: "bg-teal-500/10 text-teal-600" },
  "amazon-bedrock": { name: "Amazon Bedrock", color: "bg-orange-500/10 text-orange-600" },
  // Transcription-only (no chat models): voice notes and audio files are transcribed on its connection.
  deepgram: { name: "Deepgram", color: "bg-neutral-500/10 text-neutral-600" },
  // Voice-only (no chat models): live calls, spoken replies and voice notes run on its connection.
  elevenlabs: { name: "ElevenLabs", color: "bg-neutral-500/10 text-neutral-600" },
  // Search-only (no chat models): web search runs on their connection.
  brave: { name: "Brave Search", color: "bg-orange-500/10 text-orange-600" },
  exa: { name: "Exa", color: "bg-indigo-500/10 text-indigo-600" },
  tavily: { name: "Tavily", color: "bg-sky-500/10 text-sky-600" },
  firecrawl: { name: "Firecrawl", color: "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]" },
};

/** Map from ProviderInfo.provider to ProviderSetupScreen's ProviderDef id. */
const PROVIDER_TO_SETUP_ID: Record<string, string> = {
  anthropic: "claude-code",
  "openai-codex": "codex",
  openrouter: "openrouter",
  openai: "openai-api",
  gemini: "google-api",
  google: "google-api",
  xai: "xai-api",
  fal: "fal",
  typesafe: "typesafe",
  kimi: "kimi",
  "kimi-code": "kimi",
  "kimi-coding": "kimi",
  moonshot: "moonshot",
};

/** Subsidised subscriptions surfaced as one-tap chips in the empty state --
 *  the same four the cost warning calls out. `logo` is the ProviderLogo key;
 *  `setupId` is the ProviderSetupScreen def to open. */
const QUICK_ADD_PROVIDERS: { setupId: string; name: string; logo: string }[] = [
  { setupId: "claude-code", name: "Claude", logo: "anthropic" },
  { setupId: "codex", name: "ChatGPT", logo: "openai-codex" },
  { setupId: "xai", name: "xAI", logo: "xai" },
  { setupId: "kimi", name: "Kimi Code", logo: "kimi" },
];

const PROVIDER_REFRESH_DEBOUNCE_MS = 150;

/** Pick the setup-screen def for re-authenticating an existing credential. The
 *  `xai` provider key is shared by the OAuth subscription def ("xai") and the
 *  API-key def ("xai-api"), so choose by credential type -- otherwise a
 *  SuperGrok/OAuth xAI provider would re-auth through the API-key flow. */
/**
 * The setup card to reopen for an account. A generic catalogue card's id IS
 * its provider's id, and so is Z.AI's hand-written one, so a provider the
 * table does not name reopens under its own id; the setup screen falls back to
 * the chooser when no card has it.
 */
export function setupIdForProvider(info: Pick<ProviderInfo, "provider" | "type">): string {
  if (info.provider === "xai") return info.type === "api_key" ? "xai-api" : "xai";
  return PROVIDER_TO_SETUP_ID[info.provider] ?? info.provider;
}

/** Credential-compatible aliases, tried only when the exact provider has no models. */
const PROVIDER_FALLBACKS: Record<string, string[]> = {
  google: ["gemini"],
  gemini: ["google"],
};

export function providerDisplayName(provider: string): string {
  return PROVIDER_DISPLAY[provider]?.name ?? provider;
}

/** Keep manual OAuth refresh account-scoped. Provider alone is ambiguous once
 *  more than one subscription of the same provider is connected. */
export function buildOAuthRefreshRequest(provider: string, profileId: string) {
  return { provider, profileId };
}

function providerColor(provider: string): string {
  return PROVIDER_DISPLAY[provider]?.color ?? "bg-muted text-muted-foreground";
}

function credTypeBadge(info: ProviderInfo): string {
  if (info.type === "api_key" || info.source === "env") return "API key";
  if (info.type === "oauth") return "OAuth";
  if (info.type === "token") return "Token";
  return "Profile";
}

/** Freemail providers whose domain identifies nothing about the account
 *  owner -- safe to show in full on the providers list. Anything else
 *  (company / personal domains, where the domain IS the identity) gets
 *  partially masked like the local part. */
const FREEMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com",
  "yahoo.com", "icloud.com", "me.com", "proton.me", "protonmail.com",
  "aol.com", "msn.com", "gmx.com", "gmx.net", "mail.com", "fastmail.com",
]);

/** Up to 4 leading chars, always hiding at least one. */
function maskPart(part: string): string {
  return part.length <= 2 ? part.slice(0, 1) : part.slice(0, Math.min(4, part.length - 1));
}

/** Partially censor an account identity for the always-visible providers
 *  list. Freemail domains show in full ("alex**@gmail.com" style) since they
 *  identify nothing; custom/company domains ARE the identity, so they mask
 *  like the local part, keeping the TLD ("m**@exam**.com" style). Enough to
 *  tell accounts apart at a glance without handing shoulder-surfers or
 *  screenshots the whole address; the detail panel shows it in full. */
function maskAccountIdentity(value: string): string {
  const at = value.indexOf("@");
  if (at > 0) {
    const local = value.slice(0, at);
    const domain = value.slice(at + 1);
    if (FREEMAIL_DOMAINS.has(domain.toLowerCase())) {
      return `${maskPart(local)}**@${domain}`;
    }
    const lastDot = domain.lastIndexOf(".");
    const name = lastDot > 0 ? domain.slice(0, lastDot) : domain;
    const tld = lastDot > 0 ? domain.slice(lastDot) : "";
    return `${maskPart(local)}**@${maskPart(name)}**${tld}`;
  }
  if (value.length <= 4) return `${value.slice(0, 1)}**`;
  return `${value.slice(0, 3)}**${value.slice(-3)}`;
}

/** Find a model from the given provider to probe for the connectivity test.
 *
 *  The choice is a catalogue DERIVATION owned server-side (canon
 *  test-model.ts, #500 operator ruling: lowest cost, quickest, text able, no
 *  hardcoding): models.list stamps exactly one row per provider with
 *  `testModel: true`, and this function reads the verdict off the wire. The
 *  old UI-side pick (tier + oldest-id + chat-capability rules) migrated into
 *  that derivation, which also excludes fault-injection fixtures -- the
 *  echo-error pick that made dev-fake Tests fail by design. Only the
 *  credential-alias fallback chain stays here. */
function pickTestModel(models: ModelEntry[], provider: string): ModelEntry | undefined {
  for (const p of [provider, ...(PROVIDER_FALLBACKS[provider] ?? [])]) {
    const stamped = models.find(
      (m) => m.provider.toLowerCase() === p.toLowerCase() && m.testModel === true,
    );
    if (stamped) return stamped;
  }
  return undefined;
}

/** Every line the Test button produces -- probing, ok, failed, media-only --
 *  is the same kind of statement in the same place, so it is one typography
 *  with the colour varying. It used to be four independent choices at 11px,
 *  which showed the moment the failure line grew to read properly and the
 *  success line beside it stayed small. Exported so the tests can assert the
 *  SHARED value rather than a literal: change this and every consumer moves
 *  together, or the assertions say so. */
export const TEST_RESULT_LINE_CLASSES = "min-w-0 flex-1 truncate text-xs leading-5";

/** Toast a provider-remove failure. The control-plane write rate limit returns
 *  "rate limit exceeded ... retry after Ns"; surface it instead of failing
 *  silently (the remove looked like a no-op before). */
function showRemoveError(label: string, message?: string): void {
  const msg = message ?? "unknown error";
  toast.error(
    /rate limit/i.test(msg)
      ? `Too many changes too quickly. ${msg.replace(/^.*?rate limit/i, "Rate limit")}`
      : `Couldn't remove ${providerDisplayName(label)}: ${msg}`,
  );
}

// ---------------------------------------------------------------------------
// Site assist
// ---------------------------------------------------------------------------

const PROVIDERS_ASSIST_DEF = defineAssist({
  id: "settings-providers",
  title: "Providers",
  coverage: {
    level: "partial",
    notes:
      "OAuth and subscription sign-in or sign-out is interactive in the browser. Turning an account off and back " +
      "on is the operator's control on the card; the assistant has no tool for it and must not claim otherwise. " +
      "The assistant can inspect status, " +
      "connect or remove API-key and custom providers, set provider and account order, and fix stale model lists.",
  },
  summary:
    "Settings → Providers shows one card per connected account, with same-provider accounts grouped together. " +
    "Each card shows its sign-in type, default model, account and plan, plus test, refresh, turn-off and remove " +
    "controls. Turning an account off parks it for a chosen time or until it is turned back on: it stays " +
    "connected and signed in, nothing routes to it meanwhile, and reconnecting the account also turns it back " +
    "on. Its card then reads \"Off\" or \"Off until 14:00\" in the red-with-white of operator intent, with a one-click way back — deliberately " +
    "unlike the amber \"Cooling\" of a rate limit, which is transient and heals itself, or the red \"Signed " +
    "out\" of an expired sign-in, which means something broke: this means the operator chose it. A signed-out " +
    "card has its own one-click way back too, a button beside the tag that opens that account's sign-in, and a card " +
    "whose last sign-in failed or never finished says so, with the reason and time, until dismissed. " +
    "Provider order chooses the implicit default model; account order chooses failover within one provider. " +
    "OAuth is interactive, while API-key and custom-provider lifecycle is available through the provider tools.",
  skills: ["ui-providers"],
  panel: {
    autoOpen: true,
    title: "Providers",
    placeholder: "Ask about your connected services…",
    greeting: "I can check which services are connected, what each is signed in as, and fix stale model lists.",
  },
  prompts: [
    {
      id: "check-providers",
      label: "Check my connected services",
      prompt:
        "Check which AI providers I have connected, which account each is signed in with, and " +
        "whether any need attention -- an expired sign-in, a cooldown, or a stale model list.",
    },
    {
      id: "models-look-stale",
      label: "My models look out of date",
      prompt:
        "My model list looks out of date after a sign-in or plan change. Flush the model and " +
        "provider caches and tell me whether that fixed it.",
    },
  ],
});

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

type ProvidersSectionProps = {
  onProviderAdded?: () => void;
  embedded?: boolean;
};

/**
 * One tile in an account's actions panel: a big icon over a short label, in a
 * grid -- the "modern style popup" the account row's single "..." trigger
 * opens, replacing what used to be 4-5 bare icon buttons on the row itself.
 * The longer explanation rides the native title tooltip rather than taking
 * grid space. A loading state swaps the icon for a spinner rather than
 * adding a second control.
 */
function ProviderAccountActionItem({
  icon: Icon,
  title,
  description,
  onClick,
  tone = "default",
  disabled,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  onClick: () => void;
  tone?: "default" | "primary" | "destructive";
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={title}
      title={description}
      className="flex flex-col items-center gap-1.5 rounded-xl px-1.5 py-3 text-center transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
    >
      <span
        className={cn(
          "flex h-10 w-10 shrink-0 items-center justify-center rounded-full",
          tone === "primary" &&
            "bg-[color-mix(in_srgb,hsl(var(--primary))_12%,hsl(var(--card)))] text-primary",
          tone === "destructive" &&
            "bg-[color-mix(in_srgb,hsl(var(--destructive))_10%,hsl(var(--card)))] text-destructive",
          tone === "default" && "bg-muted text-muted-foreground",
        )}
      >
        {disabled ? <Loader2 className="h-[18px] w-[18px] animate-spin" /> : <Icon className="h-[18px] w-[18px]" />}
      </span>
      <span className="block text-[11px] font-medium leading-tight text-foreground">{title}</span>
    </button>
  );
}

/**
 * The Providers page's header actions: routing.
 *
 * Routing is the question this page raises and cannot answer -- which of these
 * providers actually gets used, and when -- so rather than sending the
 * operator elsewhere to work it out, it hands the question to the assistant
 * already asked.
 */
export function ProvidersHeaderActions() {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <UpdateRoutingButton />
    </div>
  );
}

export function ProvidersSection({
  onProviderAdded,
  embedded = false,
}: ProvidersSectionProps = {}) {
  useAssistDefinition(PROVIDERS_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [removing, setRemoving] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  // Per-provider in-flight MIGRATE (legacy env -> secure store), keyed by ProviderInfo.id.
  const [migrating, setMigrating] = useState<string | null>(null);
  // The env row whose Migrate is asking the data terms question first.
  const [migrateAsk, setMigrateAsk] = useState<ProviderInfo | null>(null);
  const [modalProviderId, setModalProviderId] = useState<string | undefined>(undefined);
  // Reconnect intent (#485): the profile row the flow was initiated from.
  const [modalProfileId, setModalProfileId] = useState<string | undefined>(undefined);
  const [showModal, setShowModal] = useState(false);
  // Why the operator is being asked to sign in (a refresh the provider refused).
  const [modalNotice, setModalNotice] = useState<string | undefined>(undefined);
  // A sign-in's finishing call is in flight: the dialog stays open, or its
  // answer would reach nobody.
  const [modalBusy, setModalBusy] = useState(false);
  const modalReturnFocusRef = useRef<HTMLElement | null>(null);
  // Display name of the provider picked inside the add-modal, for its title.
  const [addingName, setAddingName] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  // Raw provider error strings, folded away by default. They are the text a
  // support thread needs and the text nobody reading the page wants: keeping
  // them open put a third line of small red under the row and made a failure
  // look like a stack trace. Per-account, so opening one does not open all.
  const [testDetailOpen, setTestDetailOpen] = useState<Record<string, boolean>>({});
  const [detailProvider, setDetailProvider] = useState<ProviderInfo | null>(null);
  const modelsRef = useRef<ModelEntry[] | null>(null);
  // Per-account cooldowns (keyed by profileId == ProviderInfo.id), polled from
  // the cheap cooldowns.list RPC. A cooled account shows a tag in place of its
  // Test button; the engine skips it until it recovers.
  const cooldowns = useProviderCooldowns();
  // One clock for every meter on this page, minute-granular. Without it the
  // countdown is computed once at render and then quietly ages -- which is the
  // whole of the operator's "so they update naturally".
  const nowMs = useMinuteNow();
  const { data: providerHealth } = useProviderHealth();
  const accountIssues = useMemo(
    () => Object.fromEntries((providerHealth?.issues ?? []).map((issue) => [issue.profileId, issue])),
    [providerHealth?.issues],
  );
  const [clearingCooldown, setClearingCooldown] = useState<string | null>(null);
  // Operator disable (canon availability, rulings 19/21): durable intent on the
  // ACCOUNT row, deliberately NOT a failure state. `disablingAccount` is the
  // in-flight write; `disableMenuFor` is the open duration popover.
  const [disablingAccount, setDisablingAccount] = useState<string | null>(null);
  const [switchingProvider, setSwitchingProvider] = useState<string | null>(null);
  const [disableMenuFor, setDisableMenuFor] = useState<string | null>(null);
  // The single per-row actions menu (ruling: one "..." trigger replaces the
  // 4-5 icon buttons that used to repeat on every grouped account row).
  // `disableMenuFor` doubles as this menu's "Turn off" drill-down step while
  // it is open for the same row.
  const [actionsMenuFor, setActionsMenuFor] = useState<string | null>(null);
  // A refresh-time auth issue means the stored sign-in can no longer refresh
  // itself. Router health is the provider-agnostic authority; usage remains a
  // compatibility source for providers whose usage reader already surfaced it.
  // Transient refresh failures retain last-good data and stay retryable.
  const { data: providerUsage } = useProviderUsage();
  const signedOutAccounts = useMemo(() => {
    const map: Record<string, boolean> = {};
    for (const snap of providerUsage?.providers ?? []) {
      if (snap.profileId && providerUsageIndicatesSignedOut(snap)) {
        map[snap.profileId] = true;
      }
    }
    for (const issue of Object.values(accountIssues)) {
      if (providerHealthIndicatesSignedOut(issue)) {
        map[issue.profileId] = true;
      }
    }
    return map;
  }, [accountIssues, providerUsage]);

  // Provider priority (Model Router): when no model selections are made,
  // providers are chosen in this order. Drag a card to change it; saved to
  // the routing store (read-modify-write so rules/lists are preserved).
  const routingApi = useRoutingApi();
  const [providerOrder, setProviderOrder] = useState<string[]>([]);
  // Per-provider account (auth-profile) failover order, keyed by provider id ->
  // ordered profile ids (e.g. anthropic -> ["anthropic:default", "anthropic:23a..."]).
  // The same order resolveAuthProfileOrder + the model-fallback engine consume,
  // so reordering accounts here changes which account the engine tries first.
  const [accountOrder, setAccountOrder] = useState<Record<string, string[]>>({});

  // Each provider's default pick (THE RULE: its recommended row, else its
  // first agentic model) -- shown on the card so the drag order reads as
  // "what would actually run". Re-fetched on routing events (re-order, edits).
  const [flagships, setFlagships] = useState<Record<string, string>>({});
  useEffect(() => {
    if (status !== "connected") return;
    let cancelled = false;
    const fetchFlagships = () => {
      void gw.request("routing.flagships", {}).then((res) => {
        if (cancelled || !res.ok) return;
        const payload = res.payload as { flagships?: Record<string, string> };
        setFlagships(payload.flagships ?? {});
      });
    };
    fetchFlagships();
    const unsub = gw.on("routing.event", (event: unknown) => {
      const type = (event as { type?: string } | undefined)?.type;
      if (type && type !== "route.resolved") fetchFlagships();
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [status, gw]);

  const fetchProviders = useCallback(async () => {
    try {
      const [statusRes, configRes] = await Promise.all([
        gw.request("onboard.status", {}),
        gw.request("config.get", {}),
      ]);
      // A transient failed status read is not evidence that every provider was
      // removed. Retain the last complete snapshot until an authoritative read
      // succeeds, otherwise a short gateway/cache race collapses the whole list.
      if (!statusRes.ok) return;
      const statusPayload = statusRes.payload as {
        providers?: ProviderInfo[];
        accountOrder?: Record<string, string[]>;
      };
      const list = (statusPayload.providers ?? []).map((row) => {
        const { catalogueAccount, catalogueLinks, catalogueKinds, lastSignIn: rawLastSignIn, ...rest } = row;
        const notes = parseAccountNotes(catalogueAccount);
        const links = parseProviderLinks(catalogueLinks);
        // What this account serves of what its provider offers: a sign-in serves chat.
        const kinds = kindsServedByAccount(parseProviderOfferKinds(catalogueKinds), row.type);
        const lastSignIn = parseLastSignIn(rawLastSignIn);
        // The card's kind comes from its own credential: two accounts of one
        // provider (an API key and a Claude Max sign-in) say different things.
        const accountKind = accountKindFor(row as AccountKindEvidence);
        return {
          ...rest,
          ...(notes ? { catalogueAccount: notes } : {}),
          ...(links ? { catalogueLinks: links } : {}),
          ...(kinds.length > 0 ? { catalogueKinds: kinds } : {}),
          ...(accountKind ? { accountKind } : {}),
          ...(lastSignIn ? { lastSignIn } : {}),
        };
      });
      const statusAccountOrder = statusPayload.accountOrder ?? {};

      // Detect custom models.providers entries not in onboard.status.
      // WORKAROUND: runtime doesn't report env-var-only provider plugins
      // in onboard.status. Remove when Player One fixes this upstream.
      if (configRes.ok) {
        const cfg = (configRes.payload as { config?: { models?: { providers?: Record<string, unknown> } } }).config;
        const customProviders = cfg?.models?.providers ?? {};
        const known = new Set(list.map((p) => p.provider));
        // inject-curated-models writes KEYLESS anthropic/openai/openai-codex
        // entries on every boot so the curated default models stay dispatchable.
        // They are NOT user-managed providers: listing them here makes them look
        // removable, but the next boot re-injects them -- the "I deleted ChatGPT
        // and it came back" bug. Skip the keyless curated ids. Operator-configured
        // providers (real apiKey) and keyless local providers (e.g. ollama) still
        // show. Mirrors checkOnboardStatus + useConnectedModels.
        const curatedProviderIds = new Set(["anthropic", "openai", "openai-codex"]);
        for (const [id, entry] of Object.entries(customProviders)) {
          if (!known.has(id) && entry && typeof entry === "object") {
            const e = entry as { apiKey?: string };
            const hasKey = typeof e.apiKey === "string" && e.apiKey.trim().length > 0;
            if (!hasKey && curatedProviderIds.has(id)) continue;
            const preview = e.apiKey ? `${e.apiKey.slice(0, 4)}...${e.apiKey.slice(-4)}` : "";
            const row = { provider: id, source: "env" as const, type: "api_key", ...(hasKey ? {} : { keyless: true as const }) };
            const accountKind = accountKindFor(row);
            list.push({ ...row, preview, id: `${id}:config`, ...(accountKind ? { accountKind } : {}) });
          }
        }
      }

      // Once a provider is on the store (has an auth-profile row), suppress its
      // legacy env row: a migrated provider shows ONE store-backed card, not a
      // stale env card beside it (the env var can linger in process.env after a
      // MIGRATE until the next restart).
      const profileProviders = new Set(
        list.filter((p) => p.source === "profile").map((p) => p.provider),
      );
      const deduped = list.filter(
        (p) => !(p.source === "env" && profileProviders.has(p.canonicalProvider ?? p.provider)),
      );

      setProviders(deduped);
      setAccountOrder(statusAccountOrder);
      try {
        const table = await routingApi.getTable();
        setProviderOrder(table.providerOrder ?? []);
      } catch {
        // Routing store unavailable: order editing simply stays load-ordered.
      }
    } finally {
      setLoading(false);
    }
  }, [gw, routingApi]);

  // Provider connection, cache flush and discovery completion can each emit a
  // catalogue change for one add operation. Serialise those reads and collapse
  // anything that arrives mid-request into one trailing refresh. The existing
  // rows stay mounted throughout; the skeleton is only for the first load.
  const loadInFlightRef = useRef<Promise<void> | null>(null);
  const loadPendingRef = useRef(false);
  const loadProviders = useCallback((): Promise<void> => {
    if (loadInFlightRef.current) {
      loadPendingRef.current = true;
      return loadInFlightRef.current;
    }

    const run = async () => {
      do {
        loadPendingRef.current = false;
        try {
          await fetchProviders();
        } catch {
          // Keep the last good snapshot. A later event or reconnect retries it.
        }
      } while (loadPendingRef.current);
    };

    const promise = run().finally(() => {
      loadInFlightRef.current = null;
      setLoading(false);
    });
    loadInFlightRef.current = promise;
    return promise;
  }, [fetchProviders]);

  /**
   * Account cards sorted by (1) provider priority then (2) per-provider account
   * order. Unlisted providers / accounts keep load order, after the ranked ones.
   * Both levels matter: the flat list is grouped by provider, and within a
   * provider the accounts read top-to-bottom in the fallback order the engine
   * uses. The sort is stable, so equal-rank cards keep their load order.
   */
  // Any provider with several linked accounts? Gates the one-off failover
  // notice under the section description (adjacent same-provider cards render
  // as one chained group).
  const hasAccountGroups = providers.length > 1 &&
    new Set(providers.map((p) => p.provider)).size < providers.length;

  const orderedProviders = (() => {
    const providerRank = new Map(providerOrder.map((id, i) => [id, i]));
    const rankProvider = (p: ProviderInfo) =>
      providerRank.get(p.provider) ?? providerOrder.length;
    const rankAccount = (p: ProviderInfo) => {
      const order = accountOrder[p.provider];
      if (!order) return Number.MAX_SAFE_INTEGER;
      const idx = order.indexOf(p.id);
      return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
    };
    return [...providers].sort((a, b) => {
      const byProvider = rankProvider(a) - rankProvider(b);
      if (byProvider !== 0) return byProvider;
      return rankAccount(a) - rankAccount(b);
    });
  })();

  const handleProviderReorder = useCallback(
    async (srcIdx: number, targetIdx: number) => {
      const src = orderedProviders[srcIdx];
      const tgt = orderedProviders[targetIdx];
      if (!src || !tgt) return;

      // Same provider, different account cards -> reorder ACCOUNTS within that
      // provider (auth-profile failover order). This is what the engine reads
      // first, so dragging account A above account B makes A the first try.
      if (src.provider === tgt.provider) {
        const provider = src.provider;
        const ids = orderedProviders.filter((p) => p.provider === provider).map((p) => p.id);
        const from = ids.indexOf(src.id);
        const to = ids.indexOf(tgt.id);
        if (from === -1 || to === -1 || from === to) return;
        const next = ids.filter((id) => id !== src.id);
        next.splice(next.indexOf(tgt.id) + (from < to ? 1 : 0), 0, src.id);
        setAccountOrder((prev) => ({ ...prev, [provider]: next }));
        try {
          const res = await gw.request("providers.setAccountOrder", { provider, order: next });
          if (!res.ok) throw new Error(res.error?.message ?? "request failed");
          toast.success("Account order saved.");
        } catch (err) {
          toast.error(
            `Couldn't save account order: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return;
      }

      // Different providers -> reorder by unique provider id (provider priority).
      const uniqueIds = [...new Set(orderedProviders.map((p) => p.provider))];
      const fromId = src.provider;
      const toId = tgt.provider;
      const next = uniqueIds.filter((id) => id !== fromId);
      next.splice(next.indexOf(toId) + (srcIdx < targetIdx ? 1 : 0), 0, fromId);
      setProviderOrder(next);
      try {
        const table = await routingApi.getTable();
        await routingApi.setTable({ ...table, providerOrder: next });
        toast.success("Provider order saved.");
      } catch (err) {
        toast.error(
          `Couldn't save provider order: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    [orderedProviders, routingApi, gw],
  );

  // Pointer-driven reorder: one path for mouse, finger and pen. Only the grip
  // is wired, so the rest of the card stays scrollable on touch.
  const reorder = useReorderDrag((from, to) => void handleProviderReorder(from, to));

  useEffect(() => {
    if (status !== "connected") return;
    void loadProviders();
    // A provider can be connected / removed from OTHER surfaces too: the
    // add-provider modal, the agent `providers` tool, an auth flush, or a second
    // browser tab. Those emit `config.changed` (the runtime's catalogue-changed
    // broadcast). The model picker already listens for it; this list must too,
    // or it goes stale until a manual reload even though the picker updated.
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const unsub = gw.on("config.changed", () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void loadProviders();
      }, PROVIDER_REFRESH_DEBOUNCE_MS);
    });
    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      unsub();
    };
  }, [status, gw, loadProviders]);

  // MIGRATE a legacy env-var credential onto the secure store (auth-profiles +
  // providers.db) via the plugin's providers.migrateFromEnv RPC. Hot, no restart:
  // the runtime stores the key (reused providers.connect path) and clears the
  // 1p.json env.vars entry under the config lock.
  const handleMigrate = useCallback(
    (p: ProviderInfo) => {
      const target = p.canonicalProvider ?? p.provider;
      void (async () => {
        setMigrating(p.id);
        try {
          const res = await gw.request("providers.migrateFromEnv", { provider: target });
          if (!res.ok) throw new Error(res.error?.message ?? "request failed");
          const payload = res.payload as { bakedEnvRemains?: boolean };
          if (payload?.bakedEnvRemains) {
            toast.success(
              "Migrated to the secure store. A container/system env var remains and can't be removed here; the stored credential now takes precedence.",
            );
          } else {
            toast.success(`Migrated ${providerDisplayName(target)} to the secure store.`);
          }
          // providers.connect broadcasts config.changed (the listener reloads);
          // force a reload too so the card updates immediately.
          void loadProviders();
        } catch (err) {
          toast.error(`Couldn't migrate: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          setMigrating(null);
        }
      })();
    },
    [gw, loadProviders],
  );

  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleRemoveClick = useCallback((profileId: string) => {
    if (confirmRemove === profileId) {
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
      setConfirmRemove(null);
      void (async () => {
        setRemoving(profileId);
        try {
          const provider = providers.find(p => p.id === profileId);
          const isConfigProvider = profileId.endsWith(":config");

          if (isConfigProvider && provider) {
            // Provider CONNECTION lives in the runtime providers store now; the
            // config-resolution overlay re-injects any store provider the config
            // lacks. So removing it from config alone makes it "come back" on the
            // next read -- delete it from the store FIRST so it stays gone. Then
            // the config.patch below clears any lingering config copy (transition).
            await gw.request("providers.delete", { id: provider.provider }).catch(() => {});
            // Config-based provider: remove from models.providers via config.patch
            const configRes = await gw.request("config.get", {});
            if (configRes.ok) {
              const configPayload = configRes.payload as { config?: Record<string, unknown>; hash?: string };
              const baseHash = configPayload.hash;
              const raw = JSON.stringify({ models: { providers: { [provider.provider]: null } } });
              // [g1-patch] config.patch requires acknowledged_skills_loaded:true;
              // the UI acknowledges on the operator's behalf (human-supervised).
              const patchParams: Record<string, unknown> = {
                raw,
                acknowledged_skills_loaded: true,
              };
              if (baseHash) patchParams.baseHash = baseHash;
              const patchRes = await gw.request("config.patch", patchParams);
              if (patchRes.ok) {
                setProviders(prev => prev.filter(p => p.id !== profileId));
                setTestResults(prev => { const next = { ...prev }; delete next[profileId]; return next; });
              } else {
                showRemoveError(provider.provider, patchRes.error?.message);
              }
            }
          } else {
            const res = await gw.request("onboard.auth.remove", { profileId });
            if (res.ok) {
              setProviders(prev => prev.filter(p => p.id !== profileId));
              setTestResults(prev => { const next = { ...prev }; delete next[profileId]; return next; });
            } else {
              showRemoveError(provider?.provider ?? profileId, res.error?.message);
            }
          }
        } catch (err) {
          showRemoveError(profileId, err instanceof Error ? err.message : String(err));
        } finally {
          setRemoving(null);
        }
      })();
    } else {
      setConfirmRemove(profileId);
      if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = setTimeout(() => setConfirmRemove(null), 3000);
    }
  }, [gw, confirmRemove, providers]);

  const handleClearCooldown = useCallback(async (p: ProviderInfo) => {
    setClearingCooldown(p.id);
    try {
      // Clear ONLY this account (by profileId == p.id). Never pass it as
      // `provider` -- that branch wipes every account of the provider.
      await clearAccountCooldown(gw, p.id);
      invalidateProviderUsage(); // nudge the cooldown poll + usage chips to refetch now
      toast.success(`${providerDisplayName(p.provider)} cooldown cleared`);
    } catch (e) {
      toast.error(`Couldn't clear cooldown: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setClearingCooldown(null);
    }
  }, [gw]);

  const handleTest = useCallback(async (p: ProviderInfo) => {
    setTestResults(prev => ({ ...prev, [p.id]: { status: "testing" } }));

    try {
      if (!modelsRef.current) {
        const modelsRes = await gw.request("models.list", {});
        if (!modelsRes.ok) throw new Error("Failed to fetch models");
        const payload = modelsRes.payload as { models?: ModelEntry[] };
        modelsRef.current = payload.models ?? [];
      }

      const model = pickTestModel(modelsRef.current, p.provider);
      if (!model) {
        // A MEDIA-ONLY provider (e.g. fal) has models, but none are chat-capable,
        // so pickTestModel finds nothing to probe and the API is NOT called.
        // Report the honest "configured" state (not "connected") and name the real
        // check. The server-side derivation applies the same chat-capability gate.
        const providerModels = modelsRef.current.filter(
          (m) => m.provider.toLowerCase() === p.provider.toLowerCase(),
        );
        const mediaOnly =
          providerModels.length > 0 &&
          providerModels.every((m) => m.capabilities?.chat === "unsupported");
        // A decision model provider's key is proven with the provider at connect time
        // (the runtime refuses to link one it rejects), so "verified" is honest
        // here in a way it is not for a media provider, whose key is first
        // exercised by generating something.
        const judgementOnly =
          mediaOnly && providerModels.some((m) => m.capabilities?.judgement === "native");
        setTestResults(prev => ({
          ...prev,
          [p.id]: judgementOnly
            ? {
                status: "media",
                specialist: "judgement",
                verifyHint: "Key verified when it was connected: ask an agent to decide something to try it",
              }
            : mediaOnly
              ? { status: "media", specialist: "media", verifyHint: "Configured: generate media to verify" }
              : { status: "fail", error: `No models found for ${providerDisplayName(p.provider)}` },
        }));
        return;
      }

      const probeRes = await gw.request("providers.probe", {
        provider: p.provider,
        model: `${model.provider}/${model.id}`,
        ...(p.source === "profile" ? { profileId: p.id } : {}),
      });
      if (!probeRes.ok) {
        throw new Error(probeRes.error?.message ?? "Provider test failed");
      }
      const result = (probeRes.payload as {
        result?: {
          status?: string;
          model?: string;
          latencyMs?: number;
          error?: string;
          issue?: ProviderIssue;
        };
      }).result;
      if (!result) {
        throw new Error("Provider test returned no result");
      }
      if (result.status !== "ok") {
        const message = result.issue
          ? `${result.issue.title}: ${result.issue.message}`
          : result.error || "Provider test failed";
        setTestResults(prev => ({
          ...prev,
          [p.id]: { status: "fail", error: message, issue: result.issue },
        }));
        invalidateProviderUsage();
        return;
      }
      setTestResults(prev => ({
        ...prev,
        [p.id]: {
          status: "ok",
          model: result.model ?? `${model.provider}/${model.id}`,
          latencyMs: result.latencyMs,
        },
      }));
      invalidateProviderUsage();
    } catch (err) {
      setTestResults(prev => ({
        ...prev,
        [p.id]: { status: "fail", error: err instanceof Error ? err.message : String(err) },
      }));
    }
  }, [gw]);

  const openModal = useCallback((providerId?: string, profileId?: string, notice?: string) => {
    modalReturnFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    setModalProviderId(providerId);
    setModalProfileId(profileId);
    setModalNotice(notice);
    setShowModal(true);
  }, []);

  // The page title's own "Add provider" button (Settings.tsx's PageHeader
  // actions) opens this same dialog; hidden while the list is empty, since
  // the empty state carries its own quick-add CTA. Memoized: the registered
  // function's identity must stay stable across renders, or re-registering
  // it on every render loops with the provider's own state update.
  const providersPresent = providers.length > 0;
  const addProviderTrigger = useMemo(
    () => (providersPresent ? () => openModal() : null),
    [providersPresent, openModal],
  );
  useRegisterProviderAddTrigger(addProviderTrigger);

  const closeModal = useCallback(() => {
    setShowModal(false);
    setModalProviderId(undefined);
    setModalProfileId(undefined);
    setModalNotice(undefined);
    setAddingName(null);
  }, []);

  const [refreshing, setRefreshing] = useState<string | null>(null);
  const [refreshMsg, setRefreshMsg] = useState<Record<string, { text: string; ok: boolean }>>({});
  // Last-sign-in notes the operator dismissed, by profile id -> the attempt's
  // time, so a dismissed note stays dismissed and a newer failure shows again.
  const [dismissedSignIns, setDismissedSignIns] = useState<Record<string, string>>(readDismissedSignIns);
  const dismissLastSignIn = useCallback((profileId: string, at: string) => {
    setDismissedSignIns((prev) => {
      const next = { ...prev, [profileId]: at };
      writeDismissedSignIns(next);
      return next;
    });
  }, []);

  const handleRefresh = useCallback(async (p: ProviderInfo) => {
    // Only OAuth credentials can be refreshed; others go straight to re-auth.
    if (p.type !== "oauth") {
      openModal(setupIdForProvider(p), p.id);
      return;
    }

    setRefreshing(p.id);
    setRefreshMsg((prev) => { const next = { ...prev }; delete next[p.id]; return next; });
    let res: Awaited<ReturnType<typeof gw.request>>;
    try {
      res = await gw.request(
        "onboard.oauth.refresh",
        buildOAuthRefreshRequest(p.provider, p.id),
      );
    } catch (err) {
      // No answer at all: signing in would need the same connection, so say
      // what happened rather than open a sign-in that cannot finish.
      setRefreshing(null);
      setRefreshMsg((prev) => ({ ...prev, [p.id]: { text: signInNoAnswerMessage("refresh", err), ok: false } }));
      return;
    }
    try {
      if (res.ok) {
        const payload = res.payload as { expiresAt?: string };
        // A SIXTH copy of the duration rule lived here -- "valid for 8h 5m",
        // hand-rolled inside a click handler, on the same page as the cooldown
        // tag and the usage meters. Found by the guard below rather than by
        // reading, which is the whole argument for having one.
        const expiresAt = payload.expiresAt ? new Date(payload.expiresAt).getTime() : NaN;
        const timeStr = Number.isFinite(expiresAt)
          ? formatTimeUntil(expiresAt, Date.now()) || "less than a minute"
          : "8h";
        setRefreshMsg((prev) => ({ ...prev, [p.id]: { text: `Refreshed -- valid for ${timeStr}`, ok: true } }));
        // A test result describes the credential that existed before this
        // refresh. Keeping a failed result here makes a successful refresh look
        // broken until the operator leaves the page and comes back.
        setTestResults((prev) => {
          const next = { ...prev };
          delete next[p.id];
          return next;
        });
        setTimeout(() => setRefreshMsg((prev) => { const next = { ...prev }; delete next[p.id]; return next; }), 8000);
        await loadProviders();
        return;
      }
    } finally {
      setRefreshing(null);
    }

    // The provider (or the runtime) refused the refresh: say why on the card,
    // where it stays until dismissed, and open this account's sign-in with the
    // same reason above it.
    const reason = res.error?.message ?? "Player One gave no reason";
    setRefreshMsg((prev) => ({ ...prev, [p.id]: { text: `Refresh failed: ${reason}`, ok: false } }));
    openModal(setupIdForProvider(p), p.id, `Refreshing this account failed: ${reason}. Sign in again to reconnect it.`);
  }, [gw, openModal, loadProviders]);

  const dismissRefreshMsg = useCallback((profileId: string) => {
    setRefreshMsg((prev) => { const next = { ...prev }; delete next[profileId]; return next; });
  }, []);

  const handleAddSuccess = useCallback(() => {
    closeModal();
    modelsRef.current = null;
    // Provider tests are point-in-time results tied to the old credential.
    // OAuth reconnect can replace a credential without remounting this page,
    // so discard those results at the same boundary as the usage/account
    // snapshots. Otherwise the old structured auth error remains visible even
    // though the newly issued credential is already working.
    setTestResults({});
    setRefreshMsg({});
    onProviderAdded?.();
    // ProviderSetupScreen follows onSuccess with recheck(loadProviders), while
    // config.changed covers external changes. Only the first-run readiness gate
    // needs a delayed second check for discovery-backed providers.
    if (onProviderAdded) setTimeout(onProviderAdded, 2000);
  }, [closeModal, onProviderAdded]);

  const handleRenameAccount = useCallback(
    async (profileId: string, name: string) => {
      const customName = name.trim();
      const response = await gw.request("providers.setAccountName", {
        profileId,
        name: customName || null,
      });
      if (!response.ok) {
        const message = response.error?.message ?? "The connection name could not be saved.";
        toast.error(message);
        throw new Error(message);
      }

      const applyName = (provider: ProviderInfo): ProviderInfo =>
        provider.id === profileId
          ? { ...provider, customName: customName || undefined }
          : provider;
      setProviders((current) => current.map(applyName));
      setDetailProvider((current) => (current ? applyName(current) : current));
      toast.success(customName ? `Connection named ${customName}.` : "Connection name removed.");
    },
    [gw],
  );

  /** Apply a standing disable, or lift it, on one account row locally. Both
   *  writes broadcast the catalogue change this page already reloads on, so
   *  this only spares the row a round-trip's worth of stale state. */
  const applyDisabledLocally = useCallback(
    (profileId: string, disabled: ProviderInfo["disabled"]) => {
      setProviders((current) =>
        current.map((p) => (p.id === profileId ? { ...p, disabled } : p)),
      );
    },
    [],
  );

  const handleDisableAccount = useCallback(
    async (p: ProviderInfo, durationMs?: number) => {
      setDisableMenuFor(null);
      setDisablingAccount(p.id);
      try {
        const res = await gw.request("providers.setAccountDisabled", {
          profileId: p.id,
          // Omitted entirely, not sent as undefined: the schema forbids
          // unknown/extra properties and "permanent" IS the absent duration.
          ...(durationMs === undefined ? {} : { durationMs }),
        });
        if (!res.ok) throw new Error(res.error?.message ?? "request failed");
        const { until } = res.payload as { until: number | null };
        applyDisabledLocally(p.id, { until, setAt: Date.now() });
        toast.success(
          until === null
            ? `${providerDisplayName(p.provider)} is off until you turn it back on.`
            : `${providerDisplayName(p.provider)} is off until ${formatAvailabilityUntil(until)}.`,
        );
      } catch (err) {
        toast.error(
          `Couldn't turn off ${providerDisplayName(p.provider)}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        setDisablingAccount(null);
      }
    },
    [gw, applyDisabledLocally],
  );

  /**
   * The provider-level switch (operator: "a provider level switch ... make it
   * a switch?"). First UI caller of `providers.setEnabled`, which has existed
   * RPC-only -- which is why the operator had never seen such a control.
   *
   * SHIPS WITH ENFORCEMENT, deliberately. Routing has honoured this bit since
   * 25743a4e2, but until #488's open half lands nothing on the explicit
   * dispatch path reads the providers store, so a pinned or hand-picked model
   * still answers. A switch must not exist ahead of that, so this
   * control lands in the same increment as the admission gate and says plain
   * "Off" because by then it is simply true.
   */
  const handleToggleProvider = useCallback(
    async (provider: string, nextEnabled: boolean) => {
      const key = provider.toLowerCase();
      setSwitchingProvider(key);
      try {
        const res = await gw.request("providers.setEnabled", { id: provider, enabled: nextEnabled });
        if (!res.ok) throw new Error(res.error?.message ?? "request failed");
        // Optimistic: the runtime broadcasts config.changed, which re-runs
        // fetchProviders, but the switch should not lag a round trip.
        setProviders((prev) =>
          prev.map((row) =>
            row.provider.toLowerCase() === key ? { ...row, providerSwitchedOff: !nextEnabled } : row,
          ),
        );
        toast.success(
          nextEnabled
            ? `${providerDisplayName(provider)} is back on.`
            : `${providerDisplayName(provider)} is off.`,
        );
      } catch (err) {
        toast.error(
          `Couldn't switch ${providerDisplayName(provider)}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        setSwitchingProvider(null);
      }
    },
    [gw],
  );

  const handleReEnableAccount = useCallback(
    async (p: ProviderInfo) => {
      setDisablingAccount(p.id);
      try {
        const res = await gw.request("providers.clearAccountDisabled", { profileId: p.id });
        if (!res.ok) throw new Error(res.error?.message ?? "request failed");
        applyDisabledLocally(p.id, undefined);
        toast.success(`${providerDisplayName(p.provider)} is back on.`);
      } catch (err) {
        toast.error(
          `Couldn't turn ${providerDisplayName(p.provider)} back on: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        setDisablingAccount(null);
      }
    },
    [gw, applyDisabledLocally],
  );

  // A timed disable ends by derivation, so nothing tells this page when the
  // moment arrives: no sweep, no event, and (unlike cooldowns) no poll whose
  // re-render would incidentally refresh the tag. Without this the row would
  // still read "Disabled until 14:00" at half past -- exactly the kind of
  // surface that lies about why an account is off. Re-render once at the
  // nearest deadline; the effect then re-arms for the one after it.
  const [disableExpiryTick, setDisableExpiryTick] = useState(0);
  useEffect(() => {
    const now = Date.now();
    const nextExpiry = providers
      .map((p) => p.disabled?.until)
      .filter((until): until is number => typeof until === "number" && until > now)
      .sort((a, b) => a - b)[0];
    if (nextExpiry === undefined) return;
    const timer = setTimeout(() => setDisableExpiryTick((n) => n + 1), nextExpiry - now + 1_000);
    return () => clearTimeout(timer);
  }, [providers, disableExpiryTick]);

  return (
    // No card wrapper: this section IS the Providers page body, so a card here
    // was a container inside the page container. `embedded` now only marks the
    // in-modal use, which already sits on its own surface.
    <div className="space-y-4">
      {/* The actions are a fixed ~250px (the nowrap "Watch: adding a provider"
          pill plus the tip button) and never shrink, so on a narrow row the
          title column absorbed the whole deficit and wrapped one word per
          line. `flex-wrap` plus a text basis drops the actions onto a second
          ROW as soon as both no longer fit.

          This keys off the CONTAINER, not the viewport: a `sm:` breakpoint
          missed the case that actually bit us, since this card is also narrow
          on a wide screen (embedded in the gate + provider modals). */}
      {/* Two notes side by side: how linked accounts fail over, and what the
          order means. They answer the same question from two angles, so they
          read better as a pair than stacked. The failover note only appears
          when some provider actually has several accounts, in which case the
          guidance takes the full width on its own. */}
      <div className={`grid gap-3 ${hasAccountGroups ? "lg:grid-cols-2" : "grid-cols-1"}`}>
        {hasAccountGroups && (
          <Notice tone="info" accent>
            <Info aria-hidden="true" />
            <NoticeText>
              Linked accounts back each other up, top to bottom. When one hits its limit, the next
              takes over, so your model keeps working as long as any account has capacity.
            </NoticeText>
          </Notice>
        )}
        <Notice>
          <Info aria-hidden="true" />
          <NoticeText>
            Providers may expire; use refresh if one gives trouble. Drag to reorder: with no model
            selected, this order decides.
          </NoticeText>
        </Notice>
      </div>

      {/* Current providers list */}
      {loading ? (
        <div className="space-y-1.5">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex min-h-[4.5rem] items-center gap-3 pr-3 rounded-lg bg-card shadow-surface animate-pulse overflow-hidden">
              <div className="shrink-0 h-[4.5rem] w-[4.5rem] bg-muted" />
              <div className="flex-1 min-w-0 space-y-2">
                <div className="h-4 w-24 rounded bg-muted" />
                <div className="h-3 w-16 rounded bg-muted" />
              </div>
            </div>
          ))}
        </div>
      ) : providers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-gradient-to-b from-muted/40 to-transparent px-6 py-10 text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/10 ring-1 ring-primary/15">
            <Zap className="h-7 w-7 text-primary" />
          </div>
          <h3 className="text-sm font-semibold text-foreground">Connect your first provider</h3>
          <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-muted-foreground">
            Agents need a model provider to think. Subscriptions cost 5-10x less than
            API keys, so start with one of these:
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            {QUICK_ADD_PROVIDERS.map((q) => (
              <button
                key={q.setupId}
                onClick={() => openModal(q.setupId)}
                className="flex items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-sm font-medium text-foreground shadow-sm transition-all hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-md"
              >
                <ProviderLogo providerId={q.logo} name={q.name} className="h-5 w-5 rounded" />
                {q.name}
              </button>
            ))}
          </div>
          <button
            onClick={() => openModal()}
            className="mt-5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            Or browse all providers →
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          {/* The gap separates GROUPS (linked account segments zero it with
              !mt-0), so it can be generous -- it is the visual group boundary. */}
          {orderedProviders.map((p, i) => {
            const providerName = providerDisplayName(p.provider);
            const test = testResults[p.id] ?? { status: "idle" as const };
            // Operator intent outranks every failure state for what the row
            // REPORTS (canon availability precedence): while you have this
            // account off, "you turned it off" is the honest reason it is not
            // serving, not whatever the failure bookkeeping also noticed.
            const operatorDisabled = standingOperatorDisable(p);
            // Accounts of one provider move as ONE unit on cross-provider drags
            // (provider priority), so render them as one segmented surface:
            // no gap, matching rounded corners only at the group's own ends,
            // the chain-link divider marking the seam between segments.
            // Within the group a drag still reorders accounts.
            const groupedWithPrev = orderedProviders[i - 1]?.provider === p.provider;
            const groupedWithNext = orderedProviders[i + 1]?.provider === p.provider;
            // The provider-level switch belongs to the GROUP, and the group has
            // no element of its own -- it is merged borders across sibling
            // cards. So it renders on the group's first card, which is its top
            // edge. (A true overhang is not available: the card sets
            // overflow-hidden to clip the segmented rounded corners.)
            const isGroupHead = !groupedWithPrev;
            // Consumed, never derived: my earlier local read matched ids by a
            // plain lowercase compare and would have shown an ALIASED
            // switched-off provider as on -- the exact defeat 25743a4e2's
            // comment warns about. The runtime normalises once instead.
            const providerSwitchedOff = p.providerSwitchedOff === true;
            // A rate limit reaches this row by TWO routes: providers.health
            // reports it as an account ISSUE (which carries no `until`), and
            // cooldowns.list carries the real cooldown ROW (which does). When
            // both arrive the row says the same thing twice -- once with a
            // time, once without -- so the cooldown tag wins, because it is
            // the one that can answer "for how long". Suppression is scoped to
            // the reasons a cooldown actually covers: an auth or billing issue
            // sitting alongside a cooldown is a DIFFERENT fact and still gets
            // said. Do not paper over the missing time by copying the
            // cooldown's `until` onto the issue line -- the issue path genuinely
            // does not know it, and a surface must not invent what it was not told.
            // The precedence noted above, applied: operator intent outranks the
            // failure bookkeeping, so a row the operator switched off says only
            // that. A limit it hit before being turned off is stale the moment
            // it stops serving, and reporting both invites the reading that the
            // switch failed to take.
            const accountIssue =
              signedOutAccounts[p.id] || operatorDisabled || providerSwitchedOff
                ? undefined
                : accountIssues[p.id];
            const cooldownSaysIt =
              !!cooldowns[p.id] &&
              !operatorDisabled &&
              (accountIssue?.reason === "rate_limit" || accountIssue?.reason === "overloaded");
            const accountsInGroup = orderedProviders.filter(
              (entry) => entry.provider === p.provider,
            ).length;
            // Most groups are one kind straight through (every Claude account
            // here is a Subscription), so the badge says it ONCE, at the
            // header, instead of on every row. It drops back to the row only
            // where it is actually informative: two accounts of one provider
            // CAN differ (an API key beside a sign-in), and stating one kind
            // for the whole group there would just be wrong.
            // What the provider's accounts serve together: an API key beside a sign-in brings every kind.
            const groupKinds = parseProviderOfferKinds(
              orderedProviders
                .filter((entry) => entry.provider === p.provider)
                .flatMap((entry) => entry.catalogueKinds ?? []),
            );
            const kindVariesInGroup =
              new Set(
                orderedProviders.filter((entry) => entry.provider === p.provider).map((entry) => entry.accountKind),
              ).size > 1;
            // Short weekly-quota bar, for whichever providers report one
            // (Anthropic's Max/Pro plans; a plain API key reports none). The
            // label area it follows is a fixed width precisely so this bar
            // lands in the same spot on every row, "Claude Pro" or "Claude
            // Max 20x" alike.
            const weekWindow = providerUsage?.providers
              ?.find((snap) => snap.profileId === p.id)
              ?.windows?.find((w) => w.label === "Week");
            // Shown when the provider/account distinction is real (more than
            // one account) OR when it is already off -- the second half is a
            // RECOVERY guarantee, not a nicety: a provider switched off by RPC
            // or CLI, or one that drops to a single account while off, must
            // stay reachable from the UI or the state is unrecoverable here.
            const showProviderSwitch = isGroupHead && (accountsInGroup > 1 || providerSwitchedOff);
            return (
              <Fragment key={p.id}>
              {showProviderSwitch && (
                /* The provider's own row, above its account cards: the group
                   finally has an element of its own. Deliberately NOT a
                   wrapper -- it is a sibling, so per-account drag hit-testing
                   (reorder.itemProps lives on the cards) is untouched, and it
                   carries no itemProps of its own so it can never become a
                   drop target.

                   Title left, switch right: the convention the account rows
                   below already use, so the eye finds controls in one column.

                   When the group is off this row is where "Off" is said ONCE -- the group fact stated at the group, which is
                   the operator's decluttering instinct landing at the right
                   level. Per-account labels stay only where independently
                   true, so turning the provider back on cannot reveal an
                   account state that was quietly suppressed. */
                <div
                  className={`flex items-center justify-between gap-3 rounded-t-xl bg-card px-3 pb-2 pt-2.5 ${
                    providerSwitchedOff ? GROUP_SWITCHED_OFF_ROW_CLASSES : ""
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    {/* The ONE big logo for the group -- every row below gets
                        the small version instead. Default model: identical
                        for every account in this group (a provider-level
                        fact), so it lives here ONCE instead of repeating down
                        4-6 account rows. The kind badge stays on each row
                        below -- two accounts of one provider CAN differ (an
                        API key beside a sign-in), so it is never safe to
                        state once at the group. A single-account provider has
                        no repetition problem, so it keeps showing its own
                        name and default model on its own row instead. */}
                    {accountsInGroup > 1 && (
                      <ProviderLogo
                        providerId={p.provider}
                        name={providerName}
                        className={`h-11 w-11 shrink-0 rounded-xl ${
                          providerSwitchedOff ? SWITCHED_OFF_LOGO_CLASSES : ""
                        }`}
                        fallbackClassName={providerColor(p.provider)}
                      />
                    )}
                    <div className="min-w-0">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={`truncate text-sm font-semibold ${
                            providerSwitchedOff ? "text-muted-foreground" : "text-foreground"
                          }`}
                        >
                          {providerName}
                        </span>
                        {accountsInGroup > 1 && !kindVariesInGroup && <AccountKindLabel kind={p.accountKind} />}
                      </div>
                      {accountsInGroup > 1 && flagships[p.provider] && (
                        <div
                          className="mt-0.5 truncate text-[11px] text-muted-foreground"
                          title="Default model: what routing picks from this provider when nothing is specified"
                        >
                          Default: <span className="font-mono">{flagships[p.provider]}</span>
                        </div>
                      )}
                      {accountsInGroup > 1 && <ProviderOffersLine kinds={groupKinds} />}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {providerSwitchedOff && (
                      /* Sits immediately LEFT of the switch (operator
                         placement): the state and the control that changes it
                         read as one unit, rather than the label drifting off
                         beside the title. Same chip the account rows use --
                         the weight it carries one level down. */
                      <span
                        className={`flex h-6 shrink-0 items-center gap-1 rounded px-1.5 text-xs font-medium ${availabilityToneClasses(
                          "intent",
                        )}`}
                        title={`You switched ${providerName} off. Nothing routes to it and its models cannot be chosen to run, though they stay listed so you can see what is off.`}
                      >
                        <Ban className="h-3.5 w-3.5 shrink-0" />
                        Off
                      </span>
                    )}
                  <Switch
                    checked={!providerSwitchedOff}
                    disabled={switchingProvider === p.provider.toLowerCase()}
                    onCheckedChange={(next) => void handleToggleProvider(p.provider, next)}
                    aria-label={`${providerName}: ${providerSwitchedOff ? "off" : "on"}. Switch the whole provider ${providerSwitchedOff ? "on" : "off"}.`}
                    title={
                      providerSwitchedOff
                        ? `You switched ${providerName} off. Nothing routes to it and its models cannot be chosen to run, though they stay listed so you can see what is off.`
                        : `Switch ${providerName} off. Its models stay listed but nothing will run on them.`
                    }
                  />
                  </div>
                </div>
              )}
              <div
                {...reorder.itemProps(i)}
                style={
                  reorder.activeIndex === i
                    ? { transform: `translateY(${reorder.dragOffsetY}px)`, transition: "none" }
                    : undefined
                }
                className={`relative bg-card ${
                  // pointer-events-none so this floating row stops winning its
                  // OWN hit-test: elementFromPoint (indexAtPoint) would
                  // otherwise always find the row under the pointer to BE the
                  // dragged row itself, since it is now rendered right there,
                  // and overIndex could never resolve to anything else. The
                  // handle still gets pointermove/pointerup -- those ride the
                  // pointer CAPTURE it took on pointerdown, which bypasses
                  // hit-testing entirely and is unaffected by this.
                  reorder.activeIndex === i
                    ? "z-10 scale-[1.02] rounded-xl shadow-raised pointer-events-none"
                    : "overflow-hidden transition-all"
                } ${
                  // A provider row directly above owns the spacing.
                  showProviderSwitch ? "!mt-0" : ""
                } ${
                  // The whole group greys while the provider is switched off --
                  // muted tokens, never opacity, so the red state labels inside
                  // stay legible (the cascade lesson: a child cannot be more
                  // opaque than its parent). Grey informs here and blocks
                  // nothing: every control below stays clickable. An opaque
                  // fill carries the state at the group's own edge; the chain
                  // divider below already marks the account boundary, so no
                  // border is needed to read the group as one unit.
                  providerSwitchedOff ? GROUP_SWITCHED_OFF_ROW_CLASSES : ""
                } ${
                  // The group header, not this row, owns the top rounding
                  // once it is shown -- it is the same bg-card container now.
                  // A lifted, dragged row floats free of the group shape
                  // (rounded-xl above), so this is skipped for it.
                  reorder.activeIndex === i
                    ? ""
                    : showProviderSwitch || groupedWithPrev
                      ? "!mt-0 rounded-t-none"
                      : "rounded-t-xl"
                } ${
                  reorder.activeIndex === i ? "" : groupedWithNext ? "rounded-b-none" : "rounded-b-xl"
                } ${
                  reorder.overIndex === i && reorder.activeIndex !== null && reorder.activeIndex !== i
                    ? MODEL_ROW_DRAG_OVER_FILL
                    : ""
                } ${p.migratable ? "opacity-70" : ""}`}
              >
                  {/* Internal divider between linked accounts of one provider:
                      a hairline with a chain link, so the group visibly reads
                      as accounts chained to the same provider. Hidden while
                      THIS row is the one lifted and floating -- it is a child
                      of the row, so it would otherwise float away with it
                      instead of marking the seam it actually belongs to. */}
                  {groupedWithPrev && reorder.activeIndex !== i && (
                    <div aria-hidden className="flex items-center px-3 pt-0.5 text-muted-foreground/50">
                      <div className="h-px flex-1 bg-border" />
                      <Link2 className="mx-2 h-3 w-3 shrink-0" />
                      <div className="h-px flex-1 bg-border" />
                    </div>
                  )}
                  <div
                    className={`flex items-center gap-2 sm:gap-3 pl-1 pr-2 sm:pr-3 ${
                      accountsInGroup > 1 ? "min-h-[2.75rem] py-1.5" : "min-h-[4rem] py-2.5"
                    }`}
                  >
                    {/* The GRIP is the drag source, not the whole card. A
                        `draggable` card covers the entire list, and on iOS
                        Safari touching one starts a drag lift instead of
                        scrolling -- which left the list, and the buttons below
                        it, unreachable on a phone. Confining the gesture to the
                        handle leaves the rest of the card scrollable.
                        Wide enough to be a real touch target. */}
                    <div
                      {...reorder.handleProps(i)}
                      title="Drag to reorder"
                      aria-label={`Reorder ${providerName}`}
                      className="shrink-0 self-stretch flex items-center justify-center w-8 -mr-1.5 cursor-grab active:cursor-grabbing text-muted-foreground/40 hover:text-muted-foreground"
                    >
                      <GripVertical className="w-4 h-4" />
                    </div>
                    {/* Logo + identity open the full-detail modal; the action
                        buttons stay separate so they aren't nested in a button. */}
                    <button
                      type="button"
                      onClick={() => setDetailProvider(p)}
                      title="View provider details"
                      className="flex flex-1 min-w-0 items-center gap-3 self-stretch rounded-lg px-1.5 text-left group"
                    >
                    {/* No per-row logo once grouped -- the header's one big
                        logo already says which provider this is. */}
                    {accountsInGroup === 1 && (
                      <ProviderLogo
                        providerId={p.provider}
                        name={providerName}
                        className={`h-12 w-12 sm:h-14 sm:w-14 shrink-0 rounded-xl ${
                          providerSwitchedOff ? SWITCHED_OFF_LOGO_CLASSES : ""
                        }`}
                        fallbackClassName={providerColor(p.provider)}
                        fallback={p.source === "env" ? (
                          <Globe className="w-6 h-6 sm:w-7 sm:h-7" />
                        ) : p.type === "oauth" ? (
                          <Shield className="w-6 h-6 sm:w-7 sm:h-7" />
                        ) : (
                          undefined
                        )}
                      />
                    )}

                    <div className="flex-1 min-w-0">
                      {/* A single-account provider has no repetition problem --
                          it keeps showing its name, subscription kind and
                          default model inline. A grouped account skips all
                          three (the group header above says them once) and
                          promotes its own identity to the primary line
                          instead, below. */}
                      {accountsInGroup === 1 && (
                        <>
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="text-sm font-medium text-foreground truncate">{providerName}</span>
                            <AccountKindLabel kind={p.accountKind} />
                          </div>
                          {/* The provider's default pick: what routing leads with
                              when nothing is specified (recommended row, else the
                              first agentic model). */}
                          {flagships[p.provider] && (
                            <div className="text-[11px] text-muted-foreground truncate mt-0.5" title="Default model: what routing picks from this provider when nothing is specified">
                              Default: <span className="font-mono">{flagships[p.provider]}</span>
                            </div>
                          )}
                        </>
                      )}
                      {/* No credential-type line: the kind badge beside the
                          name already says API, and where the key is kept is
                          the detail panel's business. */}
                      {p.migratable && (
                        <div className="text-[10px] text-[hsl(var(--status-warn))] mt-0.5">
                          Legacy env key
                        </div>
                      )}

                      {/* Signed-in account (OAuth subscriptions: Claude / ChatGPT).
                          Email + plan badge, with org / rate tier underneath.
                          Email is optional -- some tokens expose only the plan.
                          Standalone, this is the secondary line it always was.
                          Grouped, this line IS the row's identity -- it takes
                          the primary (text-sm) weight the provider name had
                          above, always renders (falling back to the provider
                          name when the account carries no name, email or
                          plan of its own, e.g. a bare API-key account in a
                          mixed group), and always carries its own kind badge,
                          because two accounts of one provider CAN differ (an
                          API key beside a sign-in) -- stating it once at the
                          group would be wrong as often as it was right. */}
                      {accountsInGroup === 1 ? (
                        (p.customName || p.account?.email || p.account?.planLabel) && (
                          <div className="mt-1 space-y-0.5">
                            <div className="flex items-center gap-1.5">
                              {p.customName && (
                                <span className="truncate text-[11px] font-medium text-foreground" title={p.customName}>
                                  {p.customName}
                                </span>
                              )}
                              {!p.customName && p.account?.email && (
                                <span
                                  className="truncate text-[11px] text-foreground"
                                  title={maskAccountIdentity(p.account.email)}
                                >
                                  {maskAccountIdentity(p.account.email)}
                                </span>
                              )}
                              {p.account?.planLabel && (
                                <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,hsl(var(--primary))_10%,hsl(var(--card)))] text-primary text-[10px] font-semibold px-1.5 py-0.5 leading-none">
                                  {p.account.planLabel}
                                </span>
                              )}
                            </div>
                          </div>
                        )
                      ) : (
                        <div className="flex items-center gap-1.5">
                          <span
                            className="truncate text-sm font-medium text-foreground"
                            title={p.customName || (p.account?.email ? maskAccountIdentity(p.account.email) : providerName)}
                          >
                            {p.customName || (p.account?.email ? maskAccountIdentity(p.account.email) : providerName)}
                          </span>
                          {kindVariesInGroup && <AccountKindLabel kind={p.accountKind} />}
                          {p.account?.planLabel && (
                            <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,hsl(var(--primary))_10%,hsl(var(--card)))] text-primary text-[10px] font-semibold px-1.5 py-0.5 leading-none">
                              {p.account.planLabel}
                            </span>
                          )}
                        </div>
                      )}
                      {/* A single account's offers sit under its own name. */}
                      {accountsInGroup === 1 && <ProviderOffersLine kinds={p.catalogueKinds} />}
                      {accountIssue && !cooldownSaysIt && (
                        /* THIS is the "ChatGPT is busy" line the operator could
                           not see: a 10px red string with no ground, tucked
                           under the account identity. The per-account cooldown
                           TAG in the action strip is a different element and
                           was already restyled; an overloaded account reports
                           through providers.health as an account ISSUE and
                           lands here instead. Same red-with-white label at the
                           same scale as the Off tag, so a state that stops the
                           account working is legible at a glance. */
                        <div
                          className={`mt-1 inline-flex h-6 max-w-full items-center gap-1 self-start rounded px-1.5 text-xs font-medium ${availabilityToneClasses(
                            "intent",
                          )}`}
                          title={`${accountIssue.title}. ${accountIssue.message}`}
                        >
                          <span className="truncate">{accountIssue.title}</span>
                        </div>
                      )}
                    </div>

                    </button>

                    {/* The row keeps only its STATUS chips visible -- Off,
                        Signed out, Cooling -- each stated once, in the
                        operator-intent weight it always had. Every action
                        that used to sit beside them as its own icon button
                        (migrate, turn back on, sign in again, turn off, test,
                        refresh, remove) now lives behind the single "..."
                        trigger's panel, so a grouped list of linked accounts
                        doesn't repeat 4-5 icon buttons per row. */}
                    <div className="flex items-center gap-1.5 shrink-0">
                      {/* A reserved width, empty or not: at most one of the three
                          chips below ever shows, and without a reserved slot
                          for "none of them" the week bar after it would sit
                          hard against the menu on a quiet row and further out
                          on a row with a chip -- the same drift the bar's own
                          fixed label column already fixes on the other side.
                          A floor, not a cap, and the chip never wraps: a fixed
                          7.5rem broke "Cooling 2h 44m" onto two lines that
                          spilled out of its 28px chip. This strip sits at the
                          row's right end, so a wider chip grows the slot to its
                          left and the bar and the menu stay where they are. */}
                      <span className="flex items-center whitespace-nowrap sm:min-w-[7.5rem] sm:shrink-0">
                      {/* Operator ruling: while the WHOLE provider is off, the
                          per-account Off tags come down -- the group states it
                          once, at the level the operator acted on, instead of
                          repeating it on every row. The account's own disable
                          is untouched underneath and its tag returns the moment
                          the provider comes back on. */}
                      {operatorDisabled && !providerSwitchedOff && (
                        <span
                          className={`flex h-7 items-center gap-1 px-1.5 sm:px-2 rounded text-xs font-medium ${availabilityToneClasses("intent")}`}
                          title={
                            (operatorDisabled.until === null
                              ? "You turned this account off. It stays off until you turn it back on."
                              : `You turned this account off until ${formatAvailabilityUntil(
                                  operatorDisabled.until,
                                )}. It comes back on by itself then.`) +
                            " Nothing routes to it meanwhile. Reconnecting the account also turns it back on." +
                            (operatorDisabled.note ? ` Note: ${operatorDisabled.note}` : "")
                          }
                        >
                          <Ban className="w-3.5 h-3.5 shrink-0" />
                          <span className="hidden sm:inline">
                            {operatorDisabled.until === null
                              ? "Off"
                              : `Off until ${formatAvailabilityUntil(operatorDisabled.until)}`}
                          </span>
                        </span>
                      )}
                      {/* Keep the signed-out state visible, but do not let a
                          cached usage snapshot veto the exact-account probe.
                          providers.probe is pinned to this profile and cannot
                          rotate to a healthy sibling, so Test is now an honest
                          way to re-check a credential after reconnect. */}
                      {!operatorDisabled && signedOutAccounts[p.id] && (
                        <span
                          className="flex h-7 items-center gap-1 px-1.5 sm:px-2 rounded text-xs font-medium text-destructive bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,hsl(var(--card)))]"
                          title="This account's sign-in has expired and can no longer refresh itself. Sign in again to use it."
                        >
                          <UserX className="w-3.5 h-3.5 shrink-0" />
                          <span className="hidden sm:inline">Signed out</span>
                        </span>
                      )}
                      {/* Solid red with white text, at the same scale as the
                          "Off until" tag -- OPERATOR RULING: the tinted amber
                          chip was too quiet to notice on a page you scan ("too
                          small ... should be a decent red label with white
                          writing"). Suppressed while the account is off or
                          signed out, same precedence as the Test/Clear-cooldown
                          choice below: one state wins the slot. */}
                      {!operatorDisabled && !signedOutAccounts[p.id] && cooldowns[p.id] && (
                        <span
                          className={`flex h-7 items-center gap-1 px-1.5 sm:px-2 rounded text-xs font-medium ${availabilityToneClasses(
                            "intent",
                          )}`}
                          title={`Rate-limited (${cooldowns[p.id].reason}); routing is skipping this account. Recovers ${formatLocalInstant(
                            cooldowns[p.id].until,
                          )}.`}
                        >
                          <Snowflake className="w-3.5 h-3.5 shrink-0" />
                          <span className="hidden sm:inline">
                            Cooling {formatCooldownRemaining(cooldowns[p.id].until, nowMs)}
                          </span>
                        </span>
                      )}
                      </span>

                      {/* The week window, short: no label, no reset line,
                          just the fill -- the full breakdown is one click
                          away in the detail modal. To the left of the "..."
                          trigger and the right of any status chip, so it
                          lands in the same spot on a grouped row or a
                          standalone one, "Claude Pro" or "Claude Max 20x"
                          alike. Only for providers that report one. */}
                      {weekWindow && (
                        <span
                          className="hidden h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-muted sm:block"
                          role="meter"
                          title={`Week: ${Math.round(weekWindow.usedPercent)}% used`}
                          aria-label={`Week usage: ${Math.round(weekWindow.usedPercent)}% used`}
                          aria-valuenow={Math.round(weekWindow.usedPercent)}
                          aria-valuemin={0}
                          aria-valuemax={100}
                        >
                          <span
                            className={`block h-full rounded-full ${usageBarColor(weekWindow.usedPercent)}`}
                            style={{ width: `${Math.max(0, Math.min(100, weekWindow.usedPercent))}%` }}
                          />
                        </span>
                      )}

                      <Popover
                        open={actionsMenuFor === p.id}
                        onOpenChange={(open) => {
                          setActionsMenuFor(open ? p.id : null);
                          if (!open) setDisableMenuFor(null);
                        }}
                      >
                        <PopoverTrigger asChild>
                          <button
                            className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground"
                            aria-label={`${providerName} account actions`}
                          >
                            <MoreVertical className="w-4 h-4" />
                          </button>
                        </PopoverTrigger>
                        <PopoverContent align="end" arrow className="w-60 max-w-[calc(100vw-2rem)] p-2">
                          {disableMenuFor === p.id ? (
                            /* Turn off: park this account without disconnecting
                               it. A drill-down step in the same panel, not a
                               nested popover -- Back returns to the action list. */
                            <div className="space-y-0.5">
                              <button
                                type="button"
                                onClick={() => setDisableMenuFor(null)}
                                className="-ml-1 mb-1 flex items-center gap-1 rounded px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                              >
                                <ChevronLeft className="h-3.5 w-3.5" />
                                Back
                              </button>
                              <p className="px-2.5 pb-1.5 pt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                                Stop using this account for a while. Your other accounts carry the
                                work, and it stays connected: nothing is signed out or deleted.
                              </p>
                              {DISABLE_DURATIONS.map((option) => (
                                <button
                                  key={option.label}
                                  onClick={() => {
                                    void handleDisableAccount(p, option.durationMs);
                                    setDisableMenuFor(null);
                                    setActionsMenuFor(null);
                                  }}
                                  className="flex w-full items-center rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-colors hover:bg-accent"
                                >
                                  {option.label}
                                </button>
                              ))}
                            </div>
                          ) : (
                            <div className="grid grid-cols-2 gap-0.5">
                              {/* MIGRATE: move a legacy env-var credential onto
                                  the secure store (auth-profiles + providers.db)
                                  -- hot, no restart. Only shown for migratable
                                  env rows. */}
                              {p.migratable && (
                                <ProviderAccountActionItem
                                  icon={Key}
                                  tone="primary"
                                  title={migrating === p.id ? "Migrating…" : "Migrate"}
                                  description={
                                    p.envSource === "process"
                                      ? "Comes from a container/system env var. Copies it into the secure store; the env var stays as a fallback."
                                      : "Lives in an env var (legacy). Moves it into the secure store so it's managed here."
                                  }
                                  onClick={() => {
                                    setMigrateAsk(p);
                                    setActionsMenuFor(null);
                                  }}
                                  disabled={migrating === p.id}
                                />
                              )}
                              {/* One click back on -- the ruled re-enable, and
                                  the operator asked for it BOLD: while an
                                  account is off, turning it back on is the one
                                  thing you came here to do. */}
                              {operatorDisabled && !providerSwitchedOff && (
                                <ProviderAccountActionItem
                                  icon={Power}
                                  tone="primary"
                                  title={disablingAccount === p.id ? "Turning back on…" : "Turn back on"}
                                  description={`Start routing to ${providerName} on this account again.`}
                                  onClick={() => {
                                    void handleReEnableAccount(p);
                                    setActionsMenuFor(null);
                                  }}
                                  disabled={disablingAccount === p.id}
                                />
                              )}
                              {/* One click to sign this account back in, the
                                  same weight as the Off tag's way back on. It
                                  opens the sign-in for THIS row, so the
                                  callback knows which account it is meant to
                                  reconnect. */}
                              {!operatorDisabled && signedOutAccounts[p.id] && (
                                <ProviderAccountActionItem
                                  icon={LogIn}
                                  tone="primary"
                                  title="Sign in again"
                                  description="This account's sign-in has expired; reconnect it to use it again."
                                  onClick={() => {
                                    openModal(setupIdForProvider(p), p.id);
                                    setActionsMenuFor(null);
                                  }}
                                />
                              )}
                              {/* Hidden while the account IS off (the tag above
                                  owns that state) and while the whole PROVIDER
                                  is off, because parking one account inside a
                                  switched-off provider changes nothing. */}
                              {!operatorDisabled && !providerSwitchedOff && p.source === "profile" && (
                                <ProviderAccountActionItem
                                  icon={PowerOff}
                                  title="Turn off"
                                  description="Park this account for a while without disconnecting it. Your other accounts carry the work."
                                  onClick={() => setDisableMenuFor(p.id)}
                                  disabled={disablingAccount === p.id}
                                />
                              )}
                              {/* Test STAYS available while an account is off
                                  (operator ruling): the probe is pinned to this
                                  exact profile and still works, so re-checking
                                  a credential is legitimate on a parked
                                  account. It and Clear cooldown share one slot
                                  -- one state wins, same precedence as the tag
                                  above. */}
                              {!operatorDisabled && !signedOutAccounts[p.id] && cooldowns[p.id] ? (
                                <ProviderAccountActionItem
                                  icon={Snowflake}
                                  title={clearingCooldown === p.id ? "Clearing…" : "Clear cooldown"}
                                  description={`Rate-limited (${cooldowns[p.id].reason}); recovers ${formatLocalInstant(
                                    cooldowns[p.id].until,
                                  )}.`}
                                  onClick={() => {
                                    void handleClearCooldown(p);
                                    setActionsMenuFor(null);
                                  }}
                                  disabled={clearingCooldown === p.id}
                                />
                              ) : (
                                <ProviderAccountActionItem
                                  icon={
                                    test.status === "ok"
                                      ? Check
                                      : test.status === "fail"
                                        ? X
                                        : test.status === "media"
                                          ? test.specialist === "judgement"
                                            ? Scale
                                            : ImageIcon
                                          : Zap
                                  }
                                  title={test.status === "testing" ? "Testing…" : "Test"}
                                  description={
                                    test.status === "media"
                                      ? test.specialist === "judgement"
                                        ? "Decision-model-only provider; checked when the key was connected."
                                        : "Media-only provider; verify by generating media instead."
                                      : test.status === "ok"
                                        ? "Last check passed. Run it again any time."
                                        : test.status === "fail"
                                          ? "Last check failed. Try again."
                                          : "Check the credential works right now."
                                  }
                                  onClick={() => {
                                    void handleTest(p);
                                    setActionsMenuFor(null);
                                  }}
                                  disabled={test.status === "testing"}
                                />
                              )}
                              {/* Refresh / Re-auth -- only for OAuth providers */}
                              {p.type === "oauth" && (
                                <ProviderAccountActionItem
                                  icon={RefreshCw}
                                  title={refreshing === p.id ? "Refreshing…" : "Refresh"}
                                  description="Re-authenticates if the refresh fails."
                                  onClick={() => {
                                    void handleRefresh(p);
                                    setActionsMenuFor(null);
                                  }}
                                  disabled={refreshing === p.id}
                                />
                              )}
                              {/* Remove (two-step): the first click sets the
                                  confirm state and keeps the panel open so the
                                  second click lands on the same row; it also
                                  auto-reverts after 3s. */}
                              <ProviderAccountActionItem
                                icon={Trash2}
                                tone="destructive"
                                title={
                                  removing === p.id
                                    ? "Removing…"
                                    : confirmRemove === p.id
                                      ? "Confirm remove"
                                      : "Remove"
                                }
                                description={
                                  confirmRemove === p.id
                                    ? "This disconnects the account for good."
                                    : "Disconnect this account. You can reconnect it later."
                                }
                                onClick={() => {
                                  const wasConfirming = confirmRemove === p.id;
                                  handleRemoveClick(p.id);
                                  if (wasConfirming) setActionsMenuFor(null);
                                }}
                                disabled={removing === p.id}
                              />
                            </div>
                          )}
                        </PopoverContent>
                      </Popover>
                    </div>
                  </div>

                  {/* Refresh message row -- animates into view. A failure
                      stays until dismissed, so its reason can be read. */}
                  {refreshMsg[p.id] && (
                    <div
                      role={refreshMsg[p.id].ok ? "status" : "alert"}
                      className="flex items-center gap-1.5 px-3 py-1.5 border-t border-border"
                    >
                      {refreshMsg[p.id].ok ? (
                        <Check className="w-3 h-3 text-green-500 shrink-0" />
                      ) : (
                        <X className="w-3 h-3 text-destructive shrink-0" />
                      )}
                      <span className={`min-w-0 flex-1 text-[11px] ${refreshMsg[p.id].ok ? "truncate text-green-600" : "text-destructive"}`}>
                        {refreshMsg[p.id].text}
                      </span>
                      {!refreshMsg[p.id].ok && (
                        <button
                          type="button"
                          onClick={() => dismissRefreshMsg(p.id)}
                          className="shrink-0 rounded px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          Dismiss
                        </button>
                      )}
                    </div>
                  )}

                  {/* The last sign-in attempt from this card that failed or
                      never finished, from the runtime's durable record: what
                      the operator would have read in the sign-in window if it
                      had still been open when the answer came. */}
                  {p.lastSignIn && dismissedSignIns[p.id] !== p.lastSignIn.at && (
                    <div role="status" className="flex items-center gap-1.5 px-3 py-1.5 border-t border-border">
                      <X className="w-3 h-3 text-destructive shrink-0" />
                      <span className="min-w-0 flex-1 text-[11px] text-destructive">
                        {describeLastSignIn(p.lastSignIn)}
                      </span>
                      <button
                        type="button"
                        onClick={() => { if (p.lastSignIn) dismissLastSignIn(p.id, p.lastSignIn.at); }}
                        className="shrink-0 rounded px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        Dismiss
                      </button>
                    </div>
                  )}

                  {/* Test result row -- animates into view */}
                  <div
                    className="grid transition-[grid-template-rows] duration-150 ease-out"
                    style={{ gridTemplateRows: test.status === "testing" || test.status === "ok" || test.status === "fail" || test.status === "media" ? "1fr" : "0fr" }}
                  >
                    <div className="overflow-hidden">
                      <div className="flex items-center gap-2 px-3 py-2 border-t border-border">
                        {test.status === "testing" && (
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-muted-foreground" />
                            <span className={`${TEST_RESULT_LINE_CLASSES} text-muted-foreground`}>
                              Testing connection...
                            </span>
                          </div>
                        )}
                        {test.status === "ok" && (
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <Check className="h-3 w-3 shrink-0 text-green-500" />
                            <span className={`${TEST_RESULT_LINE_CLASSES} text-green-600`}>
                              {test.model} &middot; {test.latencyMs}ms
                            </span>
                          </div>
                        )}
                        {test.status === "fail" && (() => {
                          /* This used to be three lines of small red: the
                             title (already said by the tag on the row above),
                             the message, and the raw provider error string.
                             Stacked, in one colour, at 10-11px, they read as a
                             wall rather than as one fact -- "a bit hard to
                             read, and it seems quite messy". Three separate
                             faults, so three separate fixes: say the title
                             once, put the human sentence in body text, and
                             fold the machine string away. */
                          const issue = test.issue;
                          const title = issue?.title ?? "Provider test failed";
                          const message = issue?.message ?? test.error ?? "";
                          /* Suppress the title only when the row above is
                             ACTUALLY carrying it -- same account, same words,
                             tag not itself suppressed. Anything less pinned
                             and a lone failure loses its name. */
                          const titleSaidAbove =
                            !!accountIssue && !cooldownSaysIt && accountIssue.title === title;
                          /* ...and only when a message survives to carry the
                             line. A failure that shows nothing is worse than
                             one that repeats itself. */
                          const lead = titleSaidAbove && message ? null : title;
                          const detail = issue?.detail;
                          const detailOpen = testDetailOpen[p.id] === true;
                          return (
                            <div className="flex min-w-0 flex-1 flex-col gap-1">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <X className="h-3 w-3 shrink-0 text-destructive" />
                                {/* Body text, muted, at the size the rest of
                                    the card uses. The cross has already said
                                    this failed; a second colour cannot say it
                                    louder, and small red text was the part
                                    that would not read. */}
                                <span
                                  className={`${TEST_RESULT_LINE_CLASSES} text-muted-foreground`}
                                  title={message ? `${title}. ${message}` : title}
                                >
                                  {lead && (
                                    <span className="font-medium text-foreground">
                                      {lead}
                                      {message ? " " : ""}
                                    </span>
                                  )}
                                  {message}
                                </span>
                                {detail && (
                                  /* An expander rather than a tooltip: a
                                     hover-only string does not exist on touch,
                                     and this is the text an operator copies
                                     into a support thread. Closed by default,
                                     so it costs nothing until asked for. */
                                  <button
                                    type="button"
                                    aria-expanded={detailOpen}
                                    onClick={() =>
                                      setTestDetailOpen((prev) => ({ ...prev, [p.id]: !detailOpen }))
                                    }
                                    className="shrink-0 rounded px-1 text-[11px] font-medium text-muted-foreground underline-offset-2 transition-colors hover:text-foreground hover:underline"
                                  >
                                    {detailOpen ? "Hide details" : "Details"}
                                  </button>
                                )}
                              </div>
                              {detail && detailOpen && (
                                <div className="ml-[1.125rem] break-words rounded bg-muted/60 px-1.5 py-1 font-mono text-[11px] leading-snug text-muted-foreground">
                                  {detail}
                                </div>
                              )}
                            </div>
                          );
                        })()}
                        {/* Media-only provider (e.g. fal): no chat probe runs, so
                            the API was NOT called. Report the honest "configured"
                            state and name the real check (verifyHint), rather than
                            implying the credential is verified. */}
                        {test.status === "media" && (
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            {test.specialist === "judgement" ? (
                              <Scale className="h-3 w-3 shrink-0 text-emerald-500" />
                            ) : (
                              <ImageIcon className="h-3 w-3 shrink-0 text-sky-500" />
                            )}
                            <span
                              className={`${TEST_RESULT_LINE_CLASSES} ${test.specialist === "judgement" ? "text-emerald-600" : "text-sky-600"}`}
                            >
                              {test.verifyHint ?? "Configured: generate media to verify"}
                            </span>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
              </div>
              </Fragment>
            );
          })}
        </div>
      )}

      {/* Embedded (the first-run and update gates) has no page header to carry
          the top-right "Add provider" action, so it keeps its own button here;
          the real Settings page gets it from the title row instead. */}
      {embedded && providers.length > 0 && (
        <button
          onClick={() => openModal()}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors whitespace-nowrap"
        >
          <Plus className="w-3.5 h-3.5 shrink-0" />
          Add provider
        </button>
      )}

      {/* Add/re-auth provider dialog. The Radix portal keeps this viewport-bound
          when ProvidersSection is embedded inside another dialog. */}
      <Dialog
        open={showModal}
        onOpenChange={(open) => {
          if (open || modalBusy) return;
          closeModal();
          // A sign-in that failed in the dialog is now on the card's record.
          void loadProviders();
        }}
      >
        <DialogContent
          className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
          onInteractOutside={(event) => {
            if (modalBusy) event.preventDefault();
          }}
          onEscapeKeyDown={(event) => {
            if (modalBusy) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (modalReturnFocusRef.current?.isConnected) modalReturnFocusRef.current.focus();
          }}
        >
          <DialogHeader className="shrink-0 border-b border-border px-6 pb-4 pt-5 pr-12">
            <DialogTitle className="text-base">
              {modalProviderId ? "Re-authenticate" : addingName ? `Add ${addingName}` : "Add a provider"}
            </DialogTitle>
            <DialogDescription className="sr-only">
              Choose and connect an AI provider.
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 overflow-y-auto p-6">
            <ProviderSetupScreen
              key={modalProviderId ?? "add"}
              recheck={loadProviders}
              embedded
              onSuccess={handleAddSuccess}
              onSelectedNameChange={setAddingName}
              initialProviderId={modalProviderId}
              initialProfileId={modalProfileId}
              notice={modalNotice}
              onBusyChange={setModalBusy}
            />
          </div>
        </DialogContent>
      </Dialog>

      {/* Migrate asks the data terms question before a key goes into use. */}
      {migrateAsk && (
        <MigrateConsentDialog
          key={migrateAsk.id}
          provider={migrateAsk.canonicalProvider ?? migrateAsk.provider}
          providerName={providerDisplayName(migrateAsk.canonicalProvider ?? migrateAsk.provider)}
          fromProcessEnv={migrateAsk.envSource === "process"}
          onCancel={() => setMigrateAsk(null)}
          onConfirm={() => {
            const target = migrateAsk;
            setMigrateAsk(null);
            handleMigrate(target);
          }}
        />
      )}

      {/* Full provider-detail modal -- opened by clicking a provider row. */}
      {detailProvider && (
        <ProviderDetailModal
          open={!!detailProvider}
          onOpenChange={(o) => { if (!o) setDetailProvider(null); }}
          providerId={detailProvider.provider}
          profileId={detailProvider.id}
          title={providerDisplayName(detailProvider.provider)}
          account={detailProvider.account ?? null}
          customName={detailProvider.customName}
          catalogueAccount={detailProvider.catalogueAccount}
          catalogueLinks={detailProvider.catalogueLinks}
          accountKind={detailProvider.accountKind}
          onPlan={detailProvider.source === "profile" ? detailProvider.accountPlan === true : undefined}
          onRename={
            detailProvider.source === "profile"
              ? (name) => handleRenameAccount(detailProvider.id, name)
              : undefined
          }
          credential={{
            authType: credTypeBadge(detailProvider),
            keyPreview: detailProvider.preview,
            source:
              detailProvider.source === "env"
                ? "Environment / config"
                : detailProvider.source === "profile"
                  ? "Saved profile"
                  : undefined,
          }}
        />
      )}
    </div>
  );
}
