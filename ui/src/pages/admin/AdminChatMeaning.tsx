import { type ReactNode, useId, useState } from "react";
import { AlertCircle, TextSearch } from "lucide-react";

import PageShell from "@/components/PageShell";
import { PageHeader } from "@/components/PageHeader";
import { SectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useChatMeaning } from "@/gateway/chatMeaningApi";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { ChatMeaningModelSection } from "./chat-meaning/ChatMeaningModelSection";
import { ChatMeaningProgressBlock } from "./chat-meaning/ChatMeaningProgressBlock";
import { chatMeaningModelName } from "./chat-meaning/chat-meaning-model";
import { chatMeaningProgress, nothingIsSent } from "./chat-meaning/chat-meaning-progress";

/**
 * Admin › Memory › Search chats by meaning (`/admin/chat-meaning`), its own page since 2026-11-15 (it was a card on
 * Embedding Models; Frank: "a proper progress bar and status", "in its own page - under Memory pages")
 * (private-repo/1p/plans/semantic-chat-search/sections/02-the-built-in-chat-provider.md#the-operators-switch).
 *
 * Off by default, one switch for the instance. On, the runtime embeds each chat's title and summaries in the
 * background, newest first, and agents' context_search finds chats by meaning as well as by words. Under the switch,
 * while it is on, the progress block: the bar, the count and one status line, read again every few seconds while the
 * back-fill runs and the page is visible (`useChatMeaning`). Then the model it is built on with the rebuild ask, and
 * what is sent where. Every state is the runtime's (`chatMeaning.status`); the page decides nothing of its own.
 */

const TITLE = "Search chats by meaning";
const DESCRIPTION = "Agents find chats by what they are about, not only by the words in them.";

const CHAT_MEANING_ASSIST_DEF = defineAssist({
  id: "admin-chat-meaning",
  title: TITLE,
  coverage: {
    level: "partial",
    notes:
      "The assistant can explain meaning search, its progress, why it is paused and what it costs; the switch and " +
      "the rebuild onto another model are the operator's to press on this page.",
  },
  summary:
    "Admin → Memory → Search chats by meaning: one switch for the instance, off by default. On, Arc embeds " +
    "each chat's title and compaction summaries in the background, newest first, so agents' context search finds " +
    "chats by meaning as well as by words. While on, a progress bar shows how many are embedded of how many, with " +
    "Embedding and the time left, Up to date and when the last chat was embedded, or Paused with why. Below are the " +
    "model it is built on, Rebuild on <model>… when the first embedding model differs, and what is sent where.",
  skills: ["ui-chat-meaning"],
  panel: {
    autoOpen: true,
    title: TITLE,
    placeholder: "Ask about searching chats by meaning…",
    greeting: "I can explain what searching chats by meaning does, what it costs, and why it might be paused.",
  },
  prompts: [
    {
      id: "explain-chat-meaning",
      label: "Should I switch this on?",
      prompt:
        "Explain what searching chats by meaning does for my agents, what it sends where, and what it costs, so I " +
        "can decide whether to switch it on.",
    },
    {
      id: "why-paused",
      label: "Why is it paused?",
      prompt: "Search chats by meaning says Paused. Tell me why and what I should do about it.",
    },
  ],
});

/** The shape of what is coming, shown only once a read has lasted 300 ms (ui-design). */
function PageSkeleton() {
  return (
    <div className="space-y-10" aria-busy="true" aria-label="Loading search chats by meaning">
      <div className="space-y-4 rounded-xl bg-card px-4 py-4 shadow-surface sm:px-5">
        <Skeleton className="h-4 w-56 max-w-full rounded-md" />
        <Skeleton className="h-3 w-80 max-w-full rounded-md" />
        <Skeleton className="h-2 w-full rounded-full" />
      </div>
      <div className="space-y-4">
        <Skeleton className="h-6 w-24 rounded-md" />
        <Skeleton className="h-16 w-full rounded-xl" />
      </div>
    </div>
  );
}

export default function AdminChatMeaning() {
  useAssistDefinition(CHAT_MEANING_ASSIST_DEF, "page");
  const chatMeaning = useChatMeaning();
  const { purposes } = useModelPurposes();
  const lists = purposes?.purposes.embedding?.lists;
  const { status } = chatMeaning;
  const [writing, setWriting] = useState<boolean | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const showLoader = useDelayedTrue(status === null && !chatMeaning.error, LOADER_DELAY_MS);
  const switchId = useId();
  const lineId = useId();

  const act = async (work: () => Promise<void>) => {
    setRefusal(null);
    try {
      await work();
    } catch (err) {
      setRefusal(err instanceof Error ? err.message : String(err));
    }
  };

  const toggle = async (next: boolean) => {
    setWriting(next);
    await act(() => chatMeaning.setOn(next));
    setWriting(null);
  };

  const progress = chatMeaningProgress(status);
  const inUse = status?.bound ?? status?.first ?? null;
  const used = inUse ? chatMeaningModelName(inUse, lists) : null;
  const rebuildName = status?.rebuildTo ? chatMeaningModelName(status.rebuildTo, lists).name : null;
  const shown = writing ?? status?.on ?? false;

  let body: ReactNode;
  if (status === null && chatMeaning.error) {
    body = (
      <Notice tone="danger" accent role="alert">
        <AlertCircle aria-hidden="true" />
        <NoticeText>Couldn't read Search chats by meaning: {chatMeaning.error}</NoticeText>
        <NoticeEnd>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-11 text-xs sm:h-8"
            onClick={() => void chatMeaning.refresh()}
          >
            Try again
          </Button>
        </NoticeEnd>
      </Notice>
    );
  } else if (status === null) {
    body = showLoader ? <PageSkeleton /> : null;
  } else {
    body = (
      <>
        {chatMeaning.error ? (
          <Notice tone="warning" accent role="alert">
            <AlertCircle aria-hidden="true" />
            <NoticeText>Couldn't refresh. Showing the last status the runtime gave.</NoticeText>
          </Notice>
        ) : null}
        <section aria-labelledby={switchId} className="rounded-xl bg-card shadow-surface" data-chat-meaning-switch>
          <div className="flex items-start gap-4 px-4 py-4 sm:px-5">
            <div className="min-w-0 flex-1 space-y-0.5">
              <h2 id={switchId} className="text-sm font-semibold text-foreground">
                Search chats by meaning
              </h2>
              <p id={lineId} className="text-sm text-muted-foreground">
                Arc embeds each chat's title and summaries in the background, newest first, so agents find
                chats by meaning as well as by their words. One switch for the whole instance.
              </p>
            </div>
            <Switch
              checked={shown}
              disabled={writing !== null}
              onCheckedChange={(next) => void toggle(next)}
              aria-labelledby={switchId}
              aria-describedby={lineId}
              className="relative mt-0.5 before:absolute before:-inset-x-1 before:-inset-y-2.5 before:content-['']"
            />
          </div>
          {progress.kind !== "off" ? (
            <div className="border-t border-border px-4 py-4 sm:px-5">
              <ChatMeaningProgressBlock
                progress={progress}
                model={status.bound ? chatMeaningModelName(status.bound, lists).name : null}
                provider={status.bound ? chatMeaningModelName(status.bound, lists).provider : null}
                rebuildName={rebuildName}
              />
            </div>
          ) : null}
          {refusal ? (
            <p role="alert" className="border-t border-border px-4 py-3 text-sm text-destructive sm:px-5" data-chat-meaning-refusal>
              {refusal}
            </p>
          ) : null}
        </section>

        <ChatMeaningModelSection
          status={status}
          lists={lists}
          onRebuild={(to) => void act(() => chatMeaning.rebuild(to))}
        />

        <section aria-labelledby="chat-meaning-sent-heading" className="space-y-4" data-chat-meaning-sent>
          <SectionHeader headingId="chat-meaning-sent-heading" title="What is sent where" testId="chat-meaning-sent-header" />
          <div className="max-w-2xl space-y-2 text-sm text-muted-foreground">
            <p>
              {nothingIsSent(progress)
                ? "Nothing is sent while it is paused. When it runs, your chats stay on this instance, and only"
                : "Your chats stay on this instance. Only"}{" "}
              each chat's title and its summaries are sent to{" "}
              {used ? used.provider : "the embedding provider"} to be embedded: never the messages themselves, and never
              a public agent's visitor chats.
            </p>
            <p>
              A chat found by meaning follows the same rules as one found by its words: an agent in a project finds only
              that project's chats. Switching off keeps what is embedded, so switching on again carries on where it
              stopped.
            </p>
          </div>
        </section>
      </>
    );
  }

  return (
    <PageShell
      pageHeader={
        <PageHeader
          icon={TextSearch}
          title={TITLE}
          titleAction={
            <AssistExplainButton
              prompt="Explain searching chats by meaning: what it does for my agents, what is sent where, what it costs, and what the progress and status mean."
              title="Help with searching chats by meaning"
            />
          }
          description={DESCRIPTION}
        />
      }
    >
      <div className="max-w-3xl space-y-10" data-chat-meaning-page data-assist-surface={TITLE}>
        {body}
      </div>
    </PageShell>
  );
}
