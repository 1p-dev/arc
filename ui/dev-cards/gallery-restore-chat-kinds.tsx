/**
 * Real-component visual gallery for the Restore review chat-kind filter (T-1207 step 7).
 * Renders the real `ImportsPanel` over stubbed gateway data in three views:
 *   ?view=empty        backup with no chats (checkboxes omitted)
 *   ?view=mixed        backup with agents + user/helper/cron chats
 *   ?view=chats-only   backup with chats only (to verify all-left-out state)
 */
/* eslint-disable react-refresh/only-export-components -- gallery entry renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import type {
  ImportChatKind,
  ImportItem,
  ImportItemsRequest,
  ImportPlanRequest,
  ImportPlanResponse,
  ImportPreviewSummary,
} from "../src/gateway/backupContracts";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import ImportsPanel from "../src/pages/backups/ImportsPanel";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const VIEW = params.get("view") ?? "mixed";

const EMPTY_ITEMS: ImportItem[] = [
  { type: "agent", id: "a1", name: "Researcher", action: "new", missing: [], addedBy: "selection", dependencyReason: null },
  { type: "skill", id: "s1", name: "release-notes", action: "collision", missing: [], addedBy: "selection", dependencyReason: null },
];

const CHAT_ITEMS: ImportItem[] = [
  { type: "chat", id: "agent:main:aa:user-1", name: "Q4 launch plan", action: "new", missing: [], addedBy: "selection", dependencyReason: null, chatKind: "user" },
  { type: "chat", id: "agent:main:aa:user-2", name: "Backup migration notes", action: "new", missing: [], addedBy: "selection", dependencyReason: null, chatKind: "user" },
  { type: "chat", id: "agent:main:subagent:h1", name: "Codebase survey worker", action: "new", missing: [], addedBy: "selection", dependencyReason: null, chatKind: "helper" },
  { type: "chat", id: "agent:main:subagent:h1:subagent:h2", name: "Nested test helper", action: "new", missing: [], addedBy: "selection", dependencyReason: null, chatKind: "helper" },
  { type: "chat", id: "agent:main:cron:nightly:run:r1", name: "Nightly digest (02:00)", action: "new", missing: [], addedBy: "selection", dependencyReason: null, chatKind: "cron" },
  { type: "chat", id: "agent:main:cron:nightly:run:r2", name: "Nightly digest (03:00)", action: "new", missing: [], addedBy: "selection", dependencyReason: null, chatKind: "cron" },
];

const MIXED_ITEMS: ImportItem[] = [...EMPTY_ITEMS, ...CHAT_ITEMS];

const ITEMS_BY_VIEW: Record<string, ImportItem[]> = {
  empty: EMPTY_ITEMS,
  mixed: MIXED_ITEMS,
  "chats-only": CHAT_ITEMS,
};

const activeItems = ITEMS_BY_VIEW[VIEW] ?? MIXED_ITEMS;

function previewFor(view: string): ImportPreviewSummary {
  if (view === "empty") {
    return {
      summary: {
        sourceRuntimeVersion: "4.0.48",
        sourceInstanceLabel: "old-arc.example",
        counts: { agent: 1, skill: 1 },
        restoredBytes: 12_400,
        hasInstanceEntity: false,
        includesSecrets: false,
        encrypted: false,
      },
      fullRestore: false,
      fresh: null,
      blockers: [],
      counts: { new: 1, collision: 1, missingDep: 0 },
      projectMappings: [],
      requiresTargetProject: false,
      projects: [],
      brings: [],
      leftBehind: [],
      leftBehindCount: 0,
      chatKindCounts: { cron: 0, helper: 0, user: 0 },
    };
  }
  if (view === "chats-only") {
    return {
      summary: {
        sourceRuntimeVersion: "4.0.48",
        sourceInstanceLabel: "old-arc.example",
        counts: { chat: 6 },
        restoredBytes: 480_000,
        hasInstanceEntity: false,
        includesSecrets: false,
        encrypted: false,
      },
      fullRestore: false,
      fresh: null,
      blockers: [],
      counts: { new: 6, collision: 0, missingDep: 0 },
      projectMappings: [],
      requiresTargetProject: false,
      projects: [],
      brings: [],
      leftBehind: [],
      leftBehindCount: 0,
      chatKindCounts: { cron: 2, helper: 2, user: 2 },
    };
  }
  return {
    summary: {
      sourceRuntimeVersion: "4.0.48",
      sourceInstanceLabel: "old-arc.example",
      counts: { agent: 1, skill: 1, chat: 6 },
      restoredBytes: 492_400,
      hasInstanceEntity: false,
      includesSecrets: false,
      encrypted: false,
    },
    fullRestore: false,
    fresh: null,
    blockers: [],
    counts: { new: 7, collision: 1, missingDep: 0 },
    projectMappings: [],
    requiresTargetProject: false,
    projects: [],
    brings: [],
    leftBehind: [],
    leftBehindCount: 0,
    chatKindCounts: { cron: 2, helper: 2, user: 2 },
  };
}

function answer(method: string, request: Record<string, unknown>): unknown {
  if (method === "backup.import.items") {
    const req = request as unknown as ImportItemsRequest;
    const excluded = new Set<ImportChatKind>(req.filter?.excludeChatKinds ?? []);
    const needle = (req.filter?.query ?? "").trim().toLowerCase();
    const filtered = activeItems.filter((item) => {
      if (req.filter?.action && item.action !== req.filter.action) return false;
      if (req.filter?.type && item.type !== req.filter.type) return false;
      if (item.type === "chat" && item.chatKind && excluded.has(item.chatKind)) return false;
      if (needle && !item.name.toLowerCase().includes(needle) && !item.id.toLowerCase().includes(needle)) return false;
      return true;
    });
    return { items: filtered, nextCursor: null, total: filtered.length };
  }
  if (method === "backup.import.plan") {
    const req = request as unknown as ImportPlanRequest;
    const excluded = new Set<ImportChatKind>(req.resolution.exceptChatKinds ?? []);
    const excludedChatKinds: Partial<Record<ImportChatKind, number>> = {};
    let create = 0;
    let keep = 0;
    for (const item of activeItems) {
      if (item.type === "chat" && item.chatKind && excluded.has(item.chatKind)) {
        excludedChatKinds[item.chatKind] = (excludedChatKinds[item.chatKind] ?? 0) + 1;
        continue;
      }
      if (item.action === "collision") keep += 1;
      else create += 1;
    }
    const response: ImportPlanResponse = {
      planDigest: "gallery-digest",
      counts: { create, overwrite: 0, keep, skip: 0, memberships: 0, foldSourceConnections: 0 },
      warnings: [],
      createdProjects: [],
      ...(Object.keys(excludedChatKinds).length > 0 ? { excludedChatKinds } : {}),
    };
    return response;
  }
  return undefined;
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, request?: Record<string, unknown>): Promise<ResponseFrame> => {
  const own = answer(method, request ?? {});
  return own === undefined ? shellRequest(method, request ?? {}) : ({ type: "res", id: method, ok: true, payload: own } as ResponseFrame);
}) as GatewayClient["request"];

function Page() {
  useEffect(() => {
    document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);

  return (
    <div className="min-h-screen bg-background text-foreground">
      <div className="mx-auto max-w-4xl px-6 py-8" data-gallery-view={VIEW}>
        <ImportsPanel
          importId={`imp-${VIEW}`}
          preview={previewFor(VIEW)}
          askReauth={async () => null}
          onApplied={() => undefined}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <SiteAssistProvider>
        <TooltipProvider>
          <MemoryRouter initialEntries={["/admin/backups/restore/chosen"]}>
            <ProjectProvider>
              <Page />
            </ProjectProvider>
          </MemoryRouter>
        </TooltipProvider>
      </SiteAssistProvider>
    </GatewayContext.Provider>
  </StrictMode>,
);
