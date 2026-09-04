// Admin > Connections > Phone lines: the telephone lines the agents answer
// and call from, and the calls they have taken. Everything comes from the
// runtime's phoneLine.* methods (runtime/src/voice/telephony/admin-methods.ts);
// the page holds no copy of a secret, and it never polls: it loads on mount,
// again when the tab regains focus, and after every action. Registering a
// line is the agent's job through the phone-lines skill, so the page has no
// create form, the way Webhooks has none.

import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { CheckCircle2, Copy, Loader2, Pencil, Phone, RefreshCw, Stethoscope, Trash2, XCircle } from "lucide-react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { PHONE_LINE_END_METHOD } from "@/components/chat/TelephoneCallCard";
import { PhoneCallsTable } from "@/components/phone-lines/PhoneCallsTable";
import { PhoneLineEditor } from "@/components/phone-lines/PhoneLineEditor";
import { useGateway } from "@/gateway/hooks";
import { useNow } from "@/hooks/useNow";
import {
  describeBindingChat,
  describeCallerChats,
  PHONE_CALLS_PAGE_SIZE,
  PHONE_LINE_CALLS_METHOD,
  PHONE_LINE_LIST_METHOD,
  PHONE_LINE_REMOVE_METHOD,
  PHONE_LINE_TEST_METHOD,
  PHONE_LINES_SKILL,
  phoneLineLabel,
  readPhoneCallsPage,
  readPhoneLines,
  readPhoneLineTestResult,
  type PhoneCallSummary,
  type PhoneLineSummary,
  type PhoneLineTestResult,
} from "@/lib/phone-lines";

export const PHONE_LINES_UNAVAILABLE_MESSAGE =
  "Phone lines are not available on this runtime yet: it has no phone-line methods. Update the runtime and come back.";
export const NO_PHONE_LINES_MESSAGE = "No phone lines yet";
export const NO_PHONE_LINES_HINT = `Ask your agent to set one up: it needs an account with a telephony provider and a number there, and the ${PHONE_LINES_SKILL} skill walks it through.`;
export const NO_PHONE_CALLS_MESSAGE = "No calls yet";
export const NO_PHONE_CALLS_HINT = "The list fills as your lines take and make calls.";

const PHONE_LINES_ASSIST_DEF = defineAssist({
  id: "admin-phone-lines",
  title: "Phone lines",
  coverage: {
    level: "partial",
    notes:
      "The assistant can register, test, change and remove lines through its phone_line tool and end the live call on a " +
      "chat; the recent-calls log is read on this page only, and copying a URL into the provider is the operator's.",
  },
  summary:
    "The Phone lines page: the telephone lines the operator's agents answer and call from. Each line shows its provider " +
    "and agent, its numbers, the operator's own numbers, where callers' words go, its number rules, the masked key, " +
    "and the model and webhook URLs to copy into the provider, with Test, Edit and Remove. Below, the recent calls: " +
    "when, who, how long, how each ended, a link into the call's chat and Hang up on a live one. Registering a new " +
    "line is done by asking the assistant; the phone-lines skill walks it through.",
  skills: ["ui-phone-lines"],
  panel: {
    autoOpen: true,
    title: "Phone lines",
    placeholder: "Ask about phone lines…",
    greeting: "I can set up a phone line for one of your agents, check the ones you have, or change how a line answers.",
  },
  prompts: [
    {
      id: "register-line",
      label: "Set up a phone line",
      mode: "draft",
      prompt:
        "Help me set up a phone line so one of my agents can take and make telephone calls. Tell me what you need " +
        "from me (the provider account and the number) and do the rest.",
    },
    {
      id: "check-lines",
      label: "Are my lines working?",
      prompt: "Test each of my phone lines and tell me what is wrong, if anything, in plain words.",
    },
  ],
});

type GatewayResponse = { ok?: boolean; payload?: unknown; error?: { message?: string } | null } | undefined;

function responseMessage(response: GatewayResponse, fallback: string): string {
  const payload = (response?.payload ?? {}) as { error?: string; message?: string };
  return response?.error?.message ?? payload.message ?? payload.error ?? fallback;
}

function isUnknownMethod(message: string): boolean {
  return /unknown method/i.test(message);
}

/** The Webhooks page's copy: the clipboard, or a prompt the operator can copy from where the clipboard is off. */
function copyText(text: string, what: string): void {
  const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (clipboard?.writeText) {
    clipboard
      .writeText(text)
      .then(() => toast.success(`${what} copied`))
      .catch(() => window.prompt(`Copy the ${what.toLowerCase()}:`, text));
    return;
  }
  window.prompt(`Copy the ${what.toLowerCase()}:`, text);
}

function UrlWithCopy({ label, url }: { label: string; url: string }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <code className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={url} translate="no">
        {url}
      </code>
      <button
        type="button"
        onClick={() => copyText(url, label)}
        className="shrink-0 text-muted-foreground hover:text-foreground"
        title={`Copy ${label}`}
        aria-label={`Copy ${label}`}
      >
        <Copy size={14} />
      </button>
    </span>
  );
}

function TestResults({ line, result }: { line: PhoneLineSummary; result: PhoneLineTestResult }) {
  const failed = result.checks.filter((check) => !check.ok).length;
  return (
    <div className="rounded-md border border-border/60 bg-muted/20 px-3 py-2" data-phone-line-test={line.lineId}>
      <p className="text-xs font-medium text-foreground">
        {result.ok ? "Everything on this instance checks out." : `${failed} of ${result.checks.length} checks failed.`}
      </p>
      <ul aria-label={`Test results for ${phoneLineLabel(line)}`} className="mt-1 space-y-1">
        {result.checks.map((check) => (
          <li key={check.check} className="flex items-start gap-1.5 text-xs">
            {check.ok ? (
              <CheckCircle2 aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-green-600 dark:text-green-400" />
            ) : (
              <XCircle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
            )}
            <span className="min-w-0">
              <span className="sr-only">{check.ok ? "Passed:" : "Failed:"} </span>
              <span className="font-medium text-foreground">{check.check}</span>
              <span className="text-muted-foreground"> · {check.detail}</span>
            </span>
          </li>
        ))}
      </ul>
      {result.ok && result.note && <p className="mt-1 text-xs text-muted-foreground">{result.note}</p>}
    </div>
  );
}

export default function AdminPhoneLines() {
  useAssistDefinition(PHONE_LINES_ASSIST_DEF, "page");
  const gw = useGateway();

  const [lines, setLines] = useState<PhoneLineSummary[] | null>(null);
  const [linesError, setLinesError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const [calls, setCalls] = useState<PhoneCallSummary[]>([]);
  const [callsLoaded, setCallsLoaded] = useState(false);
  const [callsError, setCallsError] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);

  const [editing, setEditing] = useState<PhoneLineSummary | null>(null);
  const [removing, setRemoving] = useState<PhoneLineSummary | null>(null);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [tests, setTests] = useState<Record<string, PhoneLineTestResult>>({});
  const [announcement, setAnnouncement] = useState("");

  const anyLive = calls.some((call) => call.live);
  // A live row's length ticks; otherwise the day labels only need a slow clock.
  const now = useNow(anyLive ? 1000 : 60_000);

  const setBusyKey = useCallback((key: string, value: boolean) => {
    setBusy((previous) => {
      if (value) return { ...previous, [key]: true };
      if (!previous[key]) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }, []);

  const request = useCallback(
    async (method: string, params: Record<string, unknown>): Promise<GatewayResponse> => {
      try {
        return (await gw.request(method, params)) as GatewayResponse;
      } catch (error) {
        return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } };
      }
    },
    [gw],
  );

  const refresh = useCallback(async () => {
    setRefreshing(true);
    const [listResponse, callsResponse] = await Promise.all([
      request(PHONE_LINE_LIST_METHOD, {}),
      request(PHONE_LINE_CALLS_METHOD, { limit: PHONE_CALLS_PAGE_SIZE }),
    ]);
    if (listResponse?.ok) {
      setLines(readPhoneLines(listResponse.payload));
      setLinesError(null);
      setUnavailable(false);
    } else {
      const message = responseMessage(listResponse, "Couldn't load the phone lines.");
      if (isUnknownMethod(message)) {
        setUnavailable(true);
        setLinesError(null);
      } else {
        setLinesError(message);
      }
    }
    if (callsResponse?.ok) {
      const page = readPhoneCallsPage(callsResponse.payload);
      setCalls(page.calls);
      setNextCursor(page.nextCursor);
      setCallsError(null);
    } else {
      const message = responseMessage(callsResponse, "Couldn't load the calls.");
      setCallsError(isUnknownMethod(message) ? null : message);
    }
    setCallsLoaded(true);
    setRefreshing(false);
  }, [request]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // No poll: the page is re-read when the operator comes back to the tab.
  useEffect(() => {
    const onReturn = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [refresh]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    const response = await request(PHONE_LINE_CALLS_METHOD, { limit: PHONE_CALLS_PAGE_SIZE, cursor: nextCursor });
    if (response?.ok) {
      const page = readPhoneCallsPage(response.payload);
      setCalls((previous) => {
        const seen = new Set(previous.map((call) => call.id));
        return [...previous, ...page.calls.filter((call) => !seen.has(call.id))];
      });
      setNextCursor(page.nextCursor);
    } else {
      toast.error(responseMessage(response, "Couldn't load more calls."));
    }
    setLoadingMore(false);
  }, [nextCursor, loadingMore, request]);

  const testLine = useCallback(
    async (line: PhoneLineSummary) => {
      const key = `test:${line.lineId}`;
      setBusyKey(key, true);
      const response = await request(PHONE_LINE_TEST_METHOD, { lineId: line.lineId });
      setBusyKey(key, false);
      if (!response?.ok) {
        toast.error(responseMessage(response, "The test could not run."));
        return;
      }
      const result = readPhoneLineTestResult(response.payload);
      setTests((previous) => ({ ...previous, [line.lineId]: result }));
      const failed = result.checks.filter((check) => !check.ok).length;
      setAnnouncement(
        result.ok
          ? `Test of ${phoneLineLabel(line)} finished: all ${result.checks.length} checks passed.`
          : `Test of ${phoneLineLabel(line)} finished: ${failed} of ${result.checks.length} checks failed.`,
      );
    },
    [request, setBusyKey],
  );

  const removeLine = useCallback(
    async (line: PhoneLineSummary) => {
      const key = `remove:${line.lineId}`;
      setBusyKey(key, true);
      const response = await request(PHONE_LINE_REMOVE_METHOD, { lineId: line.lineId, confirm: true });
      setBusyKey(key, false);
      setRemoving(null);
      if (!response?.ok) {
        toast.error(responseMessage(response, "The line could not be removed."));
        return;
      }
      toast.success(`${phoneLineLabel(line)} removed; its key is revoked`);
      setTests((previous) => {
        const next = { ...previous };
        delete next[line.lineId];
        return next;
      });
      await refresh();
    },
    [request, refresh, setBusyKey],
  );

  const hangUp = useCallback(
    async (call: PhoneCallSummary) => {
      const key = `hangup:${call.id}`;
      setBusyKey(key, true);
      const response = await request(PHONE_LINE_END_METHOD, { sessionKey: call.sessionKey });
      setBusyKey(key, false);
      if (!response?.ok) {
        toast.error(responseMessage(response, "The call could not be ended."));
        return;
      }
      toast.success("Hanging up");
      await refresh();
    },
    [request, refresh, setBusyKey],
  );

  const hangingUp = useMemo(() => {
    const ids = new Set<string>();
    for (const key of Object.keys(busy)) {
      if (key.startsWith("hangup:")) ids.add(key.slice("hangup:".length));
    }
    return ids;
  }, [busy]);

  const onSaved = useCallback(
    (saved: PhoneLineSummary) => {
      setEditing(null);
      setLines((previous) => previous?.map((line) => (line.lineId === saved.lineId ? saved : line)) ?? previous);
      void refresh();
    },
    [refresh],
  );

  return (
    <PageShell>
      <div className="space-y-6" data-assist-surface="Admin › Phone lines">
        <PageHeader
          icon={Phone}
          title="Phone lines"
          titleAction={
            <AssistExplainButton
              prompt="Explain phone lines: what a line is, how a call reaches a chat, what the model and webhook URLs are for, and how I get one set up."
              title="Help with phone lines"
            />
          }
          description="The telephone numbers your agents answer and call from, and the calls they have taken. A line is registered by asking your agent; here you can test it, change how it answers, and remove it."
          actions={
            <Button variant="outline" size="sm" className="shrink-0" onClick={() => void refresh()} disabled={refreshing}>
              <RefreshCw className={refreshing ? "animate-spin" : ""} aria-hidden="true" />
              {refreshing ? "Refreshing…" : "Refresh"}
            </Button>
          }
        />

        {/* Always mounted, so a test's verdict is announced rather than a region appearing. */}
        <p role="status" aria-live="polite" className="sr-only">
          {announcement}
        </p>

        {unavailable && (
          <div className="rounded-md border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.08)] px-3 py-3 text-sm text-foreground">
            {PHONE_LINES_UNAVAILABLE_MESSAGE}
          </div>
        )}

        {linesError && (
          <div role="alert" className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-foreground">Couldn&rsquo;t load the phone lines</div>
              <div className="mt-0.5 text-xs text-muted-foreground">{linesError}</div>
            </div>
            <Button variant="outline" size="sm" className="shrink-0" onClick={() => void refresh()}>
              Try again
            </Button>
          </div>
        )}

        {!unavailable && (
          <section className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-0 flex-1">
                <h2 className="text-base font-semibold">Lines</h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  One telephone number at a provider, answered by one agent. To add one, ask your agent; the{" "}
                  {PHONE_LINES_SKILL} skill walks it through.
                </p>
              </div>
            </div>

            {lines !== null && lines.length === 0 && (
              <div className="rounded-lg border border-border bg-card shadow-sm">
                <EmptyState icon={Phone} title={NO_PHONE_LINES_MESSAGE} description={NO_PHONE_LINES_HINT} />
              </div>
            )}

            {lines === null && !linesError && (
              <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <Loader2 className="animate-spin" size={16} aria-hidden="true" /> Loading lines…
              </div>
            )}

            {/* Flat rows with thin separators, the API keys page's shape: what the
                line is, then how it answers, then the two URLs the provider needs. */}
            {lines !== null && lines.length > 0 && (
              <ul className="divide-y divide-border border-y border-border" aria-label="Phone lines">
                {lines.map((line) => {
                  const label = phoneLineLabel(line);
                  const testing = Boolean(busy[`test:${line.lineId}`]);
                  const test = tests[line.lineId];
                  return (
                    <li key={line.lineId} data-phone-line={line.lineId} className="space-y-1.5 py-2.5">
                      <div className="flex items-start gap-4">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-sm font-medium text-foreground">{label}</span>
                            {line.status === "re-register" ? (
                              <Badge variant="destructive">Needs re-registering</Badge>
                            ) : (
                              <Badge variant="secondary">Ready</Badge>
                            )}
                            <span className="text-xs text-muted-foreground">
                              {line.provider} · agent {line.agentId}
                              {line.mode !== "brain" ? ` · ${line.mode}` : ""}
                            </span>
                          </div>
                          <div className="mt-0.5 text-xs text-muted-foreground">
                            <span translate="no">
                              {line.numbers.length > 0 ? line.numbers.join(", ") : "no number recorded"}
                            </span>
                            {" · "}
                            <span>
                              operator{" "}
                              {line.operatorNumbers.length > 0 ? (
                                <span translate="no">{line.operatorNumbers.join(", ")}</span>
                              ) : (
                                "numbers: none"
                              )}
                            </span>
                            {" · "}
                            {describeCallerChats(line.callerChats)}
                            {line.bindings.length > 0 && (
                              <>
                                {" · "}
                                {line.bindings.map((binding, index) => (
                                  <span key={binding.number}>
                                    {index > 0 ? ", " : ""}
                                    <span translate="no">{binding.number}</span> to {describeBindingChat(binding.chat)}
                                  </span>
                                ))}
                              </>
                            )}
                            {" · "}
                            key <code className="font-mono">{line.keyPrefix}</code>
                            {" · "}
                            {line.controlActions.length > 0
                              ? `control: ${line.controlActions.join(", ")}`
                              : "no control recipe, so the call cannot be driven from here"}
                            {line.flushToken && (
                              <>
                                {" · "}
                                flush token <code className="font-mono">{line.flushToken}</code>
                              </>
                            )}
                          </div>
                          {line.status === "re-register" && line.reason && (
                            <p className="mt-0.5 text-xs text-destructive">{line.reason}</p>
                          )}
                          {line.modelUrl && line.webhookUrl ? (
                            <div className="mt-1 flex flex-col gap-0.5 text-xs sm:flex-row sm:gap-4">
                              <UrlWithCopy label="Model URL" url={line.modelUrl} />
                              <UrlWithCopy label="Webhook URL" url={line.webhookUrl} />
                            </div>
                          ) : (
                            <p className="mt-1 text-xs text-muted-foreground">
                              This instance has no public address, so the line has no model or webhook URL to hand out.
                            </p>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => void testLine(line)}
                            disabled={testing}
                            title="Check the line's plumbing on this instance"
                          >
                            {testing ? (
                              <Loader2 className="animate-spin" aria-hidden="true" />
                            ) : (
                              <Stethoscope aria-hidden="true" />
                            )}
                            {testing ? "Testing…" : "Test"}
                            <span className="sr-only"> {label}</span>
                          </Button>
                          <Button variant="outline" size="sm" onClick={() => setEditing(line)}>
                            <Pencil aria-hidden="true" />
                            Edit<span className="sr-only"> {label}</span>
                          </Button>
                          <button
                            type="button"
                            onClick={() => setRemoving(line)}
                            disabled={Boolean(busy[`remove:${line.lineId}`])}
                            className="text-muted-foreground hover:text-destructive disabled:opacity-50"
                            title={`Remove ${label}`}
                            aria-label={`Remove ${label}`}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </div>

                      {test && <TestResults line={line} result={test} />}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        {!unavailable && (
          <section className="space-y-2">
            <div className="min-w-0">
              <h2 className="text-base font-semibold">Calls</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Every call the lines have taken or made, newest first. Open chat shows the call as the agent saw it.
              </p>
            </div>

            {callsError ? (
              <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-xs text-muted-foreground">
                {callsError}
              </div>
            ) : !callsLoaded ? (
              <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <Loader2 className="animate-spin" size={16} aria-hidden="true" /> Loading calls…
              </div>
            ) : calls.length === 0 ? (
              <div className="rounded-lg border border-border bg-card shadow-sm">
                <EmptyState icon={Phone} title={NO_PHONE_CALLS_MESSAGE} description={NO_PHONE_CALLS_HINT} />
              </div>
            ) : (
              <PhoneCallsTable
                calls={calls}
                hasMore={Boolean(nextCursor)}
                loadingMore={loadingMore}
                onLoadMore={() => void loadMore()}
                now={now}
                hangingUp={hangingUp}
                onHangUp={(call) => void hangUp(call)}
              />
            )}
          </section>
        )}

        <p className="text-xs text-muted-foreground">
          A line&rsquo;s key and webhook secret are items in the{" "}
          <Link to="/admin/vault/items" className="underline underline-offset-2 hover:text-foreground">
            Vault
          </Link>
          ; messaging and email connections are on{" "}
          <Link to="/admin/channels" className="underline underline-offset-2 hover:text-foreground">
            Communications
          </Link>
          .
        </p>
      </div>

      {editing && <PhoneLineEditor line={editing} onClose={() => setEditing(null)} onSaved={onSaved} />}

      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing ? phoneLineLabel(removing) : "this line"}?</AlertDialogTitle>
            <AlertDialogDescription>
              The line&rsquo;s key is revoked at once, so the provider&rsquo;s calls on it stop, and its webhook is
              dropped. The number stays with the provider; ask your agent to register the line again to use it here.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault();
                if (removing) void removeLine(removing);
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Remove line
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PageShell>
  );
}
