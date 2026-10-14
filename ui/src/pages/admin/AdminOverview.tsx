import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { LayoutDashboard } from "lucide-react";
import { ADMIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import { useDevMode } from "@/contexts/DevModeContext";
import { DEVELOPMENT_ENABLED, useDevelopmentMode } from "@/contexts/DevelopmentModeContext";
import { useGatewayStatus, useServerInfo } from "@/gateway/hooks";
import { useJobsApi } from "@/gateway/jobsApi";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { usePromptCaptureEnabled } from "@/hooks/usePromptCaptureEnabled";

const OVERVIEW_ASSIST = defineAssist({
  id: "admin-overview",
  title: "Admin",
  coverage: {
    level: "info",
    notes: "A directory page. The pages it links to carry their own coverage.",
  },
  summary:
    "Admin > Overview: the landing page of the Admin menu. Shows the installation name, runtime " +
    "connection state and runtime version, then links to every Admin page grouped as the menu " +
    "groups them.",
  panel: {
    autoOpen: true,
    intro: "Player One can help you with admin, just ask here.",
    placeholder: "Ask about admin...",
    title: "Admin",
  },
});

/**
 * The Admin landing page. Deliberately a directory, not a dashboard: it names
 * the instance, says whether the runtime is up, and lists the same groups the
 * menu does so the whole surface is visible in one look.
 */
export default function AdminOverview() {
  useAssistDefinition(OVERVIEW_ASSIST, "page");
  const { devMode } = useDevMode();
  const { developmentMode } = useDevelopmentMode();
  const { status } = useGatewayStatus();
  const serverInfo = useServerInfo();
  // The runtime's own version, from the centralised component-versions RPC.
  // serverInfo.version is the connected server's, which is not the same number.
  const jobsApi = useJobsApi();
  const [gatewayVersion, setGatewayVersion] = useState<string | undefined>();
  useEffect(() => {
    if (status !== "connected") return;
    void jobsApi.getComponentVersions().then((v) => setGatewayVersion(v.gateway)).catch(() => {});
  }, [jobsApi, status]);
  const { settings } = useSiteSettings();
  const { enabled: promptCaptureEnabled } = usePromptCaptureEnabled();

  const groups = filterNavTree(ADMIN_NAV, {
    projects: true,
    concreteProject: true,
    advanced: devMode,
    development: DEVELOPMENT_ENABLED && developmentMode,
    promptCapture: promptCaptureEnabled,
  }).filter((node) => node.children?.length);

  const connected = status === "connected";

  return (
    <PageShell
      pageHeader={
        <PageHeader
          icon={LayoutDashboard}
          title="Admin"
          description="Everything you configure or supervise about this installation."
        />
      }
    >
      <div className="space-y-6" data-assist-surface="Admin › Overview">
        <div className="bg-card border border-border rounded-xl p-4 sm:p-6">
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="space-y-1">
              <dt className="text-xs font-medium text-muted-foreground">Installation</dt>
              <dd className="text-sm text-foreground">{settings.siteName || "Player One"}</dd>
            </div>
            <div className="space-y-1">
              <dt className="text-xs font-medium text-muted-foreground">Runtime</dt>
              <dd className="flex items-center gap-2 text-sm text-foreground">
                <span
                  aria-hidden="true"
                  className={`inline-block h-2 w-2 rounded-full ${
                    connected ? "bg-[hsl(var(--status-done))]" : "bg-[hsl(var(--status-warn))]"
                  }`}
                />
                {connected ? "Connected" : "Not connected"}
              </dd>
            </div>
            <div className="space-y-1">
              <dt className="text-xs font-medium text-muted-foreground">Version</dt>
              <dd className="text-sm text-foreground">{gatewayVersion ?? serverInfo?.version ?? "Unknown"}</dd>
            </div>
          </dl>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {groups.map((group) => (
            <div key={group.key} className="bg-card border border-border rounded-xl p-4 sm:p-6">
              <div className="flex items-center gap-2 mb-3">
                <group.icon className="h-4 w-4 shrink-0 text-brand-icon" strokeWidth={2} />
                <h2 className="text-base font-semibold text-foreground">{group.label}</h2>
              </div>
              <ul className="space-y-1">
                {group.children?.map((child) => (
                  <li key={child.key}>
                    <Link
                      to={child.to ?? "/admin"}
                      className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <child.icon className="h-4 w-4 shrink-0 text-brand-icon" strokeWidth={2} />
                      {child.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </div>
    </PageShell>
  );
}
