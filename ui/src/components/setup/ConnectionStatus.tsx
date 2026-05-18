import type { ConnectionStatus as Status } from "@/gateway/types";
import type { ServerInfo } from "@/gateway/types";

const DOT_COLOURS: Record<Status, string> = {
  connected: "bg-green-500",
  connecting: "bg-yellow-500 animate-pulse",
  challenge: "bg-yellow-500 animate-pulse",
  authenticating: "bg-yellow-500 animate-pulse",
  reconnecting: "bg-yellow-500 animate-pulse",
  "pairing-required": "bg-blue-500",
  error: "bg-destructive",
  disconnected: "bg-zinc-400",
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
  const dotCls = DOT_COLOURS[status] ?? "bg-zinc-400";

  if (compact) {
    return <span className={`inline-block w-2 h-2 rounded-full ${dotCls}`} />;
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
      <span className={`w-2 h-2 rounded-full shrink-0 ${dotCls}`} />
      <span className="text-muted-foreground">{text}</span>
    </div>
  );
}
