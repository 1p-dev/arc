import { Navigate, useLocation, useSearchParams } from "react-router-dom";
import PageShell from "@/components/PageShell";
import { VaultItemDetails } from "@/components/settings/VaultItemDetails";
import { VaultSection } from "@/components/settings/VaultSection";

const LIST_TABS = ["items", "requests", "activity"] as const;
const ITEM_TABS = ["requests", "activity"] as const;

/**
 * Path-driven vault pages: /manage/vault/<items|requests|activity> and
 * /manage/vault/<itemId>/<overview|requests|activity>. The bare paths redirect
 * to the canonical tab; a `?request=<id>` deep link redirects to the matching
 * requests tab (and is dropped as soon as the operator switches tabs).
 */
export default function Vault() {
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const requestId = searchParams.get("request");
  const rest = location.pathname.split("/").filter(Boolean).slice(2);

  if (rest.length === 0) {
    return (
      <Navigate
        to={
          requestId
            ? `/manage/vault/requests?request=${encodeURIComponent(requestId)}`
            : "/manage/vault/items"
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
          to={`/manage/vault/${encodeURIComponent(itemId)}/requests?request=${encodeURIComponent(requestId)}`}
          replace
        />
      );
    }
    return (
      <PageShell maxWidth="wide" padding="p-4 sm:p-6">
        <VaultItemDetails itemId={itemId} tab={itemTab as "overview" | "requests" | "activity"} />
      </PageShell>
    );
  }

  return (
    <PageShell maxWidth="wide" padding="p-4 sm:p-6">
      <VaultSection assistSurface="page" tab={listTab} />
    </PageShell>
  );
}
