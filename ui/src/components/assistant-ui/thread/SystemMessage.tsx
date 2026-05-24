// System-role message rendering. Currently the only system message the web UI
// surfaces is the compaction boundary marker (gateway-tagged
// `__openclaw.kind:"compaction"`), which we draw as a divider. Any other system
// message renders nothing, preserving the prior "system messages are hidden"
// behaviour.

import { memo } from "react";
import { useMessage } from "@assistant-ui/react";
import { CompactionDivider } from "@/components/chat/CompactionDivider";

export const SystemMessage = memo(function SystemMessage() {
  const message = useMessage();
  const custom = message.metadata?.custom as Record<string, unknown> | undefined;
  const compaction = custom?.compaction as { id?: string } | undefined;

  if (compaction) {
    return <CompactionDivider entryId={compaction.id} />;
  }
  return null;
});
