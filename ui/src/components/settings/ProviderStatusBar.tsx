import { useCallback, useEffect, useState } from "react";
import { Activity, ChevronDown, ExternalLink } from "lucide-react";
import { ProviderLogo } from "@/components/ProviderLogo";
import { providerStatusUrl } from "@/components/ProviderDetailModal";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { subscribeProviderUsageRefresh } from "@/gateway/providerUsage";
import {
  configEntryRunsWithoutKey,
  keylessProviderIdsFromAvailable,
} from "@/lib/keyless-config-provider";
import { providerDisplayName } from "@/lib/provider-display";
import { parseProviderLinks } from "@/lib/provider-links";
import { parseConnectableProviders } from "@/lib/providerConnectCards";
import { cn } from "@/lib/utils";

/**
 * Quiet "Provider status" link for Admin > Accounts & Pools.
 *
 * Replaces the horizontal strip of tab-like status boxes with one quiet inline
 * trigger opening an anchored popover (sheet on a phone) that lists official
 * status page links only. Arc does not poll or check upstream status pages.
 */
export function ProviderStatusBar() {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [open, setOpen] = useState(false);
  const [providers, setProviders] = useState<Array<{ id: string; name: string; url: string }>>([]);

  const load = useCallback(async () => {
    if (gw.status !== "connected") return;
    const [statusRes, configRes, availableRes] = await Promise.all([
      gw.request("onboard.status", {}),
      gw.request("config.get", {}),
      gw.request("providers.available", {}).catch(() => ({ ok: false as const })),
    ]);
    const availableRows = availableRes.ok ? parseConnectableProviders(availableRes.payload) : [];
    const keylessIds =
      availableRows.length > 0 ? keylessProviderIdsFromAvailable(availableRows) : undefined;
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
        if (!p.provider || p.source === "env" || p.extensionStatus === "extension_not_installed")
          continue;
        ids.add(p.provider);
        if (p.providerDisplay?.displayName)
          displayNames.set(p.provider, p.providerDisplay.displayName);
        const url = providerStatusUrl(p.provider, parseProviderLinks(p.catalogueLinks));
        if (url) statusPages.set(p.provider, url);
      }
    }
    if (configRes.ok) {
      const cfg = (
        configRes.payload as { config?: { models?: { providers?: Record<string, unknown> } } }
      ).config;
      const customProviders = cfg?.models?.providers ?? {};
      for (const [id, entry] of Object.entries(customProviders)) {
        if (ids.has(id) || !configEntryRunsWithoutKey(id, entry, keylessIds)) continue;
        ids.add(id);
      }
    }
    // Only providers with a published status page are listed — a provider with
    // no status link (e.g. Ollama Cloud) is omitted, never shown as a dead link.
    setProviders(
      [...ids]
        .flatMap((id) => {
          const url = statusPages.get(id);
          return url ? [{ id, name: displayNames.get(id) ?? providerDisplayName(id), url }] : [];
        })
        .sort((a, b) => a.name.localeCompare(b.name)),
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
    <div data-provider-status-bar>
      <ResponsivePopover
        open={open}
        onOpenChange={setOpen}
        title="Provider status"
        description="Official status pages for your connected providers."
        popover={{
          align: "start",
          "data-provider-status-popover": "",
          className:
            "flex w-64 flex-col p-1.5 max-h-[min(26rem,var(--radix-popover-content-available-height,calc(100dvh-24px)))]",
        }}
        sheetClassName="px-2 pb-4"
        trigger={
          <button
            type="button"
            aria-expanded={open}
            data-provider-status-link
            className="inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
          >
            <Activity className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Provider status</span>
            <ChevronDown
              className={cn(
                "h-3 w-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                open && "rotate-180",
              )}
              aria-hidden="true"
            />
          </button>
        }
      >
        {(surface) => (
          <>
            {surface === "popover" ? (
              <div className="shrink-0 px-2 py-1.5">
                <p className="text-xs font-semibold text-foreground">Provider status</p>
                <p className="text-xs text-muted-foreground">
                  Official status pages for your connected providers.
                </p>
              </div>
            ) : (
              <p className="shrink-0 px-2 pb-2 text-xs text-muted-foreground">
                Official status pages for your connected providers.
              </p>
            )}
            <div className="min-h-0 flex-1 divide-y divide-border/60 overflow-y-auto overscroll-contain">
              {providers.map(({ id, name, url }) => (
                <a
                  key={id}
                  href={url}
                  target="_blank"
                  rel="noreferrer noopener"
                  title={`${name} status page`}
                  data-provider-status-entry={id}
                  className="flex items-center justify-between gap-2.5 rounded-lg px-2 py-1.5 text-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <ProviderLogo providerId={id} name={name} className="h-5 w-5 shrink-0" />
                    <span className="truncate text-sm font-medium text-foreground">{name}</span>
                  </div>
                  <ExternalLink
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </a>
              ))}
            </div>
          </>
        )}
      </ResponsivePopover>
    </div>
  );
}
