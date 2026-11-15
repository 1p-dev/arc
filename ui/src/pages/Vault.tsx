import { useCallback, useState, type ReactNode } from "react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { Link, Navigate, useLocation, useSearchParams } from "react-router-dom";
import { FileKey2 } from "lucide-react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { PageBackButton } from "@/components/shell/PageBackButton";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { PendingBadge } from "@/components/settings/VaultAccessPanels";
import { VaultItemDetails } from "@/components/settings/VaultItemDetails";
import { VaultSection } from "@/components/settings/VaultSection";

/** The vault tab strip, drawn by the page so it sits in the sticky header. */
function VaultTabs({
  tabs,
  active,
  pendingCount,
  leading,
}: {
  tabs: ReadonlyArray<{ key: string; label: string; to: string }>;
  active: string;
  pendingCount: number;
  leading?: ReactNode;
}): ReactNode {
  return (
    <ResponsiveTabHeader leading={leading}>
      {tabs.map((tab) => (
        <ResponsiveTab key={tab.key} asChild active={active === tab.key}>
          <Link to={tab.to} aria-current={active === tab.key ? "page" : undefined}>
            <span className={tab.key === "overview" ? "max-w-[14rem] truncate" : undefined}>{tab.label}</span>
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
  items: "Your encrypted API keys, passwords, private keys and secure notes. Agents use them without ever seeing the values, and neither does this page.",
  requests: "Agents asking for access to an item, or for a capability. Approve or deny each one; a value is never revealed either way.",
  activity: "Who shared, blocked or used what, and when. Reads are recorded as well as changes; values never are.",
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
  // Reported by the item's view once it has read the item: its name labels the first tab.
  const [itemTitle, setItemTitle] = useState<{ id: string; title: string } | null>(null);
  const reportItemTitle = useCallback((id: string, title: string) => {
    setItemTitle((previous) => (previous?.id === id && previous.title === title ? previous : { id, title }));
  }, []);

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
        padding="px-[var(--page-gutter)] py-6 sm:py-8"
        fullBleedHeader
        stickyHeader={(
          <VaultTabs
            active={itemTab}
            pendingCount={pendingCount}
            leading={<PageBackButton to="/admin/vault/items" label="Back to Vault" className="mr-2" />}
            tabs={[
              { key: "overview", label: itemTitle?.id === itemId ? itemTitle.title : "Overview", to: base },
              { key: "requests", label: "Requests", to: `${base}/requests` },
              { key: "activity", label: "Activity", to: `${base}/activity` },
            ]}
          />
        )}
      >
        <VaultItemDetails
          key={itemId}
          itemId={itemId}
          tab={itemTab as "overview" | "requests" | "activity"}
          onPendingCount={setPendingCount}
          onTitle={reportItemTitle}
        />
      </PageShell>
    );
  }

  return (
    <PageShell
      padding="px-[var(--page-gutter)] py-6 sm:py-8"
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
    >
      <VaultSection
        tab={listTab}
        onPendingCount={setPendingCount}
        renderHeader={(actions) => (
          <PageHeader
            icon={FileKey2}
            title={VAULT_TAB_TITLES[listTab]}
            titleAction={(
              <AssistExplainButton
                prompt={VAULT_TAB_PROMPTS[listTab]}
                title="Help with the vault"
              />
            )}
            description={VAULT_TAB_DESCRIPTIONS[listTab]}
            actions={actions}
          />
        )}
      />
    </PageShell>
  );
}
