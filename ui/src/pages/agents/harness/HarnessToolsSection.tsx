import { useContext, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { SectionCount, SectionHeader } from "@/components/SectionHeader";
import { ApplyDiscardBar } from "@/components/settings/ApplyDiscardBar";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { GatewayContext } from "@/gateway/store";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { harnessSettingsDraft, harnessSettingsPatch } from "@/lib/harness-agent-features";
import type { AgentHarness } from "@/lib/harness-agents";
import { harnessChangeTightens, HARNESS_RESTART_NOTE } from "@/lib/harness-tightens";
import { UNAVAILABLE_CONFIG_ROW_CLASSES } from "@/lib/modelAvailability";
import { agentsMonitor } from "@/monitors/instances";
import { useHarnessChoices } from "./use-harness-choices";

const ROW = "flex items-center gap-3 px-3 py-2.5 text-sm";

/**
 * Advanced > Tools on a harness agent's page: the MCP servers its sessions are
 * given. Arc's own tools are always there, so their row is on and locked; every
 * other server on this installation has one switch. The harness brings its own
 * tools, so Arc's tool list (what an ordinary agent's Tools section holds) is
 * not here. A change is held as a draft with Apply and Discard, and Apply sends
 * only the server list through `agent.harness.set`, the check the
 * `harness_agent_update` tool shares (`ui-agents` skill). A server that needs a
 * secret is the operator's to turn on, and the row says so.
 */
export function HarnessToolsSection({ agentId, harness }: { agentId: string; harness: AgentHarness }) {
  const gw = useContext(GatewayContext);
  const { choices, loading } = useHarnessChoices(agentId, harness);
  const showSkeleton = useDelayedTrue(loading && !choices, LOADER_DELAY_MS);
  const [draft, setDraft] = useState<string[]>(() => [...harness.mcpServers]);
  const [saving, setSaving] = useState(false);

  // What is saved moved (a save landed, or another page changed it): the draft starts again from it.
  const savedKey = JSON.stringify(harness.mcpServers);
  useEffect(() => setDraft(JSON.parse(savedKey) as string[]), [savedKey]);

  const patch = harnessSettingsPatch(harness, { ...harnessSettingsDraft(harness), mcpServers: draft });
  const restarts = patch !== null && harnessChangeTightens(harness, { ...harness, mcpServers: draft });
  const servers = choices?.mcpServers ?? [];
  // A server the agent is given that this installation no longer defines stays in the list, so it can be turned off.
  const missing = draft.filter((name) => choices !== null && !servers.some((server) => server.name === name));

  const toggle = (name: string, on: boolean) =>
    setDraft((current) => (on ? [...current.filter((item) => item !== name), name] : current.filter((item) => item !== name)));

  const apply = async () => {
    if (!gw || !patch) return;
    setSaving(true);
    try {
      const res = await gw.request("agent.harness.set", { agentId, harness: patch });
      if (!res.ok) {
        const refusal = (res.payload as { message?: string } | undefined)?.message ?? res.error?.message;
        throw new Error(refusal ?? "The settings were not saved.");
      }
      agentsMonitor.refresh();
      toast.success("Tools saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      aria-labelledby="agent-harness-tools-heading"
      data-agent-harness={harness.id}
      data-harness-part="tools"
      className="space-y-5"
    >
      <SectionHeader
        headingId="agent-harness-tools-heading"
        title="Tools"
        count={servers.length > 0 ? <SectionCount value={draft.length} total={servers.length} label="MCP servers on" /> : undefined}
        description={`Arc's own tools are always there. ${harness.displayName} brings its own, and you turn on MCP servers for more.`}
      />

      <ul className="max-w-3xl divide-y divide-border rounded-xl bg-card shadow-surface" aria-label="Tools">
        <li className={ROW} data-tool-row="arc">
          <span className="min-w-0 flex-1">
            <span className="block font-medium text-foreground">Arc</span>
            <span className="block text-muted-foreground">Its sessions always have Arc's own tools.</span>
          </span>
          <Switch checked disabled aria-label="Arc, always on" />
        </li>
        {servers.map((server) => (
          <li key={server.name} className={ROW} data-tool-row={server.name}>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-foreground">{server.name}</span>
              <span className="block text-muted-foreground">
                {server.operatorOnly ? "Needs a secret. Only you can turn it on, not an agent." : "MCP server"}
              </span>
            </span>
            <Switch
              checked={draft.includes(server.name)}
              disabled={saving}
              aria-label={server.name}
              onCheckedChange={(on) => toggle(server.name, on)}
            />
          </li>
        ))}
        {missing.map((name) => (
          <li key={name} className={`${ROW} ${UNAVAILABLE_CONFIG_ROW_CLASSES}`} data-tool-row={name} data-not-defined="true">
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{name}</span>
              <span className="block">No longer set up on this installation. Turn it off to remove it.</span>
            </span>
            <Switch checked disabled={saving} aria-label={name} onCheckedChange={(on) => toggle(name, on)} />
          </li>
        ))}
      </ul>

      {showSkeleton ? <Skeleton className="h-9 w-full max-w-3xl rounded-xl" /> : null}
      {!loading && choices === null ? (
        <p className="text-sm text-muted-foreground" role="status">
          The MCP servers on this installation could not be read, so none can be changed now.
        </p>
      ) : null}
      {choices !== null && servers.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-no-servers="true">
          No other MCP servers are set up yet. <Link to="/admin/mcp" className="underline underline-offset-2 hover:text-foreground">Admin › MCP</Link>{" "}
          shows how harnesses reach Arc.
        </p>
      ) : null}

      {patch ? (
        <ApplyDiscardBar
          onApply={() => void apply()}
          onDiscard={() => setDraft([...harness.mcpServers])}
          saving={saving}
          note={restarts ? HARNESS_RESTART_NOTE : undefined}
        />
      ) : null}
    </section>
  );
}
