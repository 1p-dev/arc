// System-role message rendering. Two gateway-tagged system messages surface
// here: the compaction boundary marker (`__openclaw.kind:"compaction"`), drawn
// as a divider, and system entries (`__openclaw.kind:"system"` -- errors,
// limits, restarts, notices), drawn as a SystemNoticeCard. Any other system
// message renders nothing, preserving the prior "system messages are hidden"
// behaviour.

import { memo } from "react";
import { useMessage } from "@assistant-ui/react";
import { CompactionDivider } from "@/components/chat/CompactionDivider";
import { SystemNoticeCard } from "./cards";

export const SystemMessage = memo(function SystemMessage() {
  const message = useMessage();
  const custom = message.metadata?.custom as Record<string, unknown> | undefined;
  const compaction = custom?.compaction as { id?: string } | undefined;

  if (compaction) {
    return <CompactionDivider entryId={compaction.id} />;
  }

  const system = custom?.system as
    | { type: string; severity: "info" | "warn" | "error"; data?: Record<string, unknown> }
    | undefined;
  if (system) {
    const text = Array.isArray(message.content)
      ? message.content
          .filter((p): p is { type: "text"; text: string } => p.type === "text")
          .map((p) => p.text)
          .join("")
      : typeof message.content === "string"
        ? message.content
        : "";
    return <SystemNoticeCard system={system} text={text} />;
  }
  return null;
});
