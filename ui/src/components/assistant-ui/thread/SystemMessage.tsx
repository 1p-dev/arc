// System-role message rendering. Four gateway-tagged system messages surface
// here: the compaction boundary marker (`__playerOne.kind:"compaction"`), drawn
// as a divider; mid-conversation model switches (`kind:"model_change"`) and
// effort switches (`kind:"thinking_level_change"`), drawn as wavy dividers;
// and explicitly supported system entries (`kind:"system"` -- errors, limits,
// modes, notices), drawn by SystemNoticeCard, plus Engram session context in its
// dedicated card. Model-only and unknown system entries render nothing.

import { memo, useContext, useRef, useState } from "react";
import type { ModelInitiatedBy } from "@/lib/modelInitiatedBy";
import { useMessage } from "@assistant-ui/react";
import { useAuiState } from "@assistant-ui/store";
import { avatarPopClass } from "@/lib/avatarPop";
import { CompactionDivider } from "@/components/chat/CompactionDivider";
import { ChatHistoryOmissionNotice } from "@/components/chat/ChatHistoryOmissionNotice";
import { EngramSessionContextCard } from "@/components/chat/EngramSessionContextCard";
import { EffortSwitchDivider, ModelSwitchDivider } from "@/components/chat/ModelSwitchDivider";
import { SystemNoticeCard } from "./cards";
import { HiddenSystemNoticesContext } from "./contexts";
import { getEntryLocators } from "./message-helpers";
import type { UiCompactionMarker, UiSystemTimelineEntry } from "@/lib/message-converter";
import { isChatHistoryOmission } from "@/lib/chat-history-omission";
import type { CompactionEpisode } from "@/lib/compaction-episode";
import { useChatIsCompacting } from "@/components/assistant-ui/AgentRuntimeProvider";
import { useThreadRowView } from "@/components/chat/TeamChatRuns";

type SystemEntryRendererProps = {
  content: unknown;
  createdAt?: Date;
  custom?: Record<string, unknown>;
};

const SystemEntryRenderer = memo(function SystemEntryRenderer({
  content,
  createdAt,
  custom,
}: SystemEntryRendererProps) {
  const hiddenNotices = useContext(HiddenSystemNoticesContext);
  const threadIsRunning = useAuiState((state) => state.thread.isRunning);
  const isCompacting = useChatIsCompacting();
  const [animateEntrance] = useState(() => avatarPopClass(createdAt) !== "");
  // Latched the first time this row is seen genuinely live. The runtime emits
  // its end-of-compaction event BEFORE it writes the `completed` entry
  // (`pi-embedded-runner/run.ts`), so between the two the episode is still
  // "compacting" with nothing saying a compaction is running -- and the stale
  // guard below would tear the card down and mount a new one an instant later
  // in its result state, which is the blink the operator reported. A row that
  // has been on screen compacting stays on screen until its outcome lands or
  // the converter retires it. A row that was never live -- a transcript loaded
  // from history with an abandoned compaction in it -- never latches and still
  // stands down.
  const seenLive = useRef(false);
  if (threadIsRunning || isCompacting) seenLive.current = true;
  // The whole episode, folded by the converter onto this one row. Present only
  // on the row that anchors it, which is why the component below keeps one
  // identity from the request through to the outcome.
  const episode = custom?.compactionEpisode as CompactionEpisode | undefined;
  const historyOmission = custom?.historyOmission;

  if (isChatHistoryOmission(historyOmission)) {
    return (
      <ChatHistoryOmissionNotice
        subject="message"
        bytes={historyOmission.bytes}
        thread
      />
    );
  }

  const compaction = custom?.compaction as UiCompactionMarker | undefined;

  if (compaction) {
    return (
      <CompactionDivider
        entryId={compaction.id}
        operationId={compaction.completion?.operationId}
        completion={compaction.completion}
        animateEntrance={animateEntrance}
      />
    );
  }

  const modelChange = custom?.modelChange as
    | {
        provider?: string;
        modelId?: string;
        credentialType?: string;
        accountKind?: "api" | "subscription" | "included";
        initiatedBy?: ModelInitiatedBy;
        thinkingLevel?: string;
      }
    | undefined;
  if (modelChange) {
    return (
      <ModelSwitchDivider
        provider={modelChange.provider}
        modelId={modelChange.modelId}
        credentialType={modelChange.credentialType}
        accountKind={modelChange.accountKind}
        initiatedBy={modelChange.initiatedBy}
        thinkingLevel={modelChange.thinkingLevel}
        animateEntrance={animateEntrance}
      />
    );
  }

  const thinkingChange = custom?.thinkingChange as { level?: string } | undefined;
  if (thinkingChange) {
    return <EffortSwitchDivider level={thinkingChange.level} animateEntrance={animateEntrance} />;
  }

  const system = custom?.system as
    | { type: string; severity: "info" | "warn" | "error"; rollupKey?: string; data?: Record<string, unknown> }
    | undefined;
  if (system) {
    // Surface-scoped suppression: a stream can opt to hide notices by `type`
    // or by `data.source` (e.g. the site-assist panel hides its own
    // "surface" attach/detach notices). The model still receives the entry;
    // only this stream's rendering is dropped.
    if (hiddenNotices.length) {
      const source = typeof system.data?.source === "string" ? system.data.source : undefined;
      if (hiddenNotices.includes(system.type) || (source !== undefined && hiddenNotices.includes(source))) {
        return null;
      }
    }
    if (system.type === "engram-session-context") {
      return <EngramSessionContextCard data={system.data} />;
    }
    const raw = Array.isArray(content)
      ? content
          .filter(
            (part): part is { type: "text"; text: string } =>
              Boolean(
                part &&
                typeof part === "object" &&
                "type" in part &&
                part.type === "text" &&
                "text" in part &&
                typeof part.text === "string",
              ),
          )
          .map((p) => p.text)
          .join("")
      : typeof content === "string"
        ? content
        : "";
    // [e:INSTRUCTIONS] ... [/e:INSTRUCTIONS] blocks are model-facing only
    // (e.g. the call-started entry's skills_load directive) -- strip them
    // from the rendered card. The model still receives the full text via the
    // wire adapter.
    const text = raw
      .replace(/\[e:INSTRUCTIONS\][\s\S]*?(\[\/e:INSTRUCTIONS\]|$)/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    // A durable "running" entry outlives the compaction it describes: the
    // terminal entry that retires it can be lost to a crash or a torn-down
    // subscription, and on reload the stale row would claim a compaction is
    // still going. So it renders only while something says one actually is --
    // the live runtime flag, or a running thread.
    if (
      system.type === "compaction" &&
      episode &&
      episode.phase === "compacting" &&
      !threadIsRunning &&
      !isCompacting &&
      !seenLive.current
    ) {
      return null;
    }
    // The free-floating live banner is gone (2026-09-16): one component per
    // episode, rendered at the request's position, is the whole surface. There
    // is no second place saying the same thing for this row to stand down for.
    return (
      <SystemNoticeCard
        system={system}
        text={text}
        createdAt={createdAt}
        entryId={getEntryLocators({ metadata: { custom } })[0]?.entryId}
        {...(episode ? { episode } : {})}
      />
    );
  }
  return null;
});

export const SystemMessage = memo(function SystemMessage() {
  const message = useMessage();
  // A later notice says the same again, with nothing drawn between (thread-layout/repeated-stops.ts).
  if (useThreadRowView(message.id).overtakenNotices?.includes(message.id)) return null;
  return (
    <SystemEntryRenderer
      content={message.content}
      createdAt={message.createdAt}
      custom={message.metadata?.custom as Record<string, unknown> | undefined}
    />
  );
});

/** Render system markers folded onto the current stable user/assistant row.
 * Each entry retains its own key, timestamp and entrance animation while the
 * containing assistant-ui message never changes position in the runtime list.
 * One the thread's layout says a later notice has overtaken draws nothing.
 * `before` draws the entries a chat's first message carries ahead of itself
 * (the ones written for its own turn, which have no earlier row to join). */
export const InlineSystemTimeline = memo(function InlineSystemTimeline({
  placement = "after",
}: {
  placement?: "before" | "after";
}) {
  const message = useMessage();
  const { overtakenNotices } = useThreadRowView(message.id);
  const custom = message.metadata?.custom as
    | { timelineBefore?: UiSystemTimelineEntry[]; timelineAfter?: UiSystemTimelineEntry[] }
    | undefined;
  const timeline = placement === "before" ? custom?.timelineBefore : custom?.timelineAfter;
  if (!timeline?.length) return null;
  const drawn = overtakenNotices ? timeline.filter((entry) => !overtakenNotices.includes(entry.id)) : timeline;

  return (
    <>
      {drawn.map((entry) => (
        <SystemEntryRenderer
          key={entry.id}
          content={entry.content}
          createdAt={entry.createdAt}
          custom={entry.custom}
        />
      ))}
    </>
  );
});
