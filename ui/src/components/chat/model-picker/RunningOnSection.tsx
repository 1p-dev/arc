import { useMemo, type ReactNode } from "react";
import { AlertTriangle, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { harnessChosenBySentence } from "@/lib/harnessChosenBy";
import type { HarnessChatModels } from "@/lib/harness-chat-models";
import { cn } from "@/lib/utils";
import { useCoderSessionsMeta } from "@/pages/admin/harnesses/coder-session-why";
import { HarnessLogo } from "@/pages/admin/harnesses/HarnessVisualParts";
import { useChatPayer } from "./useChatPayer";
import { runOnHarnessDisplayName } from "./useEligibleHarnesses";

/** A line's room under the words, kept while the payer is read and when there is none to name. */
const NO_PAYER = <p className="mt-2 text-xs">{"\u00a0"}</p>;

/** One line: the account, then the pool and why it is the one. */
function PaidBy(props: Parameters<typeof useChatPayer>[0]) {
  const payer = useChatPayer(props);
  if (payer && !payer.account && !payer.pool) {
    return payer.problem ? (
      <p data-running-on-payer className="mt-2 text-xs text-muted-foreground">
        {payer.problem}
      </p>
    ) : (
      NO_PAYER
    );
  }
  const poolWords = payer?.pool ? [payer.pool.name, payer.pool.reason].filter(Boolean).join(", ") : null;
  return (
    <dl
      data-running-on-payer
      aria-busy={payer === null || undefined}
      className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs"
    >
      <dt className="text-muted-foreground">Paid by</dt>
      <dd className="min-w-0 break-words text-foreground">
        {payer ? payer.account : <span className="text-muted-foreground">Checking…</span>}
        {poolWords ? (
          <span className="text-muted-foreground">
            {payer?.account ? " · " : ""}
            {poolWords}
          </span>
        ) : null}
      </dd>
    </dl>
  );
}

/**
 * Where a started chat runs, why, and who pays, in the place where a new chat has Run on (`RunOnPickerSection`). Read
 * only: a chat stays where it started, so another place means a new chat.
 *
 * It goes by the target recorded on the chat's own row, never by the agent's settings, which may have changed since.
 * A chat on Arc itself, and one with no recorded target, shows nothing.
 *
 * It is drawn only for a chat the page knows to be on a harness, and keeps its place while the row is read: coming in
 * later it would push the effort control up and put New chat under a click meant for effort.
 */
export function RunningOnSection({
  sessionKey,
  agentId,
  harness,
  onNewChat,
  compact = false,
}: {
  sessionKey: string;
  agentId: string;
  harness?: HarnessChatModels;
  onNewChat?: () => void;
  /** The phone's layout: New chat goes under the words, which it would squeeze into a narrow column beside them. */
  compact?: boolean;
}) {
  const keys = useMemo(() => [sessionKey], [sessionKey]);
  const { rowsByKey, settled } = useCoderSessionsMeta(keys);
  const meta = rowsByKey[sessionKey];
  const target = meta?.sessionTarget;
  if (settled && (!target || target.kind === "native")) return null;

  const newChat = onNewChat ? (
    <Button
      type="button"
      variant="outline"
      data-running-on-new-chat
      onClick={onNewChat}
      className={cn(
        "h-8 shrink-0 gap-1.5 px-3 text-xs [&_svg]:size-3.5 [@media(pointer:coarse)]:min-h-11",
        !settled && "invisible",
      )}
    >
      <Plus aria-hidden="true" />
      New chat
    </Button>
  ) : null;

  let mark: ReactNode = null;
  let title = "Checking where this chat runs…";
  // Blank lines hold the section's height until the row is read.
  let line = "\u00a0";
  let payer: ReactNode = NO_PAYER;
  if (target?.kind === "unreadable") {
    mark = <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />;
    title = "Where this chat runs can't be read";
    line = "Open a new chat instead.";
    payer = null;
  } else if (target?.kind === "harness") {
    const name = runOnHarnessDisplayName(target.harness);
    mark = <HarnessLogo id={target.harness} name={name} className="h-3.5 w-3.5" />;
    title = `Running on ${name} · ${target.place === "sidekick" ? target.computer.name : "this installation"}`;
    const reason = meta.harnessChosenBy ? `${harnessChosenBySentence(meta.harnessChosenBy)} ` : "";
    line = `${reason}A chat stays where it started.`;
    payer = (
      <PaidBy
        sessionKey={sessionKey}
        agentId={agentId}
        target={target}
        meta={meta}
        harness={harness}
      />
    );
  }

  return (
    <section
      data-running-on-section
      aria-label="Where this chat runs"
      aria-busy={!settled || undefined}
      className="shrink-0 border-t border-input bg-popover px-3 py-3"
    >
      <div className="flex items-start gap-2.5 px-2">
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] bg-[hsl(var(--tile-chip))] text-foreground">
          {mark}
        </span>
        <div className="min-w-0 flex-1">
          <p className="break-words text-sm font-medium text-foreground">{title}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">{line}</p>
          {payer}
          {compact && newChat ? <div className="mt-2">{newChat}</div> : null}
        </div>
        {compact ? null : newChat}
      </div>
    </section>
  );
}
