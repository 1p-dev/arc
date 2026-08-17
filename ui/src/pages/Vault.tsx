import { useState, type ReactNode } from "react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { Link, Navigate, useLocation, useSearchParams } from "react-router-dom";
import { FileKey2 } from "lucide-react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { PendingBadge } from "@/components/settings/VaultAccessPanels";
import { VaultItemDetails } from "@/components/settings/VaultItemDetails";
import { VaultSection } from "@/components/settings/VaultSection";

/** The vault tab strip, drawn by the page so it sits in the sticky header. */
function VaultTabs({
  tabs,
  active,
  pendingCount,
}: {
  tabs: ReadonlyArray<{ key: string; label: string; to: string }>;
  active: string;
  pendingCount: number;
}): ReactNode {
  return (
    <ResponsiveTabHeader>
      {tabs.map((tab) => (
        <ResponsiveTab key={tab.key} asChild active={active === tab.key}>
          <Link to={tab.to} aria-current={active === tab.key ? "page" : undefined}>
            {tab.label}
            {tab.key === "requests" ? <PendingBadge count={pendingCount} /> : null}
          </Link>
        </ResponsiveTab>
      ))}
    </ResponsiveTabHeader>
  );
}

const LIST_TABS = ["items", "requests", "activity"] as const;

const VAULT_TAB_PROMPTS: Record<(typeof LIST_TABS)[number], string> = {
  items: "Explain the Vault: what belongs in it, who and what can read a secret, and how an agent uses one without ever seeing it.",
  requests: "Explain access requests: what an agent is asking for when one appears here, what approving it lets it do, and what refusing it costs.",
  activity: "Explain the vault activity log: what gets recorded, whether reads show up as well as changes, and what I should look for if I am worried.",
};

const VAULT_TAB_TITLES: Record<(typeof LIST_TABS)[number], string> = {
  items: "Vault",
  requests: "Access requests",
  activity: "Activity",
};

const VAULT_TAB_DESCRIPTIONS: Record<(typeof LIST_TABS)[number], string> = {
  items: "Encrypted API keys, private keys, passwords, bundles and secure notes. Stored values are never displayed.",
  requests: "Agents asking to use something in the vault. Approve or refuse each one; a secret is never revealed to them either way.",
  activity: "Who and what has reached into the vault, and when. Reads are recorded as well as changes.",
};
const ITEM_TABS = ["requests", "activity"] as const;

/**
 * Path-driven vault pages: /admin/vault/<items|requests|activity> and
 * /admin/vault/<itemId>/<overview|requests|activity>. The bare paths redirect
 * to the canonical tab; a `?request=<id>` deep link redirects to the matching
 * requests tab (and is dropped as soon as the operator switches tabs).
 */
export default function Vault() {
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const requestId = searchParams.get("request");
  const rest = location.pathname.split("/").filter(Boolean).slice(2);
  // Reported up by whichever vault view is mounted, so the page's Requests tab
  // can carry the pending badge that used to live inside the section.
  const [pendingCount, setPendingCount] = useState(0);

  if (rest.length === 0) {
    return (
      <Navigate
        to={
          requestId
            ? `/admin/vault/requests?request=${encodeURIComponent(requestId)}`
            : "/admin/vault/items"
        }
        replace
      />
    );
  }

  const [first, second] = rest;
  const listTab = (LIST_TABS as readonly string[]).includes(first)
    ? (first as (typeof LIST_TABS)[number])
    : undefined;

  if (!listTab) {
    const itemId = first;
    const itemTab = (ITEM_TABS as readonly string[]).includes(second) ? second : "overview";
    if (itemTab === "overview" && requestId) {
      return (
        <Navigate
          to={`/admin/vault/${encodeURIComponent(itemId)}/requests?request=${encodeURIComponent(requestId)}`}
          replace
        />
      );
    }
    const base = `/admin/vault/${encodeURIComponent(itemId)}`;
    return (
      <PageShell
        padding="px-[var(--page-gutter)] py-4 sm:py-6"
        fullBleedHeader
        stickyHeader={(
          <VaultTabs
            active={itemTab}
            pendingCount={pendingCount}
            tabs={[
              { key: "overview", label: "Overview", to: base },
              { key: "requests", label: "Requests", to: `${base}/requests` },
              { key: "activity", label: "Activity", to: `${base}/activity` },
            ]}
          />
        )}
      >
        <VaultItemDetails
          itemId={itemId}
          tab={itemTab as "overview" | "requests" | "activity"}
          onPendingCount={setPendingCount}
        />
      </PageShell>
    );
  }

  return (
    <PageShell
      padding="px-[var(--page-gutter)] py-4 sm:py-6"
      fullBleedHeader
      stickyHeader={(
        <VaultTabs
          active={listTab}
          pendingCount={pendingCount}
          tabs={[
            { key: "items", label: "Items", to: "/admin/vault" },
            { key: "requests", label: "Requests", to: "/admin/vault/requests" },
            { key: "activity", label: "Activity", to: "/admin/vault/activity" },
          ]}
        />
      )}
      pageHeader={(
        <PageHeader
          icon={FileKey2}
          title={VAULT_TAB_TITLES[listTab]}
          titleAction={(
            <AssistExplainButton
              prompt={VAULT_TAB_PROMPTS[listTab]}
              title="Ask Easy Support about the vault"
            />
          )}
          description={VAULT_TAB_DESCRIPTIONS[listTab]}
        />
      )}
    >
      <VaultSection tab={listTab} onPendingCount={setPendingCount} />
    </PageShell>
  );
}
