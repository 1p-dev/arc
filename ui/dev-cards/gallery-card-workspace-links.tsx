/**
 * Visual & interactive verification gallery for A-1127-20 (clickable workspace:// links across Now/Alerts/Bell
 * decision cards, chat-embedded decision cards, chat UiSurface cards, and read-only shares). Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { validateCardStructure } from "@canon/a2ui-chat-catalogue.mjs";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import { MessageCallbacksContext } from "../src/components/assistant-ui/thread/contexts";
import { QuestionContext, QuestionTitle } from "../src/components/operator/QuestionText";
import UiSurface, { type UiPress } from "../src/components/ui-cards/UiSurface";
import { WorkspaceLinkContext } from "../src/components/ui-cards/components/link-policy";
import { cardFrame } from "../src/components/ui-cards/chat/frame";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../src/components/ui-cards/host/canon";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import { parseWorkspaceHref, type WorkspaceOpenTarget } from "../src/lib/workspace-link";
import { useAccessibleWorkspaces } from "../src/lib/workspace-link-access";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

const ALLOWED_WS = "ws-websites";
const DENIED_WS = "ws-private";

const QUESTION_TITLE = "Approve the updated **card workspace links** skill?";
const QUESTION_CONTEXT = [
  "**Recommendation:** Approve after checking the notes.",
  "- Spec & notes: [skill-notes.md](workspace://ws-websites/arc/work/skill-notes.md)",
  "- Screenshots folder: workspace://ws-websites/arc/work/",
  "- Restricted file (no access): [private-budget.md](workspace://ws-private/budget.md)",
  "- Pull request: https://github.com/1p-dev/arc/pull/599",
].join("\n\n");

function createFakeGateway(): GatewayClient {
  return {
    status: "connected",
    isConnected: true,
    request: async (method: string, reqParams?: Record<string, unknown>) => {
      if (method === "workspace.get") {
        const id = reqParams?.id;
        if (id === ALLOWED_WS) {
          return { type: "res", id: "1", ok: true, payload: { workspace: { id: ALLOWED_WS, name: "Websites" } } };
        }
        return { type: "res", id: "1", ok: false, error: { code: "FORBIDDEN", message: "Access denied" } };
      }
      return { type: "res", id: "1", ok: true, payload: {} };
    },
    on: () => () => {},
    onStatus: () => () => {},
  } as unknown as GatewayClient;
}

function buildChatCardRecord(): CardRecord {
  const stored = validateCardStructure({
    components: [
      { id: "root", component: "Column", children: ["head", "prose", "links", "files"] },
      { id: "head", component: "Text", variant: "h3", text: "Decision packet: card workspace links" },
      {
        id: "prose",
        component: "Text",
        text: "Review the [release notes](workspace://ws-websites/arc/release.md) before shipping; [private draft](workspace://ws-private/draft.md) stays plain text without access.",
      },
      { id: "links", component: "Row", children: ["ok-link", "denied-link", "pr-link"] },
      { id: "ok-link", component: "Link", label: "Open skill-notes.md", href: "workspace://ws-websites/arc/work/skill-notes.md" },
      { id: "denied-link", component: "Link", label: "Private plan (no access)", href: "workspace://ws-private/secret-plan.md" },
      { id: "pr-link", component: "Link", label: "PR #599", href: "https://github.com/1p-dev/arc/pull/599" },
      { id: "files", component: "List", children: ["row-ok", "row-denied"] },
      { id: "row-ok", component: "Card", href: "workspace://ws-websites/arc/work/launch-checklist.md", child: "row-ok-text" },
      { id: "row-ok-text", component: "Text", text: "**launch-checklist.md** — Accessible clickable card row" },
      { id: "row-denied", component: "Card", href: "workspace://ws-private/locked.md", child: "row-denied-text" },
      { id: "row-denied-text", component: "Text", text: "**locked.md** — Inaccessible card row (no route)" },
    ],
    data: {},
  });
  if (!stored.ok) throw new Error(`Invalid gallery card: ${JSON.stringify(stored.errors)}`);
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_wslinkgallery01",
    sessionKey: "agent:main:aa:gallery",
    projectId: null,
    title: "Decision packet",
    spec: stored.card as unknown as CardSpec,
    data: {},
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-11-28T14:00:00.000Z",
    updatedAt: "2026-11-28T14:00:00.000Z",
    answeredEntryId: null,
  } as CardRecord;
}

const CARD_RECORD = buildChatCardRecord();
const WS_IDS = [ALLOWED_WS, DENIED_WS];

function GalleryContent() {
  const [opened, setOpened] = useState<string[]>([]);
  const accessible = useAccessibleWorkspaces(WS_IDS, false);

  const recordOpen = (source: string, target: WorkspaceOpenTarget) => {
    setOpened((prev) => [...prev, `${source}:${target.workspaceId}/${target.path}${target.isDirectory ? "/" : ""}`]);
  };

  const chatCallbacks = useMemo(
    () => ({
      onWorkspaceOpen: (target: WorkspaceOpenTarget) => recordOpen("question-chat", target),
    }),
    [],
  );

  const ownerWsHost = useMemo(
    () => ({
      canOpen: (id: string) => accessible.has(id),
      open: (href: string) => recordOpen("ui-card", parseWorkspaceHref(href)),
    }),
    [accessible],
  );

  const readOnlyWsHost = useMemo(
    () => ({
      canOpen: () => false,
    }),
    [],
  );

  useEffect(() => {
    if (!accessible.has(ALLOWED_WS)) return;
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, [accessible]);

  const onAction = (_press: UiPress) => {};

  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>Card workspace:// links · {theme}</h1>
      </div>

      <section className="g-section" data-section="standalone-question">
        <p className="g-label">1. Standalone Alerts / Now / Bell card (opens /workspaces/&lt;id&gt;?file=... in new tab)</p>
        <div className="g-card">
          <div className="g-title">
            <QuestionTitle text={QUESTION_TITLE} />
          </div>
          <QuestionContext text={QUESTION_CONTEXT} className="g-ctx" testId="standalone-question-ctx" />
        </div>
      </section>

      <section className="g-section" data-section="chat-question">
        <p className="g-label">2. Chat-embedded decision card (opens tab beside chat)</p>
        <MessageCallbacksContext.Provider value={chatCallbacks}>
          <div className="g-card">
            <div className="g-title">
              <QuestionTitle text={QUESTION_TITLE} />
            </div>
            <QuestionContext text={QUESTION_CONTEXT} className="g-ctx" testId="chat-question-ctx" />
          </div>
        </MessageCallbacksContext.Provider>
      </section>

      <section className="g-section" data-section="chat-card-owner">
        <p className="g-label">3. Chat UiSurface card (owner view: accessible links open beside chat, denied links plain text)</p>
        <WorkspaceLinkContext.Provider value={ownerWsHost}>
          <div
            data-ui-cards="mount"
            data-ui-id={CARD_RECORD.uiId}
            data-state={CARD_RECORD.state}
            data-frame={cardFrame(CARD_RECORD)}
            className="ui-card uc-mount uc-frame"
          >
            <UiSurface card={CARD_RECORD} onAction={onAction} readOnly={false} density="comfortable" live />
          </div>
        </WorkspaceLinkContext.Provider>
      </section>

      <section className="g-section" data-section="chat-card-readonly">
        <p className="g-label">4. Read-only share UiSurface card (all workspace:// links render as plain text, no route)</p>
        <WorkspaceLinkContext.Provider value={readOnlyWsHost}>
          <div
            data-ui-cards="mount"
            data-ui-id={`${CARD_RECORD.uiId}_ro`}
            data-state={CARD_RECORD.state}
            data-frame={cardFrame(CARD_RECORD)}
            className="ui-card uc-mount uc-frame"
          >
            <UiSurface card={CARD_RECORD} onAction={onAction} readOnly density="comfortable" live />
          </div>
        </WorkspaceLinkContext.Provider>
      </section>

      {opened.length > 0 ? (
        <pre className="g-log" data-opened-log>
          {opened.join("\n")}
        </pre>
      ) : null}
    </div>
  );
}

function App() {
  const gateway = useMemo(() => createFakeGateway(), []);
  return (
    <GatewayContext.Provider value={gateway}>
      <GalleryContent />
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
