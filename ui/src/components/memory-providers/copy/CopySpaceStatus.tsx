import { useCallback, useEffect, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { memoryAccountsApi, useMemoryAccounts, type CopyProgress } from "@/gateway/memoryAccountsApi";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { copyPillText, copyStatusLine, copyTone } from "@/lib/memory-copy";
import { cn } from "@/lib/utils";

/** A running copy is read again this often while the page is in view: gentle, and enough to watch it move. */
const POLL_MS = 3000;

const DOT: Readonly<Record<ReturnType<typeof copyTone>, string>> = {
  info: "bg-info",
  success: "bg-success",
  warning: "bg-warning",
};

/**
 * How a Memory Space's latest copy to another provider stands, as one pill beside the space's other facts
 * (memory-space-providers, section 07): copying with its count, copied, stopped or interrupted, with the whole of it
 * in a sentence for the tooltip and screen readers. Read-only: the copy is main's, in the chat Copy to opens, which
 * hears its end. Nothing shows for a space never copied. A running copy is read again every few seconds while the
 * tab is in view, and when it ends the accounts are read again, so the new connected memory joins the list.
 */
export function CopySpaceStatus({ slug }: { slug: string }) {
  const gateway = useGateway();
  const { data, refresh } = useMemoryAccounts();
  const [copy, setCopy] = useState<CopyProgress | null>(null);
  const gatewayRef = useRef(gateway);
  gatewayRef.current = gateway;

  // The space the pill is for now: an answer about the space it showed before is dropped.
  const slugRef = useRef(slug);
  slugRef.current = slug;

  const read = useCallback(() => {
    memoryAccountsApi
      .copyStatus(gatewayRef.current, slug)
      .then((answer) => {
        if (slugRef.current === slug) setCopy(answer.copy);
      })
      .catch(() => {
        // A missed read is tried again at the next beat, or on the next visit; the pill keeps what it last showed.
      });
  }, [slug]);

  useEffect(() => {
    setCopy(null);
    read();
  }, [read]);

  const running = copy?.state === "running";
  useVisiblePolling(read, running, POLL_MS);

  // A copy seen running that has now ended made, or did not make, its connected memory: read the list again.
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) void refresh();
    wasRunning.current = running;
  }, [running, refresh]);

  if (!copy) return null;
  const to = data?.accounts.find((account) => account.id === copy.account)?.providerName ?? "the provider";
  const line = copyStatusLine(copy, to);
  return (
    <span
      data-copy-status={copy.state}
      title={line}
      className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-muted-foreground"
    >
      <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", DOT[copyTone(copy)])} aria-hidden="true" />
      <span aria-hidden="true" className="min-w-0 truncate">
        {copyPillText(copy, to)}
      </span>
      <span className="sr-only">{line}</span>
    </span>
  );
}
