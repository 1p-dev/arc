import { useState, type ReactNode } from "react";
import { Check, Activity, ExternalLink, Loader2, Pencil, X } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { ProviderAccountNotesBox } from "@/components/ProviderAccountNotes";
import { ProviderLogo } from "@/components/ProviderLogo";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import type { AccountKind } from "@/lib/accountKind";
import { useProviderUsage, type ProviderAccount } from "@/gateway/jobsApi";
import { formatProviderUsageBalance } from "@/gateway/providerUsage";
import { ExtraUsageRow } from "@/components/ExtraUsageRow";
import { UsageBar } from "@/components/UsageBar";
import { Input } from "@/components/ui/input";
import type { ProviderAccountNotes } from "@/lib/providerConnectCards";
import { getCachedProviderAccounts } from "@/gateway/providerAccounts";
import { PROVIDER_PANEL_LINKS, safeExternalUrl, type ProviderPageLinks } from "@/lib/provider-links";

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function fmtDate(iso?: string): string | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return undefined;
  return new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

function fmtDateTime(ms?: number): string | undefined {
  if (!ms || Number.isNaN(ms)) return undefined;
  return new Date(ms).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Humanise a snake_case / camelCase code, e.g. "stripe_subscription" ->
 *  "Stripe Subscription", "computeResidency" -> "Compute Residency". */
function prettify(s?: string): string | undefined {
  if (!s) return undefined;
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

const isClaude = (p: string) => /claude|anthropic/i.test(p);
const isChatGPT = (p: string) => /codex|chatgpt|openai|gpt/i.test(p);

/**
 * A provider's official status page, from its model catalogue file (the
 * `status` link). The caller passes the links it already holds (an
 * `onboard.status` row's `catalogueLinks`); without them it reads the shared
 * provider-accounts cache, which holds every connected provider's links, so the
 * header, the status bar and the usage menu ask the same one source. Undefined
 * when the provider publishes none (Ollama Cloud, Z.AI): the link is hidden
 * rather than pointing at a guess.
 */
export function providerStatusUrl(providerId: string, links?: ProviderPageLinks): string | undefined {
  const known = links ?? getCachedProviderAccounts()?.catalogueLinks?.[providerId.trim().toLowerCase()];
  return safeExternalUrl(known?.status);
}

// ---------------------------------------------------------------------------
// Section model -- curated, per-provider, plus a catch-all for anything left
// ---------------------------------------------------------------------------

type Row = { label: string; value: ReactNode; mono?: boolean };
type Section = { title: string; rows: Row[] };

function buildSections(account: ProviderAccount): Section[] {
  const d = account.details ?? {};
  const consumed = new Set<string>();
  const str = (k: string): string | undefined => {
    consumed.add(k);
    const v = d[k];
    return typeof v === "string" && v ? v : undefined;
  };
  const bool = (k: string): boolean | undefined => {
    consumed.add(k);
    const v = d[k];
    return typeof v === "boolean" ? v : undefined;
  };
  const drop = (...keys: string[]) => keys.forEach((k) => consumed.add(k));

  const text = (label: string, value: string | undefined, mono = false): Row | null =>
    value ? { label, value, mono } : null;
  const yesNo = (label: string, value: boolean | undefined): Row | null =>
    value == null ? null : { label, value: value ? "Yes" : "No" };

  const signIn =
    account.profileSource === "oauth"
      ? "OAuth"
      : account.profileSource === "api_key"
        ? "API key"
        : account.profileSource;

  const sections: Section[] = [];
  const make = (title: string, rows: (Row | null)[]) => {
    const filtered = rows.filter((r): r is Row => r != null && r.value != null && r.value !== "");
    if (filtered.length) sections.push({ title, rows: filtered });
  };

  if (isClaude(account.provider)) {
    // Redundant with the plan / usually empty -- keep them out of "Other".
    drop("hasClaudePro", "hasClaudeMax", "seatTier");
    make("Account", [
      text("Email", account.email),
      text("Name", account.name ?? str("displayName")),
      text("Plan", account.planLabel),
      text("Status", prettify(str("subscriptionStatus"))),
      text("Member since", fmtDate(str("createdAt"))),
      text("Sign-in", signIn),
    ]);
    make("Organisation", [
      text("Organisation", account.orgName),
      text("Type", prettify(str("organizationType"))),
      text("Organisation ID", str("organizationUuid"), true),
    ]);
    make("Usage & billing", [
      text("Rate tier", account.rateTier ?? str("rateLimitTier"), true),
      yesNo("Extra usage", bool("hasExtraUsageEnabled")),
      text("Billing", prettify(str("billingType"))),
      text("Application", str("application")),
    ]);
    make("Identifiers", [text("Account ID", account.accountId, true)]);
  } else if (isChatGPT(account.provider)) {
    drop("accountUserId");
    const verified = bool("emailVerified");
    make("Account", [
      account.email
        ? {
            label: "Email",
            value: (
              <span className="inline-flex items-center gap-1">
                {account.email}
                {verified && (
                  <Check className="w-3 h-3 shrink-0 text-[hsl(var(--status-done))]" aria-label="verified" />
                )}
              </span>
            ),
          }
        : null,
      text("Plan", account.planLabel),
      text("Plan type", prettify(str("planType"))),
      yesNo("Email verified", verified),
      text("Sign-in", signIn),
    ]);
    make("Identifiers", [
      text("Account ID", account.accountId ?? str("accountId"), true),
      text("User ID", str("userId"), true),
    ]);
    make("Region", [text("Compute residency", prettify(str("computeResidency")))]);
  } else {
    make("Account", [
      text("Email", account.email),
      text("Plan", account.planLabel),
      text("Sign-in", signIn),
      text("Account ID", account.accountId, true),
    ]);
  }

  // Anything in details we didn't explicitly place -- surfaced verbatim so the
  // modal reflects everything the runtime returned, not just the curated keys.
  const otherRows: Row[] = [];
  for (const [k, v] of Object.entries(d)) {
    if (consumed.has(k) || v == null || v === "") continue;
    const value =
      typeof v === "boolean" ? (v ? "Yes" : "No") : typeof v === "object" ? JSON.stringify(v) : String(v);
    otherRows.push({ label: prettify(k) ?? k, value, mono: typeof v !== "boolean" && /id$|uuid|user/i.test(k) });
  }
  if (otherRows.length) sections.push({ title: "Other", rows: otherRows });

  return sections;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/** Short plan tier for the header badge: an explicit override, else the
 *  runtime's planLabel with the leading provider word stripped
 *  ("Claude Pro" -> "Pro", "ChatGPT Max 20x" -> "Max 20x"). */
function planBadge(account?: ProviderAccount | null, override?: string): string | undefined {
  if (override) return override;
  if (!account?.planLabel) return undefined;
  return account.planLabel.replace(/^(claude|chatgpt)\s+/i, "").trim() || account.planLabel;
}

/** Sections for a provider with no OAuth account (API key / env / config). */
function buildCredentialSections(credential?: {
  authType?: string;
  keyPreview?: string;
  source?: string;
}): Section[] {
  if (!credential) return [];
  const rows: Row[] = [];
  if (credential.authType) rows.push({ label: "Auth type", value: credential.authType });
  if (credential.keyPreview) rows.push({ label: "Key", value: credential.keyPreview, mono: true });
  if (credential.source) rows.push({ label: "Source", value: credential.source });
  return rows.length ? [{ title: "Credential", rows }] : [];
}

/**
 * Full detail for a single provider, rendered as tidy labelled sections
 * tailored to that provider's shape. OAuth subscription providers (Claude /
 * ChatGPT) get the rich account view; key/env/config providers get a credential
 * summary. A trailing "Other" section catches any account detail field not
 * explicitly curated, so nothing the runtime sent is silently dropped.
 *
 * The header (logo, title, plan badge) is pinned while the body scrolls.
 */
/**
 * Live usage for ONE account, from the snapshot the runtime already publishes
 * per profile -- no separate derivation.
 *
 * Deliberately its own component rather than a block inside the modal: the
 * hook then runs only when a caller actually passes a profileId, so surfaces
 * that open this modal without one (and the tests that render it directly)
 * neither subscribe to usage polling nor need a runtime in scope.
 *
 * Absent data renders NOTHING. A provider that reports no quota and no
 * balance gets no section at all, because an empty meter reads as "zero used"
 * -- which is a claim, and one we would have no basis for.
 */
function AccountUsageSection({ profileId }: { profileId: string }) {
  const { data } = useProviderUsage();
  const snapshot = data?.providers?.find((p) => p.profileId === profileId);
  const windows = snapshot?.windows ?? [];
  const balance = snapshot?.balance;
  if (!snapshot || (windows.length === 0 && !balance)) return null;

  return (
    <div>
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground/60 font-semibold mb-1.5">
        Usage
      </div>
      <div className="space-y-2.5 rounded-lg border border-border px-3 py-2.5">
        {windows.map((w, i) => (
          <UsageBar key={`${w.label}-${i}`} label={w.label} percent={w.usedPercent} resetAt={w.resetAt} />
        ))}
        <ExtraUsageRow snapshot={snapshot} />
        {balance && (
          <div
            className={`flex items-center justify-between gap-3 ${
              windows.length > 0 ? "border-t border-border pt-2.5" : ""
            }`}
          >
            <span className="text-xs font-medium text-foreground">{balance.label}</span>
            <span className="text-xs font-semibold tabular-nums text-foreground">
              {formatProviderUsageBalance(balance)}
            </span>
          </div>
        )}
        {/* Retained figures from the last good read. Saying so beats showing
            them as current, and beats hiding them: they are still the best
            answer available to "how much have I used". */}
        {snapshot.stale && (
          <p className="text-[10px] text-muted-foreground/60">
            Last known figures — the most recent refresh didn't get through.
          </p>
        )}
      </div>
    </div>
  );
}

export function ProviderDetailModal({
  open,
  onOpenChange,
  providerId,
  profileId,
  title,
  account,
  planTier,
  credential,
  customName,
  onRename,
  catalogueAccount,
  catalogueLinks,
  onPlan,
  accountKind,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Runtime provider id, used for the brand logo (e.g. "anthropic"). */
  providerId: string;
  /** Auth-profile id (`provider:label`). Optional: pass it to show this
   *  account's live usage. Without it the modal behaves exactly as before,
   *  which is what keeps callers that have no account context unaffected. */
  profileId?: string;
  /** Branded title, e.g. "Claude" or "Google Gemini". */
  title: string;
  /** OAuth account, when the provider has one. */
  account?: ProviderAccount | null;
  /** Plan tier badge override; else derived from the account's planLabel. */
  planTier?: string;
  /** Credential summary for key/env/config providers (no OAuth account). */
  credential?: { authType?: string; keyPreview?: string; source?: string };
  /** Operator-defined name for this exact provider connection. */
  customName?: string;
  /** Present on the Settings surface, where account names can be edited. */
  onRename?: (name: string) => Promise<void>;
  /** The catalogue's terms and billing notes for this provider. */
  catalogueAccount?: ProviderAccountNotes;
  /** The catalogue's links to this provider's own pages; without them the
   *  panel reads the shared provider-accounts cache for the status page. */
  catalogueLinks?: ProviderPageLinks;
  /** Whether the operator marked this account as on a plan; left out where the
   *  account is not a saved connection. */
  onPlan?: boolean;
  /** This account's kind ("API", "Subscription" or "Included"), shown beside the title. */
  accountKind?: AccountKind;
}) {
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [savingName, setSavingName] = useState(false);
  const sections = account ? buildSections(account) : buildCredentialSections(credential);
  const badge = planBadge(account, planTier);
  const synced = account ? fmtDateTime(account.fetchedAt) : undefined;
  const statusUrl = providerStatusUrl(providerId, catalogueLinks);
  const pageLinks = PROVIDER_PANEL_LINKS.flatMap(({ key, label }) => {
    const href = safeExternalUrl(catalogueLinks?.[key]);
    return href ? [{ key, label, href }] : [];
  });
  const statusHost = statusUrl ? statusUrl.replace(/^https?:\/\//, "").replace(/\/$/, "") : undefined;
  const resolvedCustomName = customName ?? account?.customName;
  const subtitle =
    account?.email ??
    resolvedCustomName ??
    badge ??
    credential?.keyPreview ??
    credential?.authType ??
    "Provider details";

  const startRenaming = () => {
    setNameDraft(resolvedCustomName ?? "");
    setEditingName(true);
  };

  const saveName = async () => {
    if (!onRename || savingName) return;
    setSavingName(true);
    try {
      await onRename(nameDraft.trim());
      setEditingName(false);
    } catch {
      // The owning surface reports the runtime error and keeps the editor open.
    } finally {
      setSavingName(false);
    }
  };

  if (onRename) {
    const connectionNameRow: Row = {
      label: "Connection name",
      value: editingName ? (
        <form
          className="flex items-center justify-end gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            void saveName();
          }}
        >
          <Input
            value={nameDraft}
            onChange={(event) => setNameDraft(event.target.value)}
            maxLength={64}
            autoFocus
            placeholder="Add a name"
            aria-label="Provider connection name"
            className="h-7 w-36 px-2 text-xs sm:w-44"
          />
          <button
            type="submit"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-primary transition-colors hover:bg-primary/10 disabled:opacity-50"
            disabled={savingName}
            aria-label="Save connection name"
            title="Save"
          >
            {savingName ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Check className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            type="button"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            onClick={() => setEditingName(false)}
            disabled={savingName}
            aria-label="Cancel renaming"
            title="Cancel"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={startRenaming}
          className="group inline-flex items-center justify-end gap-1.5 rounded px-1 py-0.5 text-right transition-colors hover:bg-accent"
          aria-label="Rename provider connection"
          title="Rename provider connection"
        >
          <span className={resolvedCustomName ? "text-foreground" : "text-muted-foreground/70"}>
            {resolvedCustomName ?? "Add name"}
          </span>
          <Pencil className="h-3 w-3 shrink-0 text-muted-foreground/60 transition-colors group-hover:text-foreground" />
        </button>
      ),
    };
    const accountSection = sections.find((section) => section.title === "Account");
    if (accountSection) {
      accountSection.rows.unshift(connectionNameRow);
    } else {
      sections.unshift({ title: "Account", rows: [connectionNameRow] });
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] max-w-[30.8rem] flex-col gap-0 overflow-hidden p-0">
        {/* Pinned header */}
        <DialogHeader className="shrink-0 space-y-0 border-b border-border px-6 py-4 text-left">
          <div className="flex items-center gap-3 pr-8">
            <ProviderLogo providerId={providerId} name={title} className="h-10 w-10" />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <DialogTitle className="truncate text-base">{title}</DialogTitle>
                <AccountKindLabel kind={accountKind} />
              </div>
              <DialogDescription className="truncate">{subtitle}</DialogDescription>
            </div>
            {badge && (
              <span className="ml-auto shrink-0 rounded-full bg-primary/10 text-primary text-[11px] font-semibold px-2 py-0.5 leading-none">
                {badge}
              </span>
            )}
          </div>
        </DialogHeader>

        {/* Scrollable body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
          {/* First in the body: it is what the operator opened this for. */}
          {profileId && <AccountUsageSection profileId={profileId} />}
          <ProviderAccountNotesBox notes={catalogueAccount} onPlan={onPlan} />
          {sections.length === 0 ? (
            <p className="text-xs text-muted-foreground">No additional details available.</p>
          ) : (
            sections.map((section) => (
              <div key={section.title}>
                <div className="text-[10px] uppercase tracking-wider text-muted-foreground/60 font-semibold mb-1.5">
                  {section.title}
                </div>
                <div className="rounded-lg border border-border divide-y divide-border/60">
                  {section.rows.map((r) => (
                    <div key={r.label} className="flex items-start justify-between gap-4 px-3 py-1.5">
                      <span className="text-xs text-muted-foreground shrink-0">{r.label}</span>
                      <div
                        className={`text-xs text-foreground text-right min-w-0 ${
                          r.mono ? "font-mono break-all" : "break-words"
                        }`}
                      >
                        {r.value}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))
          )}
          {statusUrl && (
            <a
              href={statusUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-xs transition-colors hover:bg-accent"
            >
              <span className="flex items-center gap-1.5 text-muted-foreground">
                <Activity className="h-3.5 w-3.5 shrink-0" />
                Service status
              </span>
              <span className="flex min-w-0 items-center gap-1 text-muted-foreground/70">
                <span className="truncate">{statusHost}</span>
                <ExternalLink className="h-3 w-3 shrink-0" />
              </span>
            </a>
          )}
          {pageLinks.length > 0 && (
            <div data-provider-links>
              <div className="text-[10px] uppercase tracking-wider text-muted-foreground/60 font-semibold mb-1.5">
                Links
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1.5 rounded-lg border border-border px-3 py-2">
                {pageLinks.map((link) => (
                  <a
                    key={link.key}
                    href={link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                  >
                    {link.label}
                    <ExternalLink className="h-3 w-3 shrink-0" />
                  </a>
                ))}
              </div>
            </div>
          )}
          {synced && <p className="text-[10px] text-muted-foreground/60">Last synced {synced}</p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}
