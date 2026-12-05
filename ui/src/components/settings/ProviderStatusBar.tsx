import { useCallback, useEffect, useState } from "react";
import { Activity, ExternalLink } from "lucide-react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { subscribeProviderUsageRefresh } from "@/gateway/providerUsage";
import { ProviderLogo } from "@/components/ProviderLogo";
import { providerStatusUrl } from "@/components/ProviderDetailModal";
import { providerDisplayName } from "@/lib/provider-display";
import { parseProviderLinks } from "@/lib/provider-links";
import { parseConnectableProviders } from "@/lib/providerConnectCards";
import { configEntryRunsWithoutKey, keylessProviderIdsFromAvailable } from "@/lib/keyless-config-provider";

/**
 * A horizontal strip of "service status" boxes, one per provider currently in
 * use, shown above the model-routing / providers panels. Each box links to that
 * provider's official status page (new tab) so an operator can check upstream
 * health at a glance. The status page is the one the provider's catalogue file
 * links (its onboard.status row's `catalogueLinks`); a provider with none
 * (e.g. Ollama Cloud) gets no box.
 *
 * The provider set is derived the same way as ProvidersSection (onboard.status
 * plus config-only providers), and it refetches whenever a provider is added or
 * removed -- it subscribes to the same refresh signal that ProvidersSection
 * fires on add/remove, plus the runtime's config.changed broadcast.
 */
export function ProviderStatusBar() {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  // Each provider in use with its status page, from the catalogue links its
  // own onboard.status rows carry.
  const [providers, setProviders] = useState<Array<{ id: string; url: string }>>([]);

  const load = useCallback(async () => {
    if (gw.status !== "connected") return;
    const [statusRes, configRes, availableRes] = await Promise.all([
      gw.request("onboard.status", {}),
      gw.request("config.get", {}),
      gw.request("providers.available", {}).catch(() => ({ ok: false as const })),
    ]);
    const availableRows = availableRes.ok ? parseConnectableProviders(availableRes.payload) : [];
    const keylessIds = availableRows.length > 0 ? keylessProviderIdsFromAvailable(availableRows) : undefined;
    const ids = new Set<string>();
    const statusPages = new Map<string, string>();
    const displayNames = new Map<string, string>();
    if (statusRes.ok) {
      const list =
        (
          statusRes.payload as {
            providers?: {
              provider: string;
              source?: string;
              extensionStatus?: string;
              catalogueLinks?: unknown;
              providerDisplay?: { displayName?: string };
            }[];
          }
        ).providers ?? [];
      for (const p of list) {
        // An environment key row is listed for import only, and an uninstalled
        // extension's preserved account is not actively serving.
        if (!p.provider || p.source === "env" || p.extensionStatus === "extension_not_installed") continue;
        ids.add(p.provider);
        if (p.providerDisplay?.displayName) displayNames.set(p.provider, p.providerDisplay.displayName);
        const url = providerStatusUrl(p.provider, parseProviderLinks(p.catalogueLinks));
        if (url) statusPages.set(p.provider, url);
      }
    }
    if (configRes.ok) {
      const cfg = (configRes.payload as { config?: { models?: { providers?: Record<string, unknown> } } }).config;
      const customProviders = cfg?.models?.providers ?? {};
      for (const [id, entry] of Object.entries(customProviders)) {
        if (ids.has(id) || !configEntryRunsWithoutKey(id, entry, keylessIds)) continue;
        ids.add(id);
      }
    }
    // Only providers with a published status page get a box -- a provider with
    // no status link (e.g. Ollama Cloud) is omitted, not shown as a dead box.
    setProviders(
      [...ids]
        .flatMap((id) => {
          const url = statusPages.get(id);
          return url ? [{ id, url }] : [];
        })
        .sort((a, b) =>
          (displayNames.get(a.id) ?? providerDisplayName(a.id)).localeCompare(
            displayNames.get(b.id) ?? providerDisplayName(b.id),
          ),
        ),
    );
  }, [gw]);

  useEffect(() => {
    if (status === "connected") void load();
  }, [status, load]);

  // Refetch the instant the shared provider state reports a credential change,
  // and on any hot config change that can alter the configured provider set.
  useEffect(() => subscribeProviderUsageRefresh(() => void load()), [load]);
  useEffect(() => gw.on("config.changed", () => void load()), [gw, load]);

  if (providers.length === 0) return null;

  return (
    <div>
      <div className="flex items-center gap-1.5 mb-2 text-[10px] uppercase tracking-wider text-muted-foreground/60 font-semibold">
        <Activity className="h-3 w-3" />
        Provider status
      </div>
      <div className="flex flex-wrap gap-2">
        {providers.map(({ id, url }) => {
          const name = providerDisplayName(id);
          return (
            <a
              key={id}
              href={url}
              target="_blank"
              rel="noreferrer noopener"
              title={`${name} service status`}
              className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 transition-colors hover:bg-accent"
            >
              <ProviderLogo providerId={id} name={name} className="h-5 w-5 shrink-0" />
              <span className="text-xs font-medium text-foreground truncate">{name}</span>
              <ExternalLink className="h-3 w-3 shrink-0 text-muted-foreground/50" />
            </a>
          );
        })}
      </div>
    </div>
  );
}
