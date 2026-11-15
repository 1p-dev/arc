/**
 * The Fold Community page's gallery (Admin › Memory › Fold Community, `/admin/fold`): the real page over a fake
 * gateway that answers `fold.status`, `fold.runtime.list`, `.health`, `.usage`, `.pause` and `.resume`, so a pause or a
 * resume shows. The example instance is mai's shape: three indexes shared across projects (one updating, one paused),
 * two projects' Memory Spaces (one needing attention, one read-only), and one index nothing links to.
 *
 * `?state=full|empty|unconfigured|error|loading`, `&project=<id>` (opens on one index), `&theme=dark`.
 * `window.__writes` lists the writes, for the shooter. Served by `vite` from `ui/` at
 * `/dev-cards/gallery-fold-page.html`; `gallery-fold-page.shoot.mjs` shoots it on a runner. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { GatewayContext } from "../src/gateway/store";
import Fold from "../src/pages/Fold";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const state = params.get("state") ?? "full";
const project = params.get("project");
document.documentElement.classList.toggle("dark", theme === "dark");

type Item = {
  runtime_id: string;
  project_id: string;
  name: string;
  can_write?: boolean;
  memory_count: number;
  source_files?: number;
  last_indexed?: string | null;
  associations: {
    projects: Array<{ id: string; name: string }>;
    memory_spaces: Array<{ slug: string; title: string }>;
    workspaces: Array<{ id: string; name: string }>;
    sources: Array<{ id: string; name: string }>;
  };
};

const links = (patch: Partial<Item["associations"]>): Item["associations"] => ({
  projects: [],
  memory_spaces: [],
  workspaces: [],
  sources: [],
  ...patch,
});
const SHARED = [
  { id: "p-player-one", name: "Player One" },
  { id: "p-support", name: "Support" },
];
const MAI = [{ id: "p-mai", name: "Mai" }];
const SUPPORT = [{ id: "p-support", name: "Support" }];

const ITEMS: Item[] = [
  {
    runtime_id: "rt-1p",
    project_id: "f-1p",
    name: "1p",
    memory_count: 46045,
    source_files: 3120,
    last_indexed: "2026-11-15T12:48:00Z",
    associations: links({ projects: SHARED, sources: [{ id: "s-1p", name: "1p (Player One platform monorepo)" }] }),
  },
  {
    runtime_id: "rt-brain",
    project_id: "f-brain",
    name: "Business Brain",
    memory_count: 835,
    last_indexed: "2026-11-15T11:02:00Z",
    associations: links({
      projects: SHARED,
      memory_spaces: [{ slug: "business-brain", title: "Business Brain" }],
      sources: [{ id: "s-brain", name: "Business Brain" }],
    }),
  },
  {
    runtime_id: "rt-g1",
    project_id: "f-g1",
    name: "Generation One Workspace",
    memory_count: 15644,
    source_files: 2210,
    last_indexed: "2026-11-14T22:10:00Z",
    associations: links({ projects: SHARED, workspaces: [{ id: "ws-g1", name: "Generation One Workspace" }] }),
  },
  {
    runtime_id: "rt-mai",
    project_id: "f-mai",
    name: "Mai Memory",
    memory_count: 4210,
    last_indexed: "2026-11-15T12:30:00Z",
    associations: links({ projects: MAI, memory_spaces: [{ slug: "engram", title: "Mai Memory" }] }),
  },
  {
    runtime_id: "rt-eira",
    project_id: "f-eira",
    name: "Eira's Memory",
    memory_count: 312,
    last_indexed: "2026-11-13T08:15:00Z",
    associations: links({ projects: MAI, memory_spaces: [{ slug: "eira-memory", title: "Eira's Memory" }] }),
  },
  {
    runtime_id: "rt-kb",
    project_id: "f-kb",
    name: "Player One Support Knowledge Base",
    can_write: false,
    memory_count: 1288,
    last_indexed: "2026-11-15T09:40:00Z",
    associations: links({ projects: SUPPORT, memory_spaces: [{ slug: "player-one-support-kb", title: "Player One Support Knowledge Base" }] }),
  },
  {
    runtime_id: "rt-flowdown",
    project_id: "f-flowdown",
    name: "Flowdown Compiler Engram",
    memory_count: 96,
    last_indexed: null,
    associations: links({ projects: SUPPORT, memory_spaces: [{ slug: "flowdown-compiler-engram", title: "Flowdown Compiler Engram" }] }),
  },
  {
    runtime_id: "rt-exports",
    project_id: "f-exports",
    name: "Old exports",
    memory_count: 0,
    last_indexed: null,
    associations: links({}),
  },
];

type Health = {
  status: string;
  pause?: Record<string, unknown>;
  indexing?: Record<string, unknown>;
  stats?: Record<string, unknown>;
};

const HEALTH: Record<string, Health> = {
  "rt-1p": {
    status: "ready",
    stats: { total_memories: 46045, files_skipped: 86, skipped_by_reason: { file_too_large: 12, tiny_file: 74 } },
    indexing: { last_indexed_at: "2026-11-15T12:48:00Z" },
  },
  "rt-brain": {
    status: "indexing",
    stats: { total_memories: 835 },
    indexing: {
      last_indexed_at: "2026-11-15T11:02:00Z",
      processed_items: 120,
      total_items: 410,
      token_usage: { job_id: "j1", total_tokens: 48_200, indexing_tokens: 48_200 },
    },
  },
  "rt-g1": {
    status: "indexing_paused",
    stats: { total_memories: 15644, files_skipped: 9, skipped_by_reason: { tiny_file: 9 } },
    pause: { paused: true, phase: "paused", until: "2026-11-16T09:00:00Z", automatic_resume: true },
  },
  "rt-mai": { status: "ready", stats: { total_memories: 4210 } },
  "rt-eira": { status: "indexing_error", stats: { total_memories: 312 } },
  "rt-kb": { status: "ready", stats: { total_memories: 1288 } },
  "rt-flowdown": { status: "waiting", stats: { total_memories: 96 } },
  "rt-exports": { status: "llm_not_available", stats: { total_memories: 0 } },
};

const USAGE: Record<string, [number, number, number]> = {
  "rt-1p": [10_100_000, 6_000, 0],
  "rt-brain": [27_000, 807, 0],
  "rt-g1": [0, 236, 0],
  "rt-mai": [412_000, 3_100, 1_200],
  "rt-eira": [8_400, 90, 0],
  "rt-kb": [0, 1_900, 0],
  "rt-flowdown": [0, 0, 0],
  "rt-exports": [0, 0, 0],
};

function usage(runtimeId: string, range: string) {
  const [indexing, search, other] = USAGE[runtimeId] ?? [0, 0, 0];
  const scale = range === "7d" ? 5 : 1;
  const total = (indexing + search + other) * scale;
  return {
    totals: {
      total_tokens: total,
      indexing_tokens: indexing * scale,
      search_tokens: search * scale,
      other_tokens: other * scale,
      requests: total > 0 ? 40 * scale : 0,
      estimated_requests: 0,
    },
  };
}

const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
(window as unknown as { __writes: typeof writes }).__writes = writes;

const ok = (payload: unknown) => ({ ok: true, payload });
const never = new Promise<never>(() => {});

const gateway = {
  status: "connected",
  error: null,
  features: new Set<string>(),
  on: () => () => {},
  onStatus: () => () => {},
  request: async (method: string, p: Record<string, unknown> = {}) => {
    const configured = state !== "unconfigured";
    const items = state === "full" ? ITEMS : [];
    if (method === "fold.status") {
      return ok(configured ? { configured: true, url: "http://fold:8765", healthy: true, version: "0.5.14" } : { configured: false });
    }
    if (method === "fold.runtime.list") {
      if (state === "loading") return never;
      if (state === "error") return { ok: false, payload: { error: "fold_unreachable", message: "Fold did not answer" } };
      return ok({ items, total: items.length, unavailable: state === "full" ? 2 : 0, configured });
    }
    if (method === "fold.runtime.health") {
      const ids = (p.runtime_ids as string[] | undefined) ?? items.map((item) => item.runtime_id);
      return ok({
        items: ids.map((id) => {
          const health = HEALTH[id];
          return { runtime_id: id, ok: true, health: { status: health.status, pause: health.pause, indexing: health.indexing }, stats: health.stats };
        }),
        totals: { unavailable: 2 },
      });
    }
    if (method === "fold.runtime.usage") {
      const ids = (p.runtime_ids as string[] | undefined) ?? items.map((item) => item.runtime_id);
      const rows = ids.map((id) => ({ runtime_id: id, usage: usage(id, String(p.range)) }));
      const aggregate = rows.reduce(
        (sum, row) => {
          for (const key of Object.keys(sum.totals) as Array<keyof typeof sum.totals>) sum.totals[key] += row.usage.totals[key];
          return sum;
        },
        { totals: { total_tokens: 0, indexing_tokens: 0, search_tokens: 0, other_tokens: 0, requests: 0, estimated_requests: 0 } },
      );
      return ok({ items: rows, aggregate, unavailable: 0 });
    }
    if (method === "fold.runtime.pause" || method === "fold.runtime.resume") {
      writes.push({ method, params: p });
      const ids = (p.runtime_ids as string[]) ?? [];
      for (const id of ids) {
        HEALTH[id] =
          method === "fold.runtime.pause"
            ? { ...HEALTH[id], status: "indexing_paused", pause: { paused: true, phase: "paused", until: p.until ?? null } }
            : { ...HEALTH[id], status: "ready", pause: undefined };
      }
      return ok({
        items: ids.map((id) => ({ runtime_id: id, outcome: "succeeded" })),
        totals: { requested: ids.length, succeeded: ids.length, read_only: 0, unavailable: 0, failed: 0 },
      });
    }
    return ok({});
  },
};

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    // The page draws once fold.runtime.list, .health and .usage have answered; a load shows its loader after 300 ms.
    const id = window.setTimeout(() => void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready))), state === "loading" ? 1200 : 700);
    return () => window.clearTimeout(id);
  }, []);
  return (
    <GatewayContext.Provider value={gateway as never}>
      <SiteAssistProvider>
        <TooltipProvider>
          <HeaderSearchProvider>
            <MemoryRouter initialEntries={[project ? `/admin/fold?project=${encodeURIComponent(project)}` : "/admin/fold"]}>
              <div data-gallery-state={state} className="h-[100dvh] bg-background text-foreground">
                <Fold />
              </div>
            </MemoryRouter>
          </HeaderSearchProvider>
        </TooltipProvider>
      </SiteAssistProvider>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
