import { useEffect, useState } from "react";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { AdminSettingRow } from "@/components/settings/AdminSettingRow";
import { ConnectionStatus } from "@/components/setup/ConnectionStatus";
import { Input } from "@/components/ui/input";
import { loadConfig, saveConfig } from "@/gateway/settings";
import type { ConnectionStatus as Status, GatewayConfig, ServerInfo } from "@/gateway/types";

const ADDRESS_CLASS = "min-w-0 break-all text-sm text-foreground sm:text-right";
const FIELD_CLASS = "h-11 w-full text-sm sm:h-9 sm:w-64";

/**
 * Connection: how this browser's connection to the runtime stands, the two addresses it uses, and the session key
 * and language, two boxes kept in this browser. The boxes save as they change, as they always have (`saveConfig`
 * on every change, the addresses written back as they were read).
 */
export function RuntimeConnectionSection({
  status,
  error,
  serverInfo,
  agentCount,
}: {
  status: Status;
  error: string | null;
  serverInfo: ServerInfo | null;
  agentCount: number;
}) {
  const [form, setForm] = useState<GatewayConfig>(loadConfig);
  useEffect(() => {
    saveConfig(form);
  }, [form]);
  const set = (field: "sessionKey" | "language", value: string) => setForm((before) => ({ ...before, [field]: value }));

  return (
    <section aria-labelledby="runtime-connection-heading" data-runtime-connection className="space-y-4">
      <SectionHeader
        headingId="runtime-connection-heading"
        title="Connection"
        testId="runtime-connection-header"
        description="Where this browser reaches the runtime, and how that connection stands now."
      />
      <div className={SECTION_LIST_CLASS}>
        <AdminSettingRow
          title="Status"
          help="Live: it changes as the connection does."
          control={() => <ConnectionStatus status={status} error={error} serverInfo={serverInfo} agentCount={agentCount} />}
        />
        <AdminSettingRow
          title="Installation"
          help="Where this browser signs in."
          control={() => <span className={ADDRESS_CLASS}>{form.sidecarUrl || "Not configured"}</span>}
        />
        <AdminSettingRow
          title="Runtime"
          help="Where the live connection goes."
          control={() => <span className={ADDRESS_CLASS}>{form.url || "Not connected"}</span>}
        />
        <AdminSettingRow
          title="Session key"
          help="Kept in this browser only."
          controlClassName="w-full sm:w-auto"
          control={(titleId) => (
            <Input
              aria-labelledby={titleId}
              className={FIELD_CLASS}
              placeholder="team-agent-main"
              value={form.sessionKey}
              onChange={(event) => set("sessionKey", event.target.value)}
            />
          )}
        />
        <AdminSettingRow
          title="Language"
          help="Kept in this browser only."
          controlClassName="w-full sm:w-auto"
          control={(titleId) => (
            <Input
              aria-labelledby={titleId}
              className={FIELD_CLASS}
              placeholder="English"
              value={form.language}
              onChange={(event) => set("language", event.target.value)}
            />
          )}
        />
      </div>
    </section>
  );
}
