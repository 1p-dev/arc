import { useCallback, useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { Wrench } from "lucide-react";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { useGatewayStatus, useServerInfo } from "@/gateway/hooks";
import { useJobsApi } from "@/gateway/jobsApi";
import { useUpdatesStatus } from "@/gateway/updatesApi";
import { useAgentList } from "@/monitors/hooks";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { RuntimeActionsSection } from "./runtime/RuntimeActionsSection";
import { RuntimeAdvancedSection } from "./runtime/RuntimeAdvancedSection";
import { RuntimeConnectionSection } from "./runtime/RuntimeConnectionSection";
import { RuntimeTurnsSection } from "./runtime/RuntimeTurnsSection";
import { RuntimeUpdatesSection } from "./runtime/RuntimeUpdatesSection";
import { RuntimeVersionsSection, type VersionsState } from "./runtime/RuntimeVersionsSection";
import { UI_VERSION } from "./runtime/ui-version";

/**
 * Admin › Installation › Runtime (`/admin/gateway`): the runtime this browser is connected to. Six sections when the
 * runtime advertises `updates.status` (five on older runtimes): Connection (live status, the two addresses, the
 * session key and language kept in this browser), Versions (each part and the build), Updates (owner update choices,
 * pending releases and model list updates on self-hosted; a read-only platform line on hosted), Restart and caches
 * (Flush caches, the app's one Restart runtime), Turns (the one turn limit and its off switch, written through
 * `config.patch`), and Advanced (the Advanced and Development switches, and Prompt capture while Advanced is on). It
 * was a branch of `pages/Settings.tsx` until 2026-11-15; every control does what it did there.
 */
const RUNTIME_DESCRIPTION_DEFAULT =
  "The runtime this browser is connected to: how the connection stands, what each part runs, and what you can do to it.";
const RUNTIME_DESCRIPTION_SELF_HOSTED_UPDATES =
  "The runtime this browser is connected to: how the connection stands, what each part runs, and how updates are handled.";

const RUNTIME_ASSIST_DEF = defineAssist({
  id: "admin-runtime",
  title: "Runtime",
  coverage: {
    level: "partial",
    notes:
      "Flush caches is a real tool call (oc_flush_model_caches); Turn limit and One turn limit are config.patch of agents.defaults.maxConcurrentTurns and agents.defaults.turnLimitMode; the restart, the Advanced and Development switches and the versions are the operator's to press and read.",
  },
  summary:
    "Admin → Runtime: the runtime this browser is connected to. Connection shows the live status (connected to which " +
    "host and version, with the agent count, or reconnecting, waiting for device approval, failed), the Installation " +
    "and Runtime addresses, and the Session key and Language boxes, kept in this browser. Versions lists Runtime, UI, " +
    "Fold, Voice and Search with the build commit and time. Restart and caches has Flush caches (clears the model and " +
    "provider caches with no restart) and Restart runtime (a light restart that asks first). Turns has Turn limit " +
    "(the most turns running at once, of every kind, saved with Save) and the One turn limit switch (off goes back " +
    "to the older per-lane limits). Advanced has the " +
    "Advanced and Development switches, kept in this browser, and Prompt capture while Advanced is on.",
  skills: ["ui-gateway"],
  panel: { autoOpen: true, title: "Runtime", placeholder: "Ask about the runtime…" },
  prompts: [
    {
      id: "flush-stale-models",
      label: "My models look out of date",
      prompt: "My model or provider list looks stale. Flush the model and provider caches and tell me whether that fixed it.",
    },
  ],
});

export default function AdminRuntime() {
  useAssistDefinition(RUNTIME_ASSIST_DEF, "page");
  const { hash } = useLocation();
  const jobsApi = useJobsApi();
  const { status, error } = useGatewayStatus();
  const serverInfo = useServerInfo();
  const agents = useAgentList();
  const updates = useUpdatesStatus();
  const connected = status === "connected";
  const [versions, setVersions] = useState<VersionsState>({ kind: "loading" });

  // The versions and the build, read on arrival and again on each reconnect, as before. A later read keeps the
  // last answer on screen until the new one lands.
  const readVersions = useCallback(async () => {
    setVersions((before) => (before.kind === "ready" ? before : { kind: "loading" }));
    try {
      const [components, ping] = await Promise.all([
        jobsApi.getComponentVersions(),
        jobsApi.ping().catch(() => null),
      ]);
      setVersions({ kind: "ready", versions: components, build: ping?.build ?? null });
    } catch {
      setVersions((before) => (before.kind === "ready" ? before : { kind: "error" }));
    }
  }, [jobsApi]);

  useEffect(() => {
    if (connected) void readVersions();
  }, [connected, readVersions]);

  const hasUpdatesStatus = updates.status !== null;
  const versionsSettled = versions.kind !== "loading";
  useEffect(() => {
    if (hash !== "#updates" || !updates.supported) return;
    const section = document.getElementById("updates");
    if (section && typeof section.scrollIntoView === "function") {
      section.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [hash, updates.supported, hasUpdatesStatus, versionsSettled]);

  const description =
    updates.supported && updates.status && !updates.status.isHosted
      ? RUNTIME_DESCRIPTION_SELF_HOSTED_UPDATES
      : RUNTIME_DESCRIPTION_DEFAULT;

  return (
    <PageShell
      pageHeader={(
        <PageHeader
          icon={Wrench}
          title="Runtime"
          titleAction={(
            <AssistExplainButton
              prompt="Explain the Runtime page: what the runtime does for me, what restarting it interrupts, and when I would need to."
              title="Help with Runtime"
            />
          )}
          description={description}
        />
      )}
    >
      <div className="max-w-4xl space-y-10" data-admin-runtime-page data-assist-surface="Admin › Runtime">
        <RuntimeConnectionSection status={status} error={error} serverInfo={serverInfo} agentCount={agents.length} />
        <RuntimeVersionsSection
          state={versions}
          uiVersion={UI_VERSION}
          fallbackRuntimeVersion={serverInfo?.version}
          connected={connected}
          onRetry={() => void readVersions()}
        />
        <RuntimeUpdatesSection
          supported={updates.supported}
          status={updates.status}
          loading={updates.loading}
          readError={updates.readError}
          connected={connected}
          onReload={updates.reload}
          onSetPolicy={updates.setPolicy}
          onCheckNow={updates.checkNow}
          onPreviewModels={updates.previewModels}
          onApplyModels={updates.applyModels}
        />
        <RuntimeActionsSection />
        <RuntimeTurnsSection />
        <RuntimeAdvancedSection />
      </div>
    </PageShell>
  );
}
