// Admin > Communications > Phone lines: the telephone lines the agents answer
// and call from, and the calls they have taken. Everything comes from the
// runtime's phoneLine.* methods (runtime/src/voice/telephony/admin-methods.ts);
// the page holds no copy of a secret, and it never polls: it loads on mount,
// again when the tab regains focus, and after every action. Registering a
// line is the agent's job through the phone-lines skill, so the page has no
// create form, the way Webhooks has none. The two pages are drawn as one
// family: a header, then sections whose rows sit on one surface each, with
// the same buttons, states and phone sizes (components/communications/).

import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { Phone, Unplug } from "lucide-react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import { PageRefreshButton } from "@/components/communications/PageRefreshButton";
import { PHONE_LINE_END_METHOD } from "@/components/chat/TelephoneCallCard";
import { PhoneLineEditor } from "@/components/phone-lines/PhoneLineEditor";
import { PhoneCallsSection, PhoneLinesSection } from "@/components/phone-lines/PhoneLinesSections";
import { PhonePinSection } from "@/components/phone-lines/PhonePinSection";
import { RemovePhoneLineDialog } from "@/components/phone-lines/RemovePhoneLineDialog";
import { useGateway } from "@/gateway/hooks";
import { useNow } from "@/hooks/useNow";
import {
  PHONE_CALLS_PAGE_SIZE,
  PHONE_LINE_CALLS_METHOD,
  PHONE_LINE_LIST_METHOD,
  PHONE_LINE_REMOVE_METHOD,
  PHONE_LINE_TEST_METHOD,
  PHONE_LINES_PIN_CLEAR_METHOD,
  PHONE_LINES_PIN_SET_METHOD,
  PHONE_LINES_PIN_STATUS_METHOD,
  phoneLineLabel,
  readPhoneCallsPage,
  readPhoneLines,
  readPhoneLineTestResult,
  readPhonePinStatus,
  type PhoneCallSummary,
  type PhoneLineSummary,
  type PhoneLineTestResult,
  type PhonePinStatus,
} from "@/lib/phone-lines";

export const PHONE_LINES_UNAVAILABLE_MESSAGE =
  "Phone lines are not available on this runtime yet: it has no phone-line methods. Update the runtime and come back.";
export const PHONE_LINES_DESCRIPTION =
  "The telephone numbers your agents answer and call from, and the calls on them. Ask your agent to set one up.";

const PHONE_LINES_ASSIST_DEF = defineAssist({
  id: "admin-phone-lines",
  title: "Phone lines",
  coverage: {
    level: "partial",
    notes:
      "The assistant can register, test, change and remove lines through its phone_line tool and end the live call on a " +
      "chat; setting, changing or removing the spoken phone PIN, reading the recent-calls log, and copying a URL into the provider are the operator's on this page only.",
  },
  summary:
    "The Phone lines page: the install's spoken phone PIN (required on calls from operator numbers and outbound calls before owner tools run or an inbound call joins the main chat), the telephone lines the operator's agents answer and call from, and recent calls. Each line shows its provider " +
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

export default function AdminPhoneLines() {
  useAssistDefinition(PHONE_LINES_ASSIST_DEF, "page");
  const gw = useGateway();

  const [lines, setLines] = useState<PhoneLineSummary[] | null>(null);
  const [linesError, setLinesError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const [pinStatus, setPinStatus] = useState<PhonePinStatus | null>(null);
  const [pinError, setPinError] = useState<string | null>(null);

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
    const [listResponse, callsResponse, pinResponse] = await Promise.all([
      request(PHONE_LINE_LIST_METHOD, {}),
      request(PHONE_LINE_CALLS_METHOD, { limit: PHONE_CALLS_PAGE_SIZE }),
      request(PHONE_LINES_PIN_STATUS_METHOD, {}),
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
    if (pinResponse?.ok) {
      setPinStatus(readPhonePinStatus(pinResponse.payload));
      setPinError(null);
    } else {
      const message = responseMessage(pinResponse, "Couldn't load phone PIN status.");
      setPinError(isUnknownMethod(message) ? null : message);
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

  const savePin = useCallback(
    async (pin: string, confirmPin: string): Promise<string | null> => {
      setBusyKey("pin:set", true);
      const response = await request(PHONE_LINES_PIN_SET_METHOD, { pin, confirmPin });
      setBusyKey("pin:set", false);
      if (!response?.ok) {
        return responseMessage(response, "Couldn't save the phone PIN.");
      }
      toast.success("Phone PIN saved");
      setAnnouncement("Phone PIN saved.");
      await refresh();
      return null;
    },
    [request, refresh, setBusyKey],
  );

  const clearPin = useCallback(async () => {
    setBusyKey("pin:clear", true);
    const response = await request(PHONE_LINES_PIN_CLEAR_METHOD, {});
    setBusyKey("pin:clear", false);
    if (!response?.ok) {
      toast.error(responseMessage(response, "Couldn't remove the phone PIN."));
      return;
    }
    toast.success("Phone PIN removed");
    setAnnouncement("Phone PIN removed.");
    await refresh();
  }, [request, refresh, setBusyKey]);

  const onSaved = useCallback(
    (saved: PhoneLineSummary) => {
      setEditing(null);
      setLines((previous) => previous?.map((line) => (line.lineId === saved.lineId ? saved : line)) ?? previous);
      void refresh();
    },
    [refresh],
  );

  return (
    <PageShell
      pageHeader={
        <PageHeader
          icon={Phone}
          title="Phone lines"
          titleAction={
            <AssistExplainButton
              prompt="Explain phone lines: what a line is, how a call reaches a chat, what the model and webhook URLs are for, and how I get one set up."
              title="Help with phone lines"
            />
          }
          description={PHONE_LINES_DESCRIPTION}
          actions={<PageRefreshButton refreshing={refreshing} onRefresh={() => void refresh()} />}
        />
      }
    >
      <div className="space-y-10" data-communications-page="phone-lines" data-assist-surface="Admin › Phone lines">
        {unavailable ? (
          <EmptyState icon={Unplug} title="Phone lines are not available here" description={PHONE_LINES_UNAVAILABLE_MESSAGE} />
        ) : (
          <>
            <PhonePinSection
              status={pinStatus}
              error={pinError}
              saving={Boolean(busy["pin:set"])}
              clearing={Boolean(busy["pin:clear"])}
              now={now}
              onSave={savePin}
              onClear={clearPin}
              onRetry={() => void refresh()}
            />
            <PhoneLinesSection
              lines={lines}
              error={linesError}
              refreshing={refreshing}
              tests={tests}
              busy={busy}
              onRetry={() => void refresh()}
              onTest={(line) => void testLine(line)}
              onEdit={setEditing}
              onRemove={setRemoving}
            />
            <PhoneCallsSection
              calls={calls}
              loaded={callsLoaded}
              error={callsError}
              refreshing={refreshing}
              hasMore={Boolean(nextCursor)}
              loadingMore={loadingMore}
              now={now}
              hangingUp={hangingUp}
              onRetry={() => void refresh()}
              onLoadMore={() => void loadMore()}
              onHangUp={(call) => void hangUp(call)}
            />
          </>
        )}

        <p className="text-xs text-muted-foreground">
          A line&rsquo;s key and webhook secret are items in the{" "}
          <Link to="/admin/vault/items" className="underline underline-offset-2 hover:text-foreground [@media(pointer:coarse)]:inline-block [@media(pointer:coarse)]:min-h-6">
            Vault
          </Link>
          ; messaging and email connections are on{" "}
          <Link to="/admin/connections" className="underline underline-offset-2 hover:text-foreground [@media(pointer:coarse)]:inline-block [@media(pointer:coarse)]:min-h-6">
            Connections
          </Link>
          .
        </p>

        {/* Always mounted, so a test's verdict is announced rather than a region appearing. Last, so its
            hidden box takes no gap above the first section. */}
        <p role="status" aria-live="polite" className="sr-only">
          {announcement}
        </p>
      </div>

      {editing && <PhoneLineEditor line={editing} onClose={() => setEditing(null)} onSaved={onSaved} />}

      <RemovePhoneLineDialog
        line={removing}
        onCancel={() => setRemoving(null)}
        onConfirm={(line) => void removeLine(line)}
      />
    </PageShell>
  );
}
