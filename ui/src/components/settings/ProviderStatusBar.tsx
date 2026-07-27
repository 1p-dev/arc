import { useCallback, useEffect, useState } from "react";
import { Activity, ExternalLink } from "lucide-react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { subscribeProviderUsageRefresh } from "@/gateway/providerUsage";
import { ProviderLogo } from "@/components/ProviderLogo";
import { providerStatusUrl } from "@/components/ProviderDetailModal";
import { providerDisplayName } from "@/components/settings/ProvidersSection";

// inject-curated-models writes KEYLESS anthropic/openai/openai-codex provider
// entries on every boot so the curated default models stay dispatchable. They
// are not operator-managed providers, so the providers list (and this bar) skip
// the keyless curated ids -- mirrors ProvidersSection.loadProviders.
const CURATED_KEYLESS_IDS = new Set(["anthropic", "openai", "openai-codex"]);

/**
 * A horizontal strip of "service status" boxes, one per provider currently in
 * use, shown above the model-routing / providers panels. Each box links to that
 * provider's official status page (new tab) so an operator can check upstream
 * health at a glance. Providers with no published status page (e.g. Ollama
 * Cloud) still get a box, just without the outbound link.
 *
 * The provider set is derived the same way as ProvidersSection (onboard.status
 * plus config-only providers), and it refetches whenever a provider is added or
 * removed -- it subscribes to the same refresh signal that ProvidersSection
 * fires on add/remove, plus the gateway's config.changed broadcast.
 */
export function ProviderStatusBar() {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [providers, setProviders] = useState<string[]>([]);

  const load = useCallback(async () => {
    if (gw.status !== "connected") return;
    const [statusRes, configRes] = await Promise.all([
      gw.request("onboard.status", {}),
      gw.request("config.get", {}),
    ]);
    const ids = new Set<string>();
    if (statusRes.ok) {
      const list = (statusRes.payload as { providers?: { provider: string }[] }).providers ?? [];
      for (const p of list) if (p.provider) ids.add(p.provider);
    }
    if (configRes.ok) {
      const cfg = (configRes.payload as { config?: { models?: { providers?: Record<string, unknown> } } }).config;
      const customProviders = cfg?.models?.providers ?? {};
      for (const [id, entry] of Object.entries(customProviders)) {
        if (ids.has(id) || !entry || typeof entry !== "object") continue;
        const hasKey =
          typeof (entry as { apiKey?: string }).apiKey === "string" &&
          (entry as { apiKey?: string }).apiKey!.trim().length > 0;
        if (!hasKey && CURATED_KEYLESS_IDS.has(id)) continue;
        ids.add(id);
      }
    }
    // Only providers with a published status page get a box -- a provider with
    // no status link (e.g. Ollama Cloud) is omitted, not shown as a dead box.
    setProviders(
      [...ids]
        .filter((id) => providerStatusUrl(id))
        .sort((a, b) => providerDisplayName(a).localeCompare(providerDisplayName(b))),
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
        {providers.map((id) => {
          const name = providerDisplayName(id);
          // Filtered above to providers that have a status URL.
          const url = providerStatusUrl(id)!;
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
