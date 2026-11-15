import type { ConnectionStatus as Status } from "@/gateway/types";
import type { ServerInfo } from "@/gateway/types";

/** The status tones (dev-skills/ui-tokens): done, warn while it is on its way, info while it waits on a person. */
const DOT_COLOURS: Record<Status, string> = {
  connected: "bg-success",
  connecting: "bg-warning animate-pulse",
  challenge: "bg-warning animate-pulse",
  authenticating: "bg-warning animate-pulse",
  reconnecting: "bg-warning animate-pulse",
  "pairing-required": "bg-info",
  error: "bg-destructive",
  disconnected: "bg-muted-foreground",
};

const STATUS_TEXT: Record<Status, string> = {
  connected: "Connected",
  connecting: "Connecting\u2026",
  challenge: "Connecting\u2026",
  authenticating: "Authenticating\u2026",
  reconnecting: "Reconnecting\u2026",
  "pairing-required": "Waiting for device approval\u2026",
  error: "Connection failed",
  disconnected: "Not configured",
};

interface ConnectionStatusProps {
  status: Status;
  error?: string | null;
  serverInfo?: ServerInfo | null;
  agentCount?: number;
  compact?: boolean;
}

export function ConnectionStatus({
  status,
  error,
  serverInfo,
  agentCount,
  compact,
}: ConnectionStatusProps) {
  const dotCls = DOT_COLOURS[status] ?? "bg-muted-foreground";

  if (compact) {
    return <span className={`inline-block w-2 h-2 rounded-full [corner-shape:round] ${dotCls}`} />;
  }

  let text = STATUS_TEXT[status] ?? status;
  if (status === "connected" && serverInfo) {
    const host = serverInfo.host || "gateway";
    text = `Connected to ${host} (v${serverInfo.version})`;
    if (agentCount != null) text += `, ${agentCount} agent${agentCount === 1 ? "" : "s"}`;
  }
  if (status === "error" && error) {
    text = error;
  }

  return (
    <div className="flex items-center gap-2 text-sm">
      <span className={`w-2 h-2 rounded-full shrink-0 [corner-shape:round] ${dotCls}`} />
      <span className="text-muted-foreground">{text}</span>
    </div>
  );
}
